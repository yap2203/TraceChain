import { expect } from 'chai';
import { network } from 'hardhat';

const { ethers, networkHelpers } = await network.create();

describe('CustodyOfferRegistry', () => {
  async function fixture() {
    const [admin, supplier, manufacturer, distributor, retailer, stranger] =
      await ethers.getSigners();
    const stakeholders = await ethers.deployContract('StakeholderRegistry', [admin.address]);
    const credentials = await ethers.deployContract('CredentialRegistry', [stakeholders]);
    await stakeholders.configureCredentialRegistry(credentials);
    const evidence = await ethers.deployContract('EvidenceRegistry', [stakeholders, credentials]);
    const ingredients = await ethers.deployContract('IngredientRegistry', [
      stakeholders,
      credentials,
    ]);
    await evidence.configureIngredientRegistry(ingredients);
    const products = await ethers.deployContract('ProductRegistry', [
      stakeholders,
      ingredients,
      evidence,
    ]);
    await ingredients.configureProductRegistry(products);
    const custody = await ethers.deployContract('CustodyTransfer', [stakeholders, products]);
    const orders = await ethers.deployContract('SupplyChainOrders', [
      stakeholders,
      ingredients,
      products,
      evidence,
      custody,
    ]);
    await ingredients.configureSupplyOrders(orders);
    await custody.configureSupplyOrders(orders);
    const deliveryAddr = await orders.ingredientDelivery();
    const delivery = await ethers.getContractAt('IngredientDelivery', deliveryAddr);

    const expiry = (await networkHelpers.time.latest()) + 86400 * 30;
    for (const [signer, role] of [
      [supplier, 2],
      [manufacturer, 3],
      [distributor, 4],
      [retailer, 5],
    ] as const) {
      const appId = ethers.id('app:' + signer.address);
      const vcHash = ethers.id('vc:' + signer.address);
      await stakeholders
        .connect(signer)
        .submitApplication(appId, ethers.id('profile'), 'ipfs:profile', role, ethers.ZeroHash);
      await credentials.registerCredential(
        ethers.id('cred:' + signer.address),
        vcHash,
        'ipfs:vc',
        signer.address,
        1,
        expiry,
      );
      await stakeholders.approveApplication(appId, vcHash, 'ipfs:vc', expiry);
    }

    const supLoc = ethers.id('loc:sup');
    const fromLoc = ethers.id('loc:mfg');
    const toLoc = ethers.id('loc:dist-warehouse');
    const otherLoc = ethers.id('loc:retailer');
    await orders.connect(supplier).registerLocation(supLoc, ethers.id('loc-sup'), 'ipfs:loc-sup');
    await orders
      .connect(manufacturer)
      .registerLocation(fromLoc, ethers.id('loc-mfg'), 'ipfs:loc-mfg');
    await orders
      .connect(distributor)
      .registerLocation(toLoc, ethers.id('loc-dist'), 'ipfs:loc-dist');
    await orders.connect(retailer).registerLocation(otherLoc, ethers.id('loc-ret'), 'ipfs:loc-ret');
    await delivery.connect(distributor).registerWarehouse(toLoc, 'Central Warehouse');

    const producedAt = (await networkHelpers.time.latest()) - 60;
    const ingCredId = ethers.id('ing-cred-1');
    await credentials
      .connect(supplier)
      .registerCredential(
        ingCredId,
        ethers.id('ing:vc'),
        'ipfs:ing-vc',
        supplier.address,
        2,
        expiry,
      );
    const ingBatchId = ethers.id('ing:batch-1');
    await ingredients
      .connect(supplier)
      .registerBatch(
        ingBatchId,
        ethers.id('ing:meta'),
        'ipfs:ing-meta',
        ingCredId,
        100,
        ethers.encodeBytes32String('kg'),
        producedAt,
        expiry,
      );
    const warehouseShipmentId = ethers.id('ing:warehouse-shipment');
    await delivery.connect(supplier).dispatchToWarehouse({
      shipmentId: warehouseShipmentId,
      referenceId: ingBatchId,
      quantity: 10,
      fromLocation: supLoc,
      toLocation: toLoc,
      vehicle: 'VAB 1234',
      occurredAt: await networkHelpers.time.latest(),
      expectedAt: expiry - 1,
    });
    await delivery.connect(distributor).decideWarehouseShipment(warehouseShipmentId, 1);
    await delivery
      .connect(distributor)
      .receiveRoadShipmentWithVehicle(
        ethers.id('ing:warehouse-receipt'),
        warehouseShipmentId,
        10,
        await networkHelpers.time.latest(),
        '',
      );
    const warehouseShipment = await delivery.getRoadShipment(warehouseShipmentId);
    const ingOrderId = ethers.id('ing:order-1');
    await delivery
      .connect(manufacturer)
      .placeCustodyOrder(
        ingOrderId,
        warehouseShipment.positionId,
        10,
        fromLoc,
        expiry - 1,
        ethers.id('details'),
        'encrypted',
      );
    await orders.connect(supplier).decideRequest(ingOrderId, 1, ethers.id('approved'), 'encrypted');
    const factoryShipmentId = ethers.id('ing:factory-shipment');
    await delivery.connect(distributor).dispatchCustodyOrder({
      shipmentId: factoryShipmentId,
      referenceId: ingOrderId,
      quantity: 10,
      fromLocation: toLoc,
      toLocation: fromLoc,
      vehicle: 'VAB 1234',
      occurredAt: await networkHelpers.time.latest(),
      expectedAt: expiry - 1,
    });
    await delivery
      .connect(manufacturer)
      .receiveRoadShipmentWithVehicle(
        ethers.id('ing:receipt-1'),
        factoryShipmentId,
        10,
        await networkHelpers.time.latest(),
        '',
      );

    const batchId = ethers.id('prod:batch-1');
    await products
      .connect(manufacturer)
      .createProductAt(
        batchId,
        ethers.id('prod:meta'),
        'ipfs:prod-meta',
        100,
        ethers.encodeBytes32String('each'),
        producedAt,
        expiry,
        [ingBatchId],
        [10],
        fromLoc,
      );
    const prodCredId = ethers.id('prod:cred-1');
    await credentials
      .connect(manufacturer)
      .registerCredential(
        prodCredId,
        ethers.id('prod:cred-hash-1'),
        'ipfs://prod-cred-1',
        manufacturer.address,
        4,
        expiry,
      );
    await products.connect(manufacturer).registerProductCredential(batchId, prodCredId);

    const offerRegistry = await ethers.deployContract('CustodyOfferRegistry', [
      await stakeholders.getAddress(),
      await ingredients.getAddress(),
      await products.getAddress(),
      await orders.getAddress(),
      deliveryAddr,
      await custody.getAddress(),
    ]);

    return {
      admin,
      supplier,
      manufacturer,
      distributor,
      retailer,
      stranger,
      stakeholders,
      ingredients,
      products,
      credentials,
      custody,
      orders,
      delivery,
      offerRegistry,
      supLoc,
      fromLoc,
      toLoc,
      otherLoc,
      ingBatchId,
      batchId,
      prodCredId,
      expiry,
    };
  }

  it('enforces create, accept, schedule, and authentic shipment linkage without reserving stock early', async () => {
    const f = await fixture();
    const offerId = ethers.id('offer-1');
    const now = await networkHelpers.time.latest();
    const pickupAt = now + 3600;
    const expectedAt = now + 7200;

    await expect(
      f.offerRegistry.connect(f.stranger).getFunction('createOffer')(
        offerId,
        2,
        f.batchId,
        f.distributor.address,
        25,
        f.fromLoc,
        f.toLoc,
        f.expiry,
        ethers.id('d1'),
        'ipfs://cid1',
      ),
    ).to.be.revertedWithCustomError(f.offerRegistry, 'Unauthorized');

    await f.offerRegistry.connect(f.manufacturer).getFunction('createOffer')(
      offerId,
      2,
      f.batchId,
      f.distributor.address,
      25,
      f.fromLoc,
      f.toLoc,
      f.expiry,
      ethers.id('d1'),
      'ipfs://cid1',
    );

    // Creating an offer does NOT reserve or move custody inventory.
    expect(await f.custody.locationStock(f.batchId, f.manufacturer.address, f.fromLoc)).to.equal(0);

    // Duplicate offer ID fails.
    await expect(
      f.offerRegistry.connect(f.manufacturer).getFunction('createOffer')(
        offerId,
        2,
        f.batchId,
        f.distributor.address,
        25,
        f.fromLoc,
        f.toLoc,
        f.expiry,
        ethers.id('d1'),
        'ipfs://cid1',
      ),
    ).to.be.revertedWithCustomError(f.offerRegistry, 'AlreadyExists');

    // Only assigned distributor can accept/schedule.
    await expect(
      f.offerRegistry.connect(f.manufacturer).getFunction('acceptOffer')(
        offerId,
        ethers.id('d2'),
        'ipfs://cid2',
      ),
    ).to.be.revertedWithCustomError(f.offerRegistry, 'Unauthorized');

    await f.offerRegistry.connect(f.distributor).getFunction('acceptOffer')(
      offerId,
      ethers.id('d2'),
      'ipfs://cid2',
    );
    await f.offerRegistry.connect(f.distributor).getFunction('scheduleOffer')(
      offerId,
      pickupAt,
      expectedAt,
      ethers.id('d3'),
      'ipfs://cid3',
    );

    const scheduled = await f.offerRegistry.getOffer(offerId);
    expect(scheduled.status).to.equal(3); // Scheduled
    expect(scheduled.version).to.equal(3);
    expect(scheduled.pickupAt).to.equal(pickupAt);
    expect(scheduled.encryptedCid).to.equal('ipfs://cid3');

    // Arbitrary / non-existent shipment ID cannot be linked.
    const fakeShipmentId = ethers.id('fake-shipment');
    await expect(
      f.offerRegistry.connect(f.manufacturer).getFunction('linkShipment')(offerId, fakeShipmentId),
    ).to.be.revertedWithCustomError(f.custody, 'InvalidInput');

    // Real dispatch creates the authoritative transfer, then linkShipment succeeds once.
    const transferId = ethers.id('real-shipment');
    const dispatchAt = (await networkHelpers.time.latest()) + 1;
    await networkHelpers.time.setNextBlockTimestamp(dispatchAt);
    await f.custody
      .connect(f.manufacturer)
      .createRoadTransfer(
        transferId,
        f.batchId,
        f.distributor.address,
        25,
        expectedAt,
        ethers.id('ship-meta'),
        'ipfs://ship',
        f.fromLoc,
        f.toLoc,
        dispatchAt,
        'ABC-123',
      );

    await f.offerRegistry.connect(f.manufacturer).getFunction('linkShipment')(offerId, transferId);
    const linked = await f.offerRegistry.getOffer(offerId);
    expect(linked.status).to.equal(6); // Linked
    expect(linked.shipmentId).to.equal(transferId);

    // Replay or second linkage fails.
    await expect(
      f.offerRegistry.connect(f.manufacturer).getFunction('linkShipment')(offerId, transferId),
    ).to.be.revertedWithCustomError(f.offerRegistry, 'InvalidState');
  });

  it('supports sender cancellation and distributor rejection, and blocks later transitions', async () => {
    const f = await fixture();
    const offerA = ethers.id('offer-cancel');
    const offerB = ethers.id('offer-reject');

    await f.offerRegistry.connect(f.manufacturer).getFunction('createOffer')(
      offerA,
      2,
      f.batchId,
      f.distributor.address,
      10,
      f.fromLoc,
      f.toLoc,
      f.expiry,
      ethers.id('a1'),
      'ipfs://a1',
    );
    await expect(
      f.offerRegistry.connect(f.distributor).getFunction('cancelOffer')(
        offerA,
        ethers.id('a2'),
        'ipfs://a2',
      ),
    ).to.be.revertedWithCustomError(f.offerRegistry, 'Unauthorized');

    await f.offerRegistry.connect(f.manufacturer).getFunction('cancelOffer')(
      offerA,
      ethers.id('a2'),
      'ipfs://a2',
    );
    expect((await f.offerRegistry.getOffer(offerA)).status).to.equal(5); // Cancelled

    await expect(
      f.offerRegistry.connect(f.distributor).getFunction('acceptOffer')(
        offerA,
        ethers.id('a3'),
        'ipfs://a3',
      ),
    ).to.be.revertedWithCustomError(f.offerRegistry, 'InvalidState');

    await f.offerRegistry.connect(f.manufacturer).getFunction('createOffer')(
      offerB,
      2,
      f.batchId,
      f.distributor.address,
      10,
      f.fromLoc,
      f.toLoc,
      f.expiry,
      ethers.id('b1'),
      'ipfs://b1',
    );
    await f.offerRegistry.connect(f.distributor).getFunction('rejectOffer')(
      offerB,
      ethers.id('b2'),
      'ipfs://b2',
    );
    expect((await f.offerRegistry.getOffer(offerB)).status).to.equal(4); // Rejected
  });

  it('supports supplier ingredient offers and links to IngredientDelivery warehouse dispatch', async () => {
    const f = await fixture();
    const offerId = ethers.id('offer-ing-1');
    const now = await networkHelpers.time.latest();
    const pickupAt = now + 3600;
    const expectedAt = now + 7200;

    await f.offerRegistry.connect(f.supplier).getFunction('createOffer')(
      offerId,
      1,
      f.ingBatchId,
      f.distributor.address,
      20,
      f.supLoc,
      f.toLoc,
      f.expiry,
      ethers.id('ing-d1'),
      'ipfs://ing1',
    );
    await f.offerRegistry.connect(f.distributor).getFunction('scheduleOffer')(
      offerId,
      pickupAt,
      expectedAt,
      ethers.id('ing-d2'),
      'ipfs://ing2',
    );

    const shipmentId = ethers.id('ing-ship-1');
    const dispatchAt = (await networkHelpers.time.latest()) + 1;
    await networkHelpers.time.setNextBlockTimestamp(dispatchAt);
    await f.delivery.connect(f.supplier).dispatchToWarehouse({
      shipmentId,
      referenceId: f.ingBatchId,
      quantity: 20,
      fromLocation: f.supLoc,
      toLocation: f.toLoc,
      vehicle: 'ING-001',
      occurredAt: dispatchAt,
      expectedAt,
    });

    await f.offerRegistry.connect(f.supplier).getFunction('linkShipment')(offerId, shipmentId);
    const linked = await f.offerRegistry.getOffer(offerId);
    expect(linked.status).to.equal(6);
    expect(linked.shipmentId).to.equal(shipmentId);
  });

  it('rejects createOffer for recalled or non-transferable ingredient and product batches', async () => {
    const f = await fixture();

    await f.ingredients
      .connect(f.supplier)
      .setStatus(f.ingBatchId, 3, ethers.id('quality hold'), 'ipfs://hold');
    await expect(
      f.offerRegistry.connect(f.supplier).getFunction('createOffer')(
        ethers.id('offer-recalled-ing'),
        1,
        f.ingBatchId,
        f.distributor.address,
        10,
        f.supLoc,
        f.toLoc,
        f.expiry,
        ethers.id('d-ing-revoked'),
        'ipfs://ing-revoked',
      ),
    ).to.be.revertedWithCustomError(f.offerRegistry, 'InvalidState');

    await f.products.connect(f.manufacturer).setStatus(f.batchId, 3, ethers.id('recalled'));
    await expect(
      f.offerRegistry.connect(f.manufacturer).getFunction('createOffer')(
        ethers.id('offer-recalled-prod'),
        2,
        f.batchId,
        f.distributor.address,
        10,
        f.fromLoc,
        f.toLoc,
        f.expiry,
        ethers.id('d-prod-revoked'),
        'ipfs://prod-revoked',
      ),
    ).to.be.revertedWithCustomError(f.offerRegistry, 'InvalidState');
  });

  it('rejects createOffer for a product batch without a linked valid Product Batch VC', async () => {
    const f = await fixture();
    await f.credentials
      .connect(f.manufacturer)
      .revokeCredential(f.prodCredId, ethers.id('revoked'));
    expect(await f.products.isTransferable(f.batchId)).to.equal(false);
    await expect(
      f.offerRegistry.connect(f.manufacturer).getFunction('createOffer')(
        ethers.id('offer-revoked-vc-prod'),
        2,
        f.batchId,
        f.distributor.address,
        5,
        f.fromLoc,
        f.toLoc,
        f.expiry,
        ethers.id('d-revoked-vc'),
        'ipfs://revoked-vc',
      ),
    ).to.be.revertedWithCustomError(f.offerRegistry, 'InvalidState');
  });
});
