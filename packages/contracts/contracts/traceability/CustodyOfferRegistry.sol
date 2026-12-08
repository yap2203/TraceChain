// SPDX-License-Identifier: MIT
pragma solidity ^0.8.34;

import {IStakeholderRegistry} from '../interfaces/IStakeholderRegistry.sol';
import {IngredientRegistry} from './IngredientRegistry.sol';
import {ProductRegistry} from './ProductRegistry.sol';
import {IngredientDelivery} from './IngredientDelivery.sol';
import {CustodyTransfer} from './CustodyTransfer.sol';

interface ICustodyOfferOrders {
    function locationOwner(bytes32 location) external view returns (address);
}

/**
 * @title CustodyOfferRegistry
 * @notice On-chain lifecycle registry for pre-shipment custody offers (Supplier/Manufacturer -> Distributor).
 * Sensitive fields (vehicle registration, private notes, company names) remain encrypted off-chain on IPFS
 * and are committed on-chain via detailsHash and encryptedCid.
 */
contract CustodyOfferRegistry {
    enum OfferStatus {
        None,
        Requested,
        Accepted,
        Scheduled,
        Rejected,
        Cancelled,
        Linked
    }

    struct Offer {
        address sender;
        address distributor;
        uint8 kind;
        bytes32 batchId;
        uint256 quantity;
        bytes32 fromLocation;
        bytes32 toLocation;
        uint64 expiresAt;
        uint64 pickupAt;
        uint64 expectedAt;
        uint64 createdAt;
        uint64 updatedAt;
        uint32 version;
        OfferStatus status;
        bytes32 shipmentId;
        bytes32 detailsHash;
        string encryptedCid;
    }

    error Unauthorized();
    error InvalidInput();
    error InvalidState();
    error AlreadyExists();
    error ShipmentMismatch();

    IStakeholderRegistry public immutable stakeholders;
    IngredientRegistry public immutable ingredients;
    ProductRegistry public immutable products;
    ICustodyOfferOrders public immutable supplyOrders;
    IngredientDelivery public immutable ingredientDelivery;
    CustodyTransfer public immutable custodyTransfer;

    mapping(bytes32 => Offer) private offers;
    mapping(bytes32 => bytes32) public shipmentToOffer;

    event CustodyOfferCreated(
        bytes32 indexed offerId,
        address indexed sender,
        address indexed distributor,
        uint8 kind,
        bytes32 batchId,
        uint256 quantity,
        uint64 expiresAt,
        bytes32 detailsHash,
        string encryptedCid
    );
    event CustodyOfferUpdated(
        bytes32 indexed offerId,
        OfferStatus status,
        uint32 version,
        bytes32 detailsHash,
        string encryptedCid
    );
    event CustodyOfferScheduled(
        bytes32 indexed offerId,
        uint64 pickupAt,
        uint64 expectedAt,
        uint32 version,
        bytes32 detailsHash,
        string encryptedCid
    );
    event CustodyOfferShipmentLinked(
        bytes32 indexed offerId,
        bytes32 indexed shipmentId,
        uint32 version
    );

    constructor(
        address stakeholderRegistry,
        address ingredientRegistry,
        address productRegistry,
        address ordersAddress,
        address deliveryAddress,
        address custodyAddress
    ) {
        if (
            stakeholderRegistry == address(0) ||
            ingredientRegistry == address(0) ||
            productRegistry == address(0) ||
            ordersAddress == address(0) ||
            deliveryAddress == address(0) ||
            custodyAddress == address(0)
        ) revert InvalidInput();
        stakeholders = IStakeholderRegistry(stakeholderRegistry);
        ingredients = IngredientRegistry(ingredientRegistry);
        products = ProductRegistry(productRegistry);
        supplyOrders = ICustodyOfferOrders(ordersAddress);
        ingredientDelivery = IngredientDelivery(deliveryAddress);
        custodyTransfer = CustodyTransfer(custodyAddress);
    }

    function _requireRole(address actor, uint8 role, string memory permission) private view {
        if (
            !stakeholders.isAuthorized(actor, role) ||
            !stakeholders.hasPermission(actor, keccak256(bytes(permission)))
        ) revert Unauthorized();
    }

    function _requireReference(bytes32 detailsHash, string calldata encryptedCid) private pure {
        if (detailsHash == bytes32(0) || bytes(encryptedCid).length == 0) revert InvalidInput();
    }

    function createOffer(
        bytes32 offerId,
        uint8 kind,
        bytes32 batchId,
        address distributor,
        uint256 quantity,
        bytes32 fromLocation,
        bytes32 toLocation,
        uint64 expiresAt,
        bytes32 detailsHash,
        string calldata encryptedCid
    ) external {
        if (offerId == bytes32(0) || batchId == bytes32(0) || quantity == 0) revert InvalidInput();
        if (kind != 1 && kind != 2) revert InvalidInput();
        if (fromLocation == bytes32(0) || toLocation == bytes32(0)) revert InvalidInput();
        if (expiresAt <= block.timestamp) revert InvalidInput();
        _requireReference(detailsHash, encryptedCid);
        if (offers[offerId].status != OfferStatus.None) revert AlreadyExists();

        if (kind == 1) {
            _requireRole(msg.sender, 2, 'REGISTER_INGREDIENT');
            IngredientRegistry.Batch memory batch = ingredients.getBatch(batchId);
            if (
                batch.supplier != msg.sender ||
                batch.status != IngredientRegistry.Status.Active ||
                batch.expiresAt <= block.timestamp ||
                expiresAt > batch.expiresAt ||
                !ingredients.isValidTraceabilitySource(batchId)
            ) revert InvalidState();
        } else {
            _requireRole(msg.sender, 3, 'INITIATE_TRANSFER');
            ProductRegistry.Product memory product = products.getProduct(batchId);
            if (
                product.manufacturer != msg.sender ||
                product.status != ProductRegistry.Status.Active ||
                product.expiresAt <= block.timestamp ||
                expiresAt > product.expiresAt ||
                !products.isTransferable(batchId)
            ) revert InvalidState();
        }

        _requireRole(distributor, 4, 'RECEIVE_TRANSFER');
        (address warehouseDistributor, ) = ingredientDelivery.warehouses(toLocation);
        if (
            warehouseDistributor != distributor ||
            supplyOrders.locationOwner(fromLocation) != msg.sender ||
            supplyOrders.locationOwner(toLocation) != distributor
        ) revert InvalidState();

        offers[offerId] = Offer({
            sender: msg.sender,
            distributor: distributor,
            kind: kind,
            batchId: batchId,
            quantity: quantity,
            fromLocation: fromLocation,
            toLocation: toLocation,
            expiresAt: expiresAt,
            pickupAt: 0,
            expectedAt: 0,
            createdAt: uint64(block.timestamp),
            updatedAt: uint64(block.timestamp),
            version: 1,
            status: OfferStatus.Requested,
            shipmentId: bytes32(0),
            detailsHash: detailsHash,
            encryptedCid: encryptedCid
        });

        emit CustodyOfferCreated(
            offerId,
            msg.sender,
            distributor,
            kind,
            batchId,
            quantity,
            expiresAt,
            detailsHash,
            encryptedCid
        );
    }

    function acceptOffer(
        bytes32 offerId,
        bytes32 detailsHash,
        string calldata encryptedCid
    ) external {
        Offer storage offer = offers[offerId];
        if (offer.status != OfferStatus.Requested) revert InvalidState();
        if (msg.sender != offer.distributor) revert Unauthorized();
        _requireRole(msg.sender, 4, 'RECEIVE_TRANSFER');
        _requireRole(
            offer.sender,
            offer.kind == 1 ? 2 : 3,
            offer.kind == 1 ? 'REGISTER_INGREDIENT' : 'INITIATE_TRANSFER'
        );
        if (offer.expiresAt <= block.timestamp || offer.shipmentId != bytes32(0))
            revert InvalidState();
        _requireReference(detailsHash, encryptedCid);

        offer.status = OfferStatus.Accepted;
        offer.updatedAt = uint64(block.timestamp);
        offer.version += 1;
        offer.detailsHash = detailsHash;
        offer.encryptedCid = encryptedCid;

        emit CustodyOfferUpdated(
            offerId,
            OfferStatus.Accepted,
            offer.version,
            detailsHash,
            encryptedCid
        );
    }

    function scheduleOffer(
        bytes32 offerId,
        uint64 pickupAt,
        uint64 expectedAt,
        bytes32 detailsHash,
        string calldata encryptedCid
    ) external {
        Offer storage offer = offers[offerId];
        if (
            offer.status != OfferStatus.Requested &&
            offer.status != OfferStatus.Accepted &&
            offer.status != OfferStatus.Scheduled
        ) revert InvalidState();
        if (offer.shipmentId != bytes32(0)) revert InvalidState();
        if (msg.sender != offer.distributor) revert Unauthorized();
        _requireRole(msg.sender, 4, 'RECEIVE_TRANSFER');
        _requireRole(
            offer.sender,
            offer.kind == 1 ? 2 : 3,
            offer.kind == 1 ? 'REGISTER_INGREDIENT' : 'INITIATE_TRANSFER'
        );
        if (
            offer.expiresAt <= block.timestamp ||
            pickupAt <= block.timestamp ||
            pickupAt >= offer.expiresAt ||
            expectedAt <= pickupAt
        ) revert InvalidInput();
        _requireReference(detailsHash, encryptedCid);

        offer.pickupAt = pickupAt;
        offer.expectedAt = expectedAt;
        offer.status = OfferStatus.Scheduled;
        offer.updatedAt = uint64(block.timestamp);
        offer.version += 1;
        offer.detailsHash = detailsHash;
        offer.encryptedCid = encryptedCid;

        emit CustodyOfferScheduled(
            offerId,
            pickupAt,
            expectedAt,
            offer.version,
            detailsHash,
            encryptedCid
        );
    }

    function rejectOffer(
        bytes32 offerId,
        bytes32 detailsHash,
        string calldata encryptedCid
    ) external {
        Offer storage offer = offers[offerId];
        if (
            offer.status != OfferStatus.Requested &&
            offer.status != OfferStatus.Accepted &&
            offer.status != OfferStatus.Scheduled
        ) revert InvalidState();
        if (offer.shipmentId != bytes32(0)) revert InvalidState();
        if (msg.sender != offer.distributor) revert Unauthorized();
        _requireRole(msg.sender, 4, 'RECEIVE_TRANSFER');
        _requireReference(detailsHash, encryptedCid);

        offer.status = OfferStatus.Rejected;
        offer.updatedAt = uint64(block.timestamp);
        offer.version += 1;
        offer.detailsHash = detailsHash;
        offer.encryptedCid = encryptedCid;

        emit CustodyOfferUpdated(
            offerId,
            OfferStatus.Rejected,
            offer.version,
            detailsHash,
            encryptedCid
        );
    }

    function cancelOffer(
        bytes32 offerId,
        bytes32 detailsHash,
        string calldata encryptedCid
    ) external {
        Offer storage offer = offers[offerId];
        if (
            offer.status != OfferStatus.Requested &&
            offer.status != OfferStatus.Accepted &&
            offer.status != OfferStatus.Scheduled
        ) revert InvalidState();
        if (offer.shipmentId != bytes32(0)) revert InvalidState();
        if (msg.sender != offer.sender) revert Unauthorized();
        _requireRole(
            msg.sender,
            offer.kind == 1 ? 2 : 3,
            offer.kind == 1 ? 'REGISTER_INGREDIENT' : 'INITIATE_TRANSFER'
        );
        _requireReference(detailsHash, encryptedCid);

        offer.status = OfferStatus.Cancelled;
        offer.updatedAt = uint64(block.timestamp);
        offer.version += 1;
        offer.detailsHash = detailsHash;
        offer.encryptedCid = encryptedCid;

        emit CustodyOfferUpdated(
            offerId,
            OfferStatus.Cancelled,
            offer.version,
            detailsHash,
            encryptedCid
        );
    }

    function linkShipment(bytes32 offerId, bytes32 shipmentId) external {
        if (shipmentId == bytes32(0)) revert InvalidInput();
        Offer storage offer = offers[offerId];
        if (offer.status != OfferStatus.Scheduled || offer.shipmentId != bytes32(0))
            revert InvalidState();
        if (shipmentToOffer[shipmentId] != bytes32(0)) revert AlreadyExists();
        if (msg.sender != offer.sender && msg.sender != offer.distributor) revert Unauthorized();

        if (offer.kind == 1) {
            IngredientDelivery.RoadShipment memory s = ingredientDelivery.getRoadShipment(
                shipmentId
            );
            if (
                s.status == 0 ||
                s.leg != 1 ||
                s.sender != offer.sender ||
                s.recipient != offer.distributor ||
                s.batchId != offer.batchId ||
                s.quantity != offer.quantity ||
                s.fromLocation != offer.fromLocation ||
                s.toLocation != offer.toLocation
            ) revert ShipmentMismatch();
        } else {
            CustodyTransfer.Transfer memory t = custodyTransfer.getTransfer(shipmentId);
            bytes32 fromLoc = custodyTransfer.dispatchLocation(shipmentId);
            bytes32 toLoc = custodyTransfer.receivingLocation(shipmentId);
            if (
                t.status == CustodyTransfer.Status.None ||
                t.sender != offer.sender ||
                t.recipient != offer.distributor ||
                t.productBatchId != offer.batchId ||
                t.quantity != offer.quantity ||
                fromLoc != offer.fromLocation ||
                toLoc != offer.toLocation
            ) revert ShipmentMismatch();
        }

        offer.shipmentId = shipmentId;
        offer.status = OfferStatus.Linked;
        offer.updatedAt = uint64(block.timestamp);
        offer.version += 1;
        shipmentToOffer[shipmentId] = offerId;

        emit CustodyOfferShipmentLinked(offerId, shipmentId, offer.version);
    }

    function getOffer(bytes32 offerId) external view returns (Offer memory) {
        return offers[offerId];
    }
}
