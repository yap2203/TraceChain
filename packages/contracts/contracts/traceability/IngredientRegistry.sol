// SPDX-License-Identifier: MIT
pragma solidity ^0.8.34;
import {IStakeholderRegistry} from '../interfaces/IStakeholderRegistry.sol';
import {ICredentialRegistry} from '../interfaces/ICredentialRegistry.sol';
import {IIngredientRegistry} from '../interfaces/IIngredientRegistry.sol';

contract IngredientRegistry is IIngredientRegistry {
    struct ContentReference {
        bytes32 contentHash;
        string encryptedCid;
        uint64 updatedAt;
    }
    struct Listing {
        bytes32 metadataHash;
        string encryptedCid;
        bool archived;
    }
    mapping(bytes32 => Listing) private listings;
    mapping(bytes32 => ContentReference) private media;
    event IngredientListingUpdated(
        bytes32 indexed batchId,
        bytes32 metadataHash,
        string encryptedCid
    );
    event IngredientArchived(bytes32 indexed batchId, bool archived);
    event IngredientMediaUpdated(bytes32 indexed batchId, bytes32 contentHash, string encryptedCid);
    function updateMedia(
        bytes32 batchId,
        bytes32 contentHash,
        string calldata encryptedCid
    ) external {
        _listingOwner(batchId);
        if (contentHash == bytes32(0) || bytes(encryptedCid).length == 0) revert InvalidInput();
        media[batchId] = ContentReference(contentHash, encryptedCid, uint64(block.timestamp));
        emit IngredientMediaUpdated(batchId, contentHash, encryptedCid);
    }
    function getMedia(bytes32 batchId) external view returns (ContentReference memory) {
        return media[batchId];
    }
    function listingManagementPolicy() external pure returns (uint8) {
        return 1;
    }
    function getListing(bytes32 batchId) external view returns (Listing memory) {
        return listings[batchId];
    }
    function _listingOwner(bytes32 batchId) private view {
        if (
            batches[batchId].supplier != msg.sender ||
            !stakeholders.isAuthorized(msg.sender, 2) ||
            !stakeholders.hasPermission(msg.sender, keccak256('REGISTER_INGREDIENT'))
        ) revert Unauthorized(msg.sender);
    }
    function updateListing(
        bytes32 batchId,
        bytes32 expectedHash,
        bytes32 metadataHash,
        string calldata cid
    ) external {
        _listingOwner(batchId);
        if (
            metadataHash == bytes32(0) ||
            bytes(cid).length == 0 ||
            listings[batchId].metadataHash != expectedHash
        ) revert InvalidInput();
        listings[batchId].metadataHash = metadataHash;
        listings[batchId].encryptedCid = cid;
        emit IngredientListingUpdated(batchId, metadataHash, cid);
    }
    function setArchived(bytes32 batchId, bool archived) external {
        _listingOwner(batchId);
        listings[batchId].archived = archived;
        emit IngredientArchived(batchId, archived);
    }
    enum Status {
        None,
        Active,
        Suspended,
        Recalled
    }
    struct Batch {
        address supplier;
        bytes32 metadataHash;
        string encryptedCid;
        bytes32 credentialId;
        uint256 totalQuantity;
        uint256 availableQuantity;
        bytes32 unit;
        uint64 producedAt;
        uint64 expiresAt;
        Status status;
    }
    error Unauthorized(address caller);
    error InvalidInput();
    error InvalidState();
    IStakeholderRegistry public immutable stakeholders;
    ICredentialRegistry public immutable credentials;
    address public productRegistry;
    address public override supplyOrders;
    struct ReceivedStock {
        uint256 usable;
        uint256 damaged;
        uint256 rejected;
        uint256 missing;
        uint256 consumed;
    }
    mapping(bytes32 => mapping(address => mapping(bytes32 => ReceivedStock))) private receivedStock;
    mapping(bytes32 => mapping(address => uint256)) public manufacturerUsable;
    event ReceivedStockChanged(
        bytes32 indexed batchId,
        address indexed company,
        bytes32 indexed location,
        uint256 usable
    );

    function configureSupplyOrders(address registry) external {
        if (
            !stakeholders.isAuthorized(msg.sender, 1) ||
            registry.code.length == 0 ||
            supplyOrders != address(0)
        ) revert Unauthorized(msg.sender);
        supplyOrders = registry;
    }
    function reserveSupply(bytes32 batchId, uint256 quantity, bool release) external {
        if (msg.sender != supplyOrders) revert Unauthorized(msg.sender);
        Batch storage batch = batches[batchId];
        if (release) batch.availableQuantity += quantity;
        else {
            if (!isUsable(batchId) || quantity == 0 || quantity > batch.availableQuantity)
                revert InvalidState();
            batch.availableQuantity -= quantity;
        }
    }
    function receiveSupply(
        bytes32 batchId,
        address company,
        bytes32 location,
        uint256 accepted,
        uint256 damaged,
        uint256 rejected,
        uint256 missing
    ) external {
        if (msg.sender != supplyOrders) revert Unauthorized(msg.sender);
        ReceivedStock storage stock = receivedStock[batchId][company][location];
        stock.usable += accepted;
        stock.damaged += damaged;
        stock.rejected += rejected;
        stock.missing += missing;
        manufacturerUsable[batchId][company] += accepted;
        emit ReceivedStockChanged(batchId, company, location, stock.usable);
    }
    function getReceivedStock(
        bytes32 batchId,
        address company,
        bytes32 location
    ) external view returns (ReceivedStock memory) {
        return receivedStock[batchId][company][location];
    }
    function consumeReceived(
        bytes32 batchId,
        uint256 quantity,
        bytes32 productBatchId,
        address manufacturer,
        bytes32 location
    ) external override {
        if (msg.sender != productRegistry) revert Unauthorized(msg.sender);
        ReceivedStock storage stock = receivedStock[batchId][manufacturer][location];
        if (!isValidTraceabilitySource(batchId) || quantity == 0 || stock.usable < quantity)
            revert InvalidState();
        stock.usable -= quantity;
        stock.consumed += quantity;
        manufacturerUsable[batchId][manufacturer] -= quantity;
        emit IngredientConsumed(batchId, productBatchId, quantity);
        emit ReceivedStockChanged(batchId, manufacturer, location, stock.usable);
    }
    function correctReceived(
        bytes32 batchId,
        address company,
        bytes32 location,
        uint256 usable
    ) external {
        if (msg.sender != supplyOrders) revert Unauthorized(msg.sender);
        ReceivedStock storage stock = receivedStock[batchId][company][location];
        // Only reductions of currently usable stock are allowed; consumed stock is immutable.
        if (usable > stock.usable) revert InvalidState();
        manufacturerUsable[batchId][company] -= stock.usable - usable;
        stock.usable = usable;
        emit ReceivedStockChanged(batchId, company, location, usable);
    }
    mapping(bytes32 => Batch) private batches;
    event IngredientBatchRegistered(
        bytes32 indexed batchId,
        address indexed supplier,
        bytes32 indexed credentialId,
        uint256 quantity,
        bytes32 metadataHash,
        string encryptedCid
    );
    event IngredientConsumed(
        bytes32 indexed batchId,
        bytes32 indexed productBatchId,
        uint256 quantity
    );
    event IngredientStatusChanged(
        bytes32 indexed batchId,
        Status status,
        bytes32 reasonHash,
        string reasonCid
    );
    constructor(address stakeholderRegistry, address credentialRegistry) {
        stakeholders = IStakeholderRegistry(stakeholderRegistry);
        credentials = ICredentialRegistry(credentialRegistry);
    }
    function configureProductRegistry(address registry) external {
        if (
            !stakeholders.isAuthorized(msg.sender, 1) ||
            registry.code.length == 0 ||
            productRegistry != address(0)
        ) revert Unauthorized(msg.sender);
        productRegistry = registry;
    }
    function registerBatch(
        bytes32 batchId,
        bytes32 metadataHash,
        string calldata encryptedCid,
        bytes32 credentialId,
        uint256 quantity,
        bytes32 unit,
        uint64 producedAt,
        uint64 expiresAt
    ) external {
        if (!stakeholders.hasPermission(msg.sender, keccak256('REGISTER_INGREDIENT')))
            revert Unauthorized(msg.sender);
        if (
            batchId == bytes32(0) ||
            metadataHash == bytes32(0) ||
            credentialId == bytes32(0) ||
            quantity == 0 ||
            unit == bytes32(0) ||
            producedAt > block.timestamp ||
            expiresAt <= block.timestamp ||
            batches[batchId].status != Status.None ||
            !credentials.isCredentialValid(credentialId) ||
            credentials.credentialSubject(credentialId) != msg.sender ||
            // A per-order credential is also type 2 but is issued by another company.
            credentials.credentialIssuer(credentialId) != msg.sender ||
            credentials.credentialTypeOf(credentialId) != 2
        ) revert InvalidInput();
        batches[batchId] = Batch(
            msg.sender,
            metadataHash,
            encryptedCid,
            credentialId,
            quantity,
            quantity,
            unit,
            producedAt,
            expiresAt,
            Status.Active
        );
        emit IngredientBatchRegistered(
            batchId,
            msg.sender,
            credentialId,
            quantity,
            metadataHash,
            encryptedCid
        );
    }
    function consumeIngredient(
        bytes32 batchId,
        uint256 quantity,
        bytes32 productBatchId
    ) external override {
        if (msg.sender != productRegistry) revert Unauthorized(msg.sender);
        if (supplyOrders != address(0)) revert InvalidState();
        Batch storage batch = batches[batchId];
        if (!isUsable(batchId) || quantity == 0 || batch.availableQuantity < quantity)
            revert InvalidState();
        batch.availableQuantity -= quantity;
        emit IngredientConsumed(batchId, productBatchId, quantity);
    }
    function setStatus(
        bytes32 batchId,
        Status status,
        bytes32 reasonHash,
        string calldata reasonCid
    ) external {
        Batch storage batch = batches[batchId];
        if (msg.sender != batch.supplier && !stakeholders.isAuthorized(msg.sender, 1))
            revert Unauthorized(msg.sender);
        if (
            batch.status == Status.None ||
            batch.status == Status.Recalled ||
            status == Status.None ||
            reasonHash == bytes32(0) ||
            bytes(reasonCid).length == 0
        ) revert InvalidState();
        batch.status = status;
        emit IngredientStatusChanged(batchId, status, reasonHash, reasonCid);
    }
    function isUsable(bytes32 batchId) public view override returns (bool) {
        Batch storage batch = batches[batchId];
        return batch.availableQuantity > 0 && isValidTraceabilitySource(batchId);
    }
    function evidenceDetails(
        bytes32 batchId
    )
        external
        view
        override
        returns (address supplier, bytes32 credentialId, bool validTraceabilitySource)
    {
        Batch storage batch = batches[batchId];
        if (batch.status == Status.None) revert InvalidInput();
        return (batch.supplier, batch.credentialId, isValidTraceabilitySource(batchId));
    }
    function isValidTraceabilitySource(bytes32 batchId) public view override returns (bool) {
        Batch storage batch = batches[batchId];
        return
            batch.status == Status.Active &&
            batch.expiresAt > block.timestamp &&
            stakeholders.isAuthorized(batch.supplier, 2) &&
            credentials.isCredentialValid(batch.credentialId);
    }
    function getBatch(bytes32 batchId) external view returns (Batch memory) {
        if (batches[batchId].status == Status.None) revert InvalidInput();
        return batches[batchId];
    }
}
