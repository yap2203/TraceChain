// SPDX-License-Identifier: MIT
pragma solidity ^0.8.34;

import {IStakeholderRegistry} from '../interfaces/IStakeholderRegistry.sol';
import {IngredientRegistry} from './IngredientRegistry.sol';
import {ProductRegistry} from './ProductRegistry.sol';
import {EvidenceRegistry} from './EvidenceRegistry.sol';
import {IngredientDelivery} from './IngredientDelivery.sol';
import {CustodyTransfer} from './CustodyTransfer.sol';

/// Requests/proposals are distinct from reservations, physical dispatch and receipts.
/// Quantities remain integers in each batch's registered unit; no implicit conversion.
contract SupplyChainOrders {
    function catalogueUnitPolicy() external pure returns (uint8) { return 2; }
    function registeredRequestPolicy() external pure returns (uint8) { return 1; }
    function requestOnlyPolicy() external pure returns (uint8) { return 1; }
    function supplierManagementPolicy() external pure returns (uint8) { return 1; }
    function approvedReceiptPolicy() external pure returns (uint8) { return 1; }
    function ingredientDeliveryPolicy() external pure returns (uint8) { return 1; }
    IngredientDelivery public immutable ingredientDelivery;
    mapping(bytes32 => bool) private ingredientDeliveryRequired;
    function approveIngredientDelivery(bytes32 orderId, bytes32 detailsHash, string calldata cid) external {
        decideRequest(orderId, 1, detailsHash, cid);
        if (ingredientDelivery.stageOf(orderId) == 0) _startIngredientDelivery(orderId);
    }
    function _startIngredientDelivery(bytes32 orderId) private { ingredientDeliveryRequired[orderId] = true; ingredientDelivery.start(orderId); }
    function deliveryOrderContext(bytes32 orderId) external view returns (address seller, address buyer, bytes32 batchId, uint256 quantity, uint64 expiresAt, uint8 status) {
        Order storage order = orders[orderId];
        return (order.seller, order.buyer, requestedBatch[orderId], order.requested, order.expiresAt, order.status);
    }
    function _onlyDelivery() private view { if (msg.sender != address(ingredientDelivery)) revert Unauthorized(); }
    function reserveDeliveryStock(bytes32 orderId, uint256 quantity) external {
        _onlyDelivery();
        ingredients.reserveSupply(requestedBatch[orderId], quantity, false);
    }
    function finalizeExpiredDelivery(bytes32 orderId) external {
        _onlyDelivery();
        orders[orderId].status = 3; emit OrderChanged(orderId, 3);
    }
    mapping(bytes32 => bytes32) public requestedBatch;
    mapping(bytes32 => uint256) public approvedReceivedQuantity;
    mapping(bytes32 => bool) public approvedReceiptUsed;
    event ApprovedIngredientReceived(bytes32 indexed receiptId, bytes32 indexed orderId, bytes32 indexed batchId, address manufacturer, bytes32 location, uint256 quantity, uint64 occurredAt, uint64 recordedAt);
    function _auth(address a, uint8 r) private view { if (!stakeholders.isAuthorized(a, r)) revert Unauthorized(); }
    function confirmApprovedIngredientReceipt(bytes32 receiptId, bytes32 orderId, uint256 quantity, bytes32 location, uint64 occurredAt) external {
        Order storage order = orders[orderId];
        if (order.buyer != msg.sender) revert Unauthorized();
        _auth(msg.sender, 3);
        bytes32 batchId = requestedBatch[orderId];
        uint8 deliveryStage = ingredientDelivery.stageOf(orderId);
        if (!requestOnly[orderId] || requestDecision[orderId].status != 1 || order.status != 1 || (ingredientDeliveryRequired[orderId] && deliveryStage != 4) || (deliveryStage == 0 ? order.expiresAt <= block.timestamp : deliveryStage != 4) || items[order.itemId].kind != 1 || batchId == bytes32(0)) revert InvalidState();
        if (receiptId == bytes32(0) || approvedReceiptUsed[receiptId] || quantity == 0 || quantity > order.requested - approvedReceivedQuantity[orderId] || locationOwner[location] != msg.sender || occurredAt < requestDecision[orderId].recordedAt || occurredAt > block.timestamp) revert InvalidInput();
        if (ingredients.getBatch(batchId).supplier != order.seller) revert InvalidState();
        approvedReceiptUsed[receiptId] = true;
        approvedReceivedQuantity[orderId] += quantity;
        if (deliveryStage == 0) ingredients.reserveSupply(batchId, quantity, false);
        else ingredientDelivery.consume(orderId, quantity, occurredAt);
        ingredients.receiveSupply(batchId, msg.sender, location, quantity, 0, 0, 0);
        if (approvedReceivedQuantity[orderId] == order.requested) { order.status = 3; emit OrderChanged(orderId, 3); }
        emit ApprovedIngredientReceived(receiptId, orderId, batchId, msg.sender, location, quantity, occurredAt, uint64(block.timestamp));
    }
    struct Decision { uint8 status; bytes32 detailsHash; string encryptedCid; uint64 recordedAt; }
    mapping(bytes32 => Decision) public requestDecision;
    event RequestDecided(bytes32 indexed requestId, uint8 status, bytes32 detailsHash, string encryptedCid);
    function decideRequest(bytes32 requestId, uint8 decision, bytes32 detailsHash, string memory cid) public {
        Order storage order = _seller(requestId);
        if (!requestOnly[requestId] || requestDecision[requestId].status != 0 || (decision != 1 && decision != 2) || detailsHash == bytes32(0) || bytes(cid).length == 0) revert InvalidState();
        requestDecision[requestId] = Decision(decision, detailsHash, cid, uint64(block.timestamp));
        if (decision == 1 && ingredientDeliveryRequired[requestId]) _startIngredientDelivery(requestId);
        if (decision == 2) order.status = 3;
        emit RequestDecided(requestId, decision, detailsHash, cid);
    }
    struct Item { address seller; uint8 kind; bytes32 unit; bytes32 metadataHash; string name; bool active; }
    struct Order {
        address buyer; address seller; bytes32 itemId; uint256 requested;
        bytes32 receivingLocation; uint64 expiresAt; uint8 status;
        bytes32 proposedBatch; bytes32 dispatchLocation; uint256 allocated; uint256 dispatched;
        bool evidenceRequired; bool identityRequired; bytes32 identityChallenge;
        bytes32 identityCredentialHash; uint64 identityValidUntil; bytes32 detailsHash; string detailsCid;
    }
    mapping(bytes32 => mapping(address => bytes32)) public attachedCredentials;
    struct Shipment {
        bytes32 orderId; bytes32 batchId; address sender; address recipient;
        uint256 quantity; bytes32 fromLocation; bytes32 toLocation;
        uint64 occurredAt; uint64 recordedAt; uint8 status;
        uint256 accepted; uint256 damaged; uint256 rejected; uint256 missing;
        uint64 receivedAt; uint64 receiptRecordedAt;
    }
    struct Correction {
        bytes32 originalId; address actor; bytes32 reasonHash; bytes32 valuesHash;
        uint64 occurredAt; uint64 recordedAt; bool reconciliationRequired;
    }
    error Unauthorized(); error InvalidState(); error InvalidInput(); error InsufficientStock();
    IStakeholderRegistry public immutable stakeholders;
    IngredientRegistry public immutable ingredients;
    ProductRegistry public immutable products;
    EvidenceRegistry public immutable evidence;
    CustodyTransfer public immutable custody;
    mapping(bytes32 => Item) private items;
    mapping(bytes32 => bytes32) public batchItem;
    mapping(bytes32 => address) public locationOwner;
    mapping(bytes32 => bytes32) public locationDetailsHash;
    mapping(bytes32 => string) public locationDetailsCid;
    mapping(bytes32 => Order) private orders;
    mapping(bytes32 => bool) public requestOnly;
    mapping(bytes32 => Shipment) private shipments;
    mapping(bytes32 => bytes32[]) private orderShipments;
    mapping(bytes32 => bytes32[]) private orderEvidence;
    mapping(bytes32 => bool) private correctionUsed;
    mapping(bytes32 => uint64) public identityDeadline;
    mapping(bytes32 => bytes32) public evidenceOrder;
    mapping(bytes32 => uint256) public proposalEpoch;
    mapping(bytes32 => uint256) private evidenceEpoch;
    event ItemListed(bytes32 indexed itemId, address indexed seller, bytes32 indexed batchId);
    event LocationRegistered(bytes32 indexed location, address indexed company, bytes32 detailsHash, string detailsCid);
    event OrderRequested(bytes32 indexed orderId, address indexed buyer, address indexed seller);
    event OrderChanged(bytes32 indexed orderId, uint8 status);
    event BatchProposed(bytes32 indexed orderId, bytes32 indexed batchId, bytes32 location, uint256 proposalVersion);
    event ShipmentDispatched(bytes32 indexed shipmentId, bytes32 indexed orderId, bytes32 indexed batchId, bytes32 detailsHash, string detailsCid);
    event ShipmentReceived(bytes32 indexed shipmentId, uint256 accepted, uint256 damaged, uint256 rejected, uint256 missing, uint64 occurredAt, uint64 recordedAt);
    event IdentityRequested(bytes32 indexed orderId, bytes32 challenge, bytes32 purposeHash, bytes32 claimsHash, uint64 expiresAt, bool required);
    event IdentityAttested(bytes32 indexed orderId, bytes32 presentationHash, bytes32 credentialHash, uint64 validUntil, string presentationCid);
    event EvidenceLinked(bytes32 indexed orderId, bytes32 indexed evidenceId);
    event OrderCredentialAttached(bytes32 indexed orderId, address indexed company, bytes32 indexed credentialId);
    event CorrectionAppended(bytes32 indexed correctionId, bytes32 indexed originalId, address indexed actor, bytes32 reasonHash, bytes32 valuesHash, string valuesCid, uint64 occurredAt, uint64 recordedAt, bool reconciliationRequired);

    constructor(address stakeholder, address ingredient, address product, address evidenceRegistry, address custodyRegistry) {
        stakeholders = IStakeholderRegistry(stakeholder); ingredients = IngredientRegistry(ingredient);
        ingredientDelivery = new IngredientDelivery(address(this), stakeholder, ingredient, product, evidenceRegistry);
        products = ProductRegistry(product); evidence = EvidenceRegistry(evidenceRegistry); custody = CustodyTransfer(custodyRegistry);
    }
    function registerLocation(bytes32 location, bytes32 detailsHash, string calldata detailsCid) external {
        if (stakeholders.roleOf(msg.sender) < 2) revert Unauthorized();
        if (location == bytes32(0) || detailsHash == bytes32(0) || bytes(detailsCid).length == 0 || locationOwner[location] != address(0)) revert InvalidInput();
        locationOwner[location] = msg.sender;
        locationDetailsHash[location] = detailsHash; locationDetailsCid[location] = detailsCid;
        emit LocationRegistered(location, msg.sender, detailsHash, detailsCid);
    }
    function listItem(bytes32 itemId, string calldata name, uint8 kind, bytes32 batchId, bytes32 metadataHash) external {
        if (itemId == bytes32(0) || bytes(name).length == 0 || bytes(name).length > 160 || metadataHash == bytes32(0)) revert InvalidInput();
        (address seller, bytes32 unit,) = ingredientDelivery.source(kind, batchId);
        if (seller != msg.sender) revert Unauthorized();
        _auth(msg.sender, kind == 1 ? 2 : 3);
        Item storage item = items[itemId];
        if (item.seller != address(0) && (item.seller != msg.sender || item.kind != kind || item.unit != unit)) revert InvalidInput();
        if (batchItem[batchId] != bytes32(0) && batchItem[batchId] != itemId) revert InvalidState();
        items[itemId] = Item(msg.sender, kind, unit, metadataHash, name, true); batchItem[batchId] = itemId;
        emit ItemListed(itemId, msg.sender, batchId);
    }
    /// Discoverability follows registration; sellers do not need a separate publishing transaction.
    function requestBatch(bytes32 orderId, uint8 kind, bytes32 batchId, uint256 quantity, bytes32 receivingLocation,
        uint64 expiresAt, bool evidenceRequired, bytes32 detailsHash, string calldata detailsCid) external {
        bytes32 itemId = _registeredItem(kind, batchId);
        requestOrder(orderId, itemId, quantity, items[itemId].unit, receivingLocation, expiresAt, evidenceRequired, detailsHash, detailsCid);
    }
    /// An expression of supply interest. It cannot reserve, dispatch or credit inventory.
    function requestIngredientDelivery(bytes32 requestId, bytes32 batchId, uint256 quantity, uint64 expiresAt, bytes32 detailsHash, string calldata detailsCid) external {
        requestInterest(requestId, 1, batchId, quantity, expiresAt, detailsHash, detailsCid);
        ingredientDeliveryRequired[requestId] = true;
    }
    function requestInterest(bytes32 requestId, uint8 kind, bytes32 batchId, uint256 quantity,
        uint64 expiresAt, bytes32 detailsHash, string memory detailsCid) public {
        bytes32 itemId = _registeredItem(kind, batchId);
        _createRequest(requestId, itemId, quantity, items[itemId].unit, bytes32(0), expiresAt, false, detailsHash, detailsCid);
        requestOnly[requestId] = true;
        requestedBatch[requestId] = batchId;
    }
    function _registeredItem(uint8 kind, bytes32 batchId) private returns (bytes32 itemId) {
        if (kind == 1 && ingredients.getListing(batchId).archived) revert InvalidState();
        (address seller, bytes32 unit, bytes32 metadataHash) = ingredientDelivery.source(kind, batchId);
        itemId = batchItem[batchId];
        if (itemId == bytes32(0)) {
            itemId = keccak256(abi.encodePacked('registered:', kind, batchId));
            items[itemId] = Item(seller, kind, unit, metadataHash, kind == 1 ? 'Registered ingredient' : 'Registered product', true);
            batchItem[batchId] = itemId; emit ItemListed(itemId, seller, batchId);
        }
        if (items[itemId].kind != kind) revert InvalidInput();
    }
    function settleCustodyStock(bytes32 orderId, bytes32 batchId, address recipient, bytes32 location, uint256 quantity) external {
        _onlyDelivery();
        if (recipient == address(0)) ingredients.reserveSupply(batchId, quantity, false);
        else if (recipient == ingredients.getBatch(batchId).supplier) ingredients.reserveSupply(batchId, quantity, true);
        else {
            ingredients.receiveSupply(batchId, recipient, location, quantity, 0, 0, 0);
            approvedReceivedQuantity[orderId] += quantity;
            if (approvedReceivedQuantity[orderId] == orders[orderId].requested) { orders[orderId].status = 3; emit OrderChanged(orderId, 3); }
        }
    }
    function requestOrder(bytes32 orderId, bytes32 itemId, uint256 quantity, bytes32 unit, bytes32 receivingLocation,
        uint64 expiresAt, bool evidenceRequired, bytes32 detailsHash, string calldata detailsCid) public {
        if (locationOwner[receivingLocation] != msg.sender) revert InvalidInput();
        _createRequest(orderId, itemId, quantity, unit, receivingLocation, expiresAt, evidenceRequired, detailsHash, detailsCid);
    }
    function _createRequest(bytes32 orderId, bytes32 itemId, uint256 quantity, bytes32 unit, bytes32 receivingLocation,
        uint64 expiresAt, bool evidenceRequired, bytes32 detailsHash, string memory detailsCid) private {
        address buyer = msg.sender == address(ingredientDelivery) ? ingredientDelivery.pendingBuyer() : msg.sender;
        Item storage item = items[itemId];
        uint8 buyerRole = item.kind == 1 ? 3 : 5;
        _auth(buyer, buyerRole); _auth(item.seller, item.kind == 1 ? 2 : 3);
        if (!item.active || orders[orderId].buyer != address(0) || orderId == bytes32(0) || quantity == 0 ||
            item.unit != unit || expiresAt <= block.timestamp || detailsHash == bytes32(0) || bytes(detailsCid).length == 0) revert InvalidInput();
        Order storage order = orders[orderId];
        order.buyer = buyer; order.seller = item.seller; order.itemId = itemId; order.requested = quantity;
        order.receivingLocation = receivingLocation; order.expiresAt = expiresAt; order.status = 1;
        order.evidenceRequired = evidenceRequired; order.detailsHash = detailsHash; order.detailsCid = detailsCid;
        emit OrderRequested(orderId, buyer, item.seller);
    }
    function propose(bytes32 orderId, bytes32 batchId, bytes32 location) external {
        if (requestOnly[orderId]) revert InvalidState();
        Order storage order = _seller(orderId);
        if (batchItem[batchId] != order.itemId || locationOwner[location] != msg.sender || order.dispatched >= order.requested) revert InvalidState();
        _release(orderId, order);
        order.proposedBatch = batchId; order.dispatchLocation = location; order.status = 1;
        ++proposalEpoch[orderId];
        delete orderEvidence[orderId];
        emit BatchProposed(orderId, batchId, location, proposalEpoch[orderId]);
        emit OrderChanged(orderId, order.status);
    }
    function allocate(bytes32 orderId, uint256 quantity) external {
        if (requestOnly[orderId]) revert InvalidState();
        Order storage order = _seller(orderId);
        if (order.proposedBatch == bytes32(0) || order.allocated != order.dispatched || quantity == 0 || quantity > order.requested - order.dispatched) revert InvalidState();
        if (items[order.itemId].kind == 1) ingredients.reserveSupply(order.proposedBatch, quantity, false);
        else custody.reserveOrder(orderId, order.proposedBatch, order.seller, order.buyer, quantity);
        order.allocated += quantity; order.status = 2;
        emit OrderChanged(orderId, order.status);
    }
    function closeOrder(bytes32 orderId) external {
        Order storage order = orders[orderId];
        if (ingredientDelivery.stageOf(orderId) == 4 || ingredientDelivery.stageOf(orderId) == 5) revert InvalidState();
        if (order.buyer == address(0) || order.status > 2 || order.status == 0) revert InvalidState();
        if (msg.sender != order.seller && msg.sender != order.buyer && block.timestamp <= order.expiresAt) revert Unauthorized();
        _release(orderId, order); order.status = 3;
        emit OrderChanged(orderId, 3);
    }
    function requestIdentity(bytes32 orderId, bytes32 challenge, bytes32 purposeHash, bytes32 claimsHash, uint64 expiresAt, bool required) external {
        Order storage order = _seller(orderId);
        if (challenge == bytes32(0) || purposeHash == bytes32(0) || claimsHash == bytes32(0) || expiresAt <= block.timestamp || expiresAt > order.expiresAt) revert InvalidInput();
        order.identityRequired = required; order.identityChallenge = challenge; order.identityCredentialHash = bytes32(0); order.identityValidUntil = 0;
        identityDeadline[orderId] = expiresAt;
        emit IdentityRequested(orderId, challenge, purposeHash, claimsHash, expiresAt, required);
    }
    function attestIdentity(bytes32 orderId, bytes32 challenge, bytes32 credentialHash, bytes32 presentationHash, uint64 validUntil, string calldata presentationCid) external {
        Order storage order = _seller(orderId);
        if (challenge == bytes32(0) || challenge != order.identityChallenge || credentialHash != stakeholders.credentialHashOf(order.buyer) ||
            presentationHash == bytes32(0) || bytes(presentationCid).length == 0 || order.identityCredentialHash != bytes32(0) || validUntil <= block.timestamp || validUntil > identityDeadline[orderId]) revert InvalidInput();
        order.identityCredentialHash = credentialHash; order.identityValidUntil = validUntil;
        emit IdentityAttested(orderId, presentationHash, credentialHash, validUntil, presentationCid);
    }
    function linkEvidence(bytes32 orderId, bytes32 evidenceId) external {
        Order storage order = orders[orderId];
        if (msg.sender != order.buyer || order.status == 0 || order.status > 2 || orderEvidence[orderId].length >= 50) revert Unauthorized();
        if (evidenceOrder[evidenceId] != orderId || evidenceEpoch[evidenceId] != proposalEpoch[orderId]) revert InvalidState();
        _checkEvidence(order, evidenceId);
        for (uint256 i; i < orderEvidence[orderId].length; ++i) if (orderEvidence[orderId][i] == evidenceId) revert InvalidState();
        orderEvidence[orderId].push(evidenceId); emit EvidenceLinked(orderId, evidenceId);
    }
    function bindEvidenceRequest(bytes32 orderId, bytes32 evidenceId) external {
        Order storage order = orders[orderId];
        EvidenceRegistry.Request memory proof = evidence.getRequest(evidenceId);
        if (order.buyer == msg.sender && evidenceOrder[evidenceId] == orderId && evidenceEpoch[evidenceId] == proposalEpoch[orderId]) return;
        if (order.buyer != msg.sender || order.status == 0 || order.status > 2 || order.expiresAt <= block.timestamp || proof.requester != msg.sender ||
            proof.status != EvidenceRegistry.RequestStatus.AwaitingResponse || evidenceOrder[evidenceId] != bytes32(0) || !_isProposedSource(order, proof.ingredientBatchId)) revert InvalidState();
        evidenceOrder[evidenceId] = orderId; evidenceEpoch[evidenceId] = proposalEpoch[orderId];
        emit EvidenceLinked(orderId, evidenceId);
    }
    function dispatch(bytes32 orderId, bytes32 shipmentId, uint256 quantity, uint64 occurredAt,
        address distributor, bytes32 transitLocation, uint64 expectedAt, bytes32 shipmentHash, string calldata encryptedCid) external {
        if (requestOnly[orderId]) revert InvalidState();
        Order storage order = _seller(orderId); Item storage item = items[order.itemId];
        if (quantity == 0 || quantity > order.allocated - order.dispatched || shipments[shipmentId].status != 0 || shipmentId == bytes32(0) ||
            occurredAt > block.timestamp || occurredAt == 0 || shipmentHash == bytes32(0) || bytes(encryptedCid).length == 0) revert InvalidInput();
        _auth(order.buyer, item.kind == 1 ? 3 : 5);
        if (order.identityRequired && (order.identityValidUntil <= block.timestamp || order.identityCredentialHash != stakeholders.credentialHashOf(order.buyer))) revert InvalidState();
        if (order.evidenceRequired && orderEvidence[orderId].length == 0) revert InvalidState();
        for (uint256 i; i < orderEvidence[orderId].length; ++i) _checkEvidence(order, orderEvidence[orderId][i]);
        address recipient = order.buyer; bytes32 destination = order.receivingLocation;
        if (item.kind == 1) {
            if (!ingredients.isValidTraceabilitySource(order.proposedBatch)) revert InvalidState();
        } else {
            // Preserve manufacturer -> distributor -> retailer. No direct route is added.
            _auth(distributor, 4);
            if (locationOwner[transitLocation] != distributor) revert Unauthorized();
            recipient = distributor; destination = transitLocation;
            custody.dispatchOrder(orderId, shipmentId, order.proposedBatch, order.seller, distributor, quantity, expectedAt, shipmentHash, encryptedCid);
            custody.recordOrderLocations(shipmentId, order.dispatchLocation, transitLocation, occurredAt);
        }
        order.dispatched += quantity;
        shipments[shipmentId] = Shipment(orderId, order.proposedBatch, msg.sender, recipient, quantity, order.dispatchLocation, destination,
            occurredAt, uint64(block.timestamp), 1, 0, 0, 0, 0, 0, 0);
        orderShipments[orderId].push(shipmentId);
        emit ShipmentDispatched(shipmentId, orderId, order.proposedBatch, shipmentHash, encryptedCid);
    }
    function receiveIngredient(bytes32 shipmentId, uint256 accepted, uint256 damaged, uint256 rejected, uint256 missing, uint64 occurredAt) external {
        Shipment storage shipment = shipments[shipmentId];
        Order storage order = orders[shipment.orderId];
        if (msg.sender != shipment.recipient || items[order.itemId].kind != 1) revert Unauthorized();
        _auth(msg.sender, 3);
        if (shipment.status != 1 || accepted + damaged + rejected + missing != shipment.quantity || occurredAt < shipment.occurredAt || occurredAt > block.timestamp) revert InvalidState();
        shipment.status = 2; shipment.accepted = accepted; shipment.damaged = damaged; shipment.rejected = rejected; shipment.missing = missing;
        shipment.receivedAt = occurredAt; shipment.receiptRecordedAt = uint64(block.timestamp);
        ingredients.receiveSupply(shipment.batchId, msg.sender, shipment.toLocation, accepted, damaged, rejected, missing);
        emit ShipmentReceived(shipmentId, accepted, damaged, rejected, missing, occurredAt, uint64(block.timestamp));
    }
    function appendCorrection(bytes32 correctionId, bytes32 shipmentId, bytes32 reasonHash, bytes32 valuesHash, string calldata valuesCid, uint64 occurredAt,
        bool reduceStock, uint256 correctedUsable) external {
        Shipment memory shipment = shipments[shipmentId];
        if (shipment.status == 0) revert Unauthorized();
        _auth(msg.sender, 1);
        if (correctionId == bytes32(0) || correctionUsed[correctionId] || reasonHash == bytes32(0) || valuesHash == bytes32(0) || bytes(valuesCid).length == 0 || occurredAt == 0 || occurredAt > block.timestamp) revert InvalidInput();
        correctionUsed[correctionId] = true;
        bool reconcile = true;
        if (reduceStock) {
            if (items[orders[shipment.orderId].itemId].kind != 1 || shipment.status != 2) revert InvalidState();
            IngredientRegistry.ReceivedStock memory stock = ingredients.getReceivedStock(shipment.batchId, shipment.recipient, shipment.toLocation);
            ingredients.correctReceived(shipment.batchId, shipment.recipient, shipment.toLocation, correctedUsable);
            reconcile = stock.consumed > 0;
        }
        emit CorrectionAppended(correctionId, shipmentId, msg.sender, reasonHash, valuesHash, valuesCid, occurredAt, uint64(block.timestamp), reconcile);
    }
    function getItem(bytes32 itemId) external view returns (Item memory) { return items[itemId]; }
    function attachCompanyCredential(uint8 target, bytes32 resourceId, bytes32 credentialId) external {
        address a; address b;
        if (target == 0) {
            Order storage o = orders[resourceId];
            a = o.buyer; b = o.seller;
        } else {
            (a, b) = ingredientDelivery.parties(target, resourceId);
        }
        if (a == address(0) || (msg.sender != a && msg.sender != b)) revert Unauthorized();
        if (credentialId == bytes32(0) || !stakeholders.credentialRegistry().isValidCompanyRoleCredential(credentialId, msg.sender)) revert InvalidState();
        attachedCredentials[resourceId][msg.sender] = credentialId;
        emit OrderCredentialAttached(resourceId, msg.sender, credentialId);
    }
    function getOrder(bytes32 orderId) external view returns (Order memory) { return orders[orderId]; }
    function getShipment(bytes32 shipmentId) external view returns (Shipment memory) { return shipments[shipmentId]; }
    function getOrderShipments(bytes32 orderId) external view returns (bytes32[] memory) { return orderShipments[orderId]; }
    function getOrderEvidence(bytes32 orderId) external view returns (bytes32[] memory) { return orderEvidence[orderId]; }
    function _seller(bytes32 orderId) private view returns (Order storage order) {
        order = orders[orderId];
        if (order.seller != msg.sender || !stakeholders.isAuthorized(msg.sender, items[order.itemId].kind == 1 ? 2 : 3)) revert Unauthorized();
        if (!stakeholders.hasPermission(msg.sender, items[order.itemId].kind == 1 ? keccak256('REGISTER_INGREDIENT') : keccak256('INITIATE_TRANSFER'))) revert Unauthorized();
        if (order.status == 0 || order.status > 2 || order.expiresAt <= block.timestamp) revert InvalidState();
    }
    function _release(bytes32 orderId, Order storage order) private {
        uint256 remaining = order.allocated - order.dispatched;
        if (remaining != 0) {
            if (items[order.itemId].kind == 1) ingredients.reserveSupply(order.proposedBatch, remaining, true);
            else custody.releaseOrder(orderId, order.proposedBatch, order.seller, remaining);
        }
        order.allocated = order.dispatched;
    }
    function _checkEvidence(Order storage order, bytes32 evidenceId) private view {
        ingredientDelivery.checkEvidence(order.buyer, order.seller, items[order.itemId].kind, order.proposedBatch, evidenceId);
    }
    function _isProposedSource(Order storage order, bytes32 ingredientBatchId) private view returns (bool) {
        return ingredientDelivery.isProposedSource(items[order.itemId].kind, order.proposedBatch, ingredientBatchId);
    }
}
