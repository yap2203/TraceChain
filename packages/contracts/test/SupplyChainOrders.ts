import { rejects } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'chai';
import { network } from 'hardhat';
import type { BaseContract, ContractRunner } from 'ethers';
import { CompanyRole } from '@tracechain/shared';
const { ethers, networkHelpers } = await network.create();
function signed<T extends BaseContract>(contract: T, actor: ContractRunner): T {
  return contract.connect(actor) as unknown as T;
}
async function gasUsed(transaction: { wait(): Promise<{ gasUsed: bigint } | null> }) {
  const receipt = await transaction.wait();
  if (!receipt) throw new Error('Local gas measurement transaction was not mined');
  return receipt.gasUsed;
}

// OrdersService only accepts retrieved metadata that matches the on-chain hash and batch binding.
const sha256 = (value: string) => `0x${createHash('sha256').update(value).digest('hex')}`;
const productPayload = JSON.stringify({
  batchReference: 'finished-product',
  productName: 'Finished product',
});

describe('Orders, physical ingredient inventory and downstream recall links', function () {
  // Metadata is served from the confirmed CID; unrelated private records are fixture placeholders.
  function localMetadata(
    supplierWallet: string,
    manufacturerWallet: string,
    privateContents: Map<string, string>,
  ) {
    const ingredient = JSON.stringify({ metadata: ingredientMetadata(supplierWallet) });
    return {
      store: {
        decrypt: async (payload: string) => payload,
        retrieveAndDecrypt: async (cid: string) =>
          privateContents.get(cid) ??
          (cid === 'encrypted-ingredient-metadata'
            ? ingredient
            : cid === 'encrypted-product-metadata'
              ? productPayload
              : undefined),
      },
      repository: {
        findPrivate: async (_kind: string, recordId: string) =>
          recordId === ethers.id('finished-product')
            ? {
                owner: manufacturerWallet,
                contentHash: sha256(productPayload),
                cid: 'encrypted-product-metadata',
                payload: productPayload,
              }
            : undefined,
      },
    };
  }
  function ingredientMetadata(supplierWallet: string) {
    return { batchId: 'ingredient-grams', supplierWallet };
  }
  async function warehouseFixture() {
    const f = await buildFixture(7 * 86400);
    const delivery = await ethers.getContractAt(
      'IngredientDelivery',
      await f.orders.ingredientDelivery(),
    );
    await signed(delivery, f.distributor).registerWarehouse(f.transit, 'Warehouse A');
    const shipmentId = ethers.id('warehouse-placement');
    const road = {
      shipmentId,
      referenceId: f.batchId,
      quantity: 100,
      fromLocation: f.source,
      toLocation: f.transit,
      vehicle: 'VAB 1234',
      occurredAt: await networkHelpers.time.latest(),
      expectedAt: f.expiry - 1,
    };
    await signed(delivery, f.supplier).dispatchToWarehouse(road);
    const shipment = await delivery.getRoadShipment(shipmentId);
    const place = (name: string, quantity: number, expiresAt = f.expiry - 1) =>
      signed(delivery, f.manufacturer).placeCustodyOrder(
        ethers.id(name),
        shipment.positionId,
        quantity,
        f.destination,
        expiresAt,
        ethers.id('details'),
        'encrypted',
      );
    return { ...f, delivery, shipmentId, road, positionId: shipment.positionId, place };
  }
  it('makes a custody ingredient order dispatchable with only Supplier approval', async function () {
    const f = await networkHelpers.loadFixture(warehouseFixture);
    const gas: bigint[] = [];
    gas.push(
      await gasUsed(
        await signed(f.delivery, f.distributor).decideWarehouseShipment(f.shipmentId, 1),
      ),
    );
    gas.push(
      await gasUsed(
        await signed(f.delivery, f.distributor).receiveRoadShipmentWithVehicle(
          ethers.id('atomic-intake'),
          f.shipmentId,
          100,
          await networkHelpers.time.latest(),
          '',
        ),
      ),
    );
    gas.push(await gasUsed(await f.place('atomic-ingredient-approval', 60)));
    const orderId = ethers.id('atomic-ingredient-approval');
    const tx = await signed(f.orders, f.supplier).decideRequest(
      orderId,
      1,
      ethers.id('approve'),
      'encrypted',
    );
    const approval = await tx.wait();
    if (!approval) throw new Error('Ingredient approval was not mined');
    gas.push(approval.gasUsed);
    expect(await f.delivery.deliveryArranged(orderId)).to.equal(true);
    expect((await f.delivery.getPosition(f.positionId)).reserved).to.equal(60n);
    await expect(
      signed(f.orders, f.supplier).decideRequest(orderId, 1, ethers.id('approve'), 'encrypted'),
    ).to.revert(ethers);
    gas.push(
      await gasUsed(
        await signed(f.delivery, f.distributor).dispatchCustodyOrder({
          ...f.road,
          shipmentId: ethers.id('atomic-dispatch'),
          referenceId: orderId,
          quantity: 60,
          fromLocation: f.transit,
          toLocation: f.destination,
          occurredAt: await networkHelpers.time.latest(),
        }),
      ),
    );
    expect((await f.delivery.getPosition(f.positionId)).position.quantity).to.equal(40n);
    expect(await f.ingredients.manufacturerUsable(f.batchId, f.manufacturer.address)).to.equal(0n);
    gas.push(
      await gasUsed(
        await signed(f.delivery, f.manufacturer).receiveRoadShipmentWithVehicle(
          ethers.id('atomic-delivery-receipt'),
          ethers.id('atomic-dispatch'),
          60,
          await networkHelpers.time.latest(),
          '',
        ),
      ),
    );
    console.info(`Ingredient approval with delivery authorization gas: ${approval.gasUsed}`);
    console.info(
      `Ingredient custody-order legs: 6 transactions, ${gas.reduce((sum, used) => sum + used, 0n)} gas`,
    );
  });
  it('rejects a direct Ingredient delivery request outside custody placement', async function () {
    const f = await networkHelpers.loadFixture(warehouseFixture);
    await expect(
      signed(f.orders, f.manufacturer).requestIngredientDelivery(
        ethers.id('direct-delivery'),
        f.batchId,
        10,
        f.expiry - 1,
        ethers.id('direct-details'),
        'encrypted',
      ),
    ).to.be.revertedWithCustomError(f.orders, 'Unauthorized');
    expect((await f.orders.getOrder(ethers.id('direct-delivery'))).buyer).to.equal(
      ethers.ZeroAddress,
    );
  });
  it('credits warehouse stock only after recipient receipt and rejects forged road metadata', async function () {
    const f = await networkHelpers.loadFixture(warehouseFixture);
    expect((await f.ingredients.getBatch(f.batchId)).availableQuantity).to.equal(199900n);
    expect((await f.delivery.getPosition(f.positionId)).available).to.equal(0n);
    await expect(f.place('before-warehouse-receipt', 1)).to.be.revertedWithCustomError(
      f.delivery,
      'InvalidState',
    );
    await expect(
      signed(f.delivery, f.manufacturer).receiveRoadShipmentWithVehicle(
        ethers.id('wrong'),
        f.shipmentId,
        100,
        await networkHelpers.time.latest(),
        '',
      ),
    ).to.be.revertedWithCustomError(f.delivery, 'InvalidState');
    for (const changes of [
      { vehicle: ' ' },
      { occurredAt: f.expiry },
      { fromLocation: f.destination },
      { toLocation: f.shop },
    ]) {
      await expect(
        signed(f.delivery, f.supplier).dispatchToWarehouse({
          ...f.road,
          shipmentId: ethers.id(JSON.stringify(changes)),
          ...changes,
        }),
      ).to.revert(ethers);
    }
    const receiptId = ethers.id('warehouse-receipt');
    await signed(f.delivery, f.distributor).decideWarehouseShipment(f.shipmentId, 1);
    await signed(f.delivery, f.distributor).receiveRoadShipmentWithVehicle(
      receiptId,
      f.shipmentId,
      100,
      await networkHelpers.time.latest(),
      '',
    );
    expect((await f.delivery.getPosition(f.positionId)).available).to.equal(100n);
    await expect(
      signed(f.delivery, f.distributor).receiveRoadShipmentWithVehicle(
        receiptId,
        f.shipmentId,
        1,
        await networkHelpers.time.latest(),
        '',
      ),
    ).to.be.revertedWithCustomError(f.delivery, 'InvalidState');
    const record = await f.delivery.getRoadShipment(f.shipmentId);
    expect(record.confirmedBy).to.equal(f.supplier.address);
    expect(record.vehicle).to.equal('VAB 1234');
    expect(record.unit).to.equal(ethers.encodeBytes32String('g'));
    expect(record.recordedAt).to.be.greaterThanOrEqual(record.dispatchedAt);
  });
  async function approvedCustodyFixture() {
    const f = await warehouseFixture();
    await signed(f.delivery, f.distributor).decideWarehouseShipment(f.shipmentId, 1);
    await signed(f.delivery, f.distributor).receiveRoadShipmentWithVehicle(
      ethers.id('intake'),
      f.shipmentId,
      100,
      await networkHelpers.time.latest(),
      '',
    );
    const requestId = ethers.id('supplier-selects-fulfilment');
    await f.place('supplier-selects-fulfilment', 10);
    await signed(f.orders, f.supplier).decideRequest(
      requestId,
      1,
      ethers.id('approved'),
      'encrypted',
    );
    return { ...f, requestId };
  }
  it('uses custody selected at placement with one approval and fulfils exactly once', async function () {
    const f = await networkHelpers.loadFixture(approvedCustodyFixture);
    expect(await f.delivery.fulfilmentPolicy()).to.equal(2n);
    expect((await f.delivery.getPosition(f.positionId)).available).to.equal(90n);
    expect((await f.delivery.custodyOrders(f.requestId)).quantity).to.equal(10n);
    expect(await f.delivery.deliveryArranged(f.requestId)).to.equal(true);
    expect((await f.delivery.get(f.requestId)).stage).to.equal(3n);
    expect((await f.ingredients.getBatch(f.batchId)).availableQuantity).to.equal(199900n);
    await expect(
      f.supplier.sendTransaction({
        to: f.delivery.target,
        data: new ethers.Interface([
          'function arrangeFromCustody(bytes32,bytes32,bytes32)',
        ]).encodeFunctionData('arrangeFromCustody', [f.requestId, f.positionId, f.destination]),
      }),
    ).to.revert(ethers);
    await expect(
      signed(f.delivery, f.distributor).act(
        2,
        f.distributor.address,
        f.requestId,
        ethers.ZeroAddress,
        ethers.ZeroHash,
        0,
        ethers.ZeroHash,
        ethers.ZeroHash,
        0,
        '',
      ),
    ).to.revert(ethers);
    const shipmentId = ethers.id('from-custody');
    await signed(f.delivery, f.distributor).dispatchCustodyOrder({
      shipmentId,
      referenceId: f.requestId,
      quantity: 10,
      fromLocation: f.transit,
      toLocation: f.destination,
      vehicle: 'VAB 1234',
      occurredAt: await networkHelpers.time.latest(),
      expectedAt: f.expiry - 1,
    });
    await signed(f.delivery, f.manufacturer).receiveRoadShipmentWithVehicle(
      ethers.id('factory-receipt'),
      shipmentId,
      10,
      await networkHelpers.time.latest(),
      '',
    );
    expect(await f.ingredients.manufacturerUsable(f.batchId, f.manufacturer.address)).to.equal(10n);
    expect((await f.delivery.getPosition(f.positionId)).position.quantity).to.equal(90n);
    expect((await f.ingredients.getBatch(f.batchId)).availableQuantity).to.equal(199900n);
    expect(f.orders.interface.hasFunction('confirmApprovedIngredientReceipt')).to.equal(false);
  });
  it('rejects custody shortage and wrong parties/locations at order placement', async function () {
    const f = await networkHelpers.loadFixture(approvedCustodyFixture);
    await expect(f.place('oversubscribed', 95)).to.revert(ethers);
    await expect(
      signed(f.delivery, f.supplier).placeCustodyOrder(
        ethers.id('foreign'),
        f.positionId,
        1,
        f.destination,
        f.expiry - 1,
        ethers.id('details'),
        'encrypted',
      ),
    ).to.revert(ethers);
    await expect(
      signed(f.delivery, f.manufacturer).placeCustodyOrder(
        ethers.id('bad-location'),
        f.positionId,
        1,
        f.source,
        f.expiry - 1,
        ethers.id('details'),
        'encrypted',
      ),
    ).to.revert(ethers);
    expect((await f.delivery.getPosition(f.positionId)).available).to.equal(90n);
    expect((await f.delivery.get(f.requestId)).stage).to.equal(3n);
  });
  it('releases unshipped custody reservations at request expiry without another seller step', async function () {
    const f = await networkHelpers.loadFixture(approvedCustodyFixture);
    await networkHelpers.time.increaseTo(f.expiry - 1);
    expect((await f.delivery.get(f.requestId)).stage).to.equal(6n);
    expect((await f.delivery.getPosition(f.positionId)).available).to.equal(100n);
  });
  it('lets only the Distributor accept or reject custody and restores Supplier stock only after confirmed return', async function () {
    const f = await networkHelpers.loadFixture(warehouseFixture);
    await expect(
      signed(f.delivery, f.distributor).receiveRoadShipmentWithVehicle(
        ethers.id('early'),
        f.shipmentId,
        100,
        await networkHelpers.time.latest(),
        '',
      ),
    ).to.be.revertedWithCustomError(f.delivery, 'InvalidState');
    await expect(
      signed(f.delivery, f.supplier).decideWarehouseShipment(f.shipmentId, 1),
    ).to.be.revertedWithCustomError(f.delivery, 'Unauthorized');
    await signed(f.delivery, f.distributor).decideWarehouseShipment(f.shipmentId, 2);
    expect((await f.delivery.getRoadShipment(f.shipmentId)).status).to.equal(4n);
    expect((await f.delivery.getPosition(f.positionId)).available).to.equal(0n);
    expect((await f.ingredients.getBatch(f.batchId)).availableQuantity).to.equal(199900n);
    await expect(
      signed(f.delivery, f.distributor).decideWarehouseShipment(f.shipmentId, 1),
    ).to.be.revertedWithCustomError(f.delivery, 'InvalidState');
    await expect(
      signed(f.delivery, f.distributor).receiveRoadShipmentWithVehicle(
        ethers.id('rejected'),
        f.shipmentId,
        100,
        await networkHelpers.time.latest(),
        '',
      ),
    ).to.be.revertedWithCustomError(f.delivery, 'InvalidState');
    await expect(
      signed(f.delivery, f.manufacturer).confirmRejectedReturn(
        ethers.id('wrong-return'),
        f.shipmentId,
        await networkHelpers.time.latest(),
      ),
    ).to.be.revertedWithCustomError(f.delivery, 'Unauthorized');
    await signed(f.delivery, f.supplier).confirmRejectedReturn(
      ethers.id('returned'),
      f.shipmentId,
      await networkHelpers.time.latest(),
    );
    expect((await f.ingredients.getBatch(f.batchId)).availableQuantity).to.equal(200000n);
    await expect(
      signed(f.delivery, f.supplier).confirmRejectedReturn(
        ethers.id('duplicate-return'),
        f.shipmentId,
        await networkHelpers.time.latest(),
      ),
    ).to.be.revertedWithCustomError(f.delivery, 'InvalidState');
  });
  it('requires a current requested Supplier proof before custody acceptance and receipt', async function () {
    const f = await networkHelpers.loadFixture(warehouseFixture);
    const challenge = ethers.id('custody-proof'),
      until = (await networkHelpers.time.latest()) + 600;
    const proof = (action: number, hash = ethers.ZeroHash) =>
      signed(f.delivery, f.distributor).act(
        action,
        f.distributor.address,
        f.shipmentId,
        ethers.ZeroAddress,
        challenge,
        0,
        hash,
        action === 5 ? ethers.id('vp') : ethers.ZeroHash,
        until,
        action === 5 ? 'encrypted-presentation' : '',
      );
    await proof(4);
    await expect(
      signed(f.delivery, f.distributor).decideWarehouseShipment(f.shipmentId, 1),
    ).to.be.revertedWithCustomError(f.delivery, 'InvalidState');
    await expect(proof(5, ethers.id('wrong-company'))).to.be.revertedWithCustomError(
      f.delivery,
      'InvalidState',
    );
    await proof(5, await f.stakeholders.credentialHashOf(f.supplier.address));
    await signed(f.delivery, f.distributor).decideWarehouseShipment(f.shipmentId, 1);
    expect((await f.delivery.getPosition(f.positionId)).available).to.equal(0n);
    await networkHelpers.time.increaseTo(until);
    await expect(
      signed(f.delivery, f.distributor).receiveRoadShipmentWithVehicle(
        ethers.id('stale-proof'),
        f.shipmentId,
        100,
        await networkHelpers.time.latest(),
        '',
      ),
    ).to.be.revertedWithCustomError(f.delivery, 'InvalidState');
  });
  it('reserves atomically at order placement, prevents overselling and releases rejection and expiry', async function () {
    const f = await networkHelpers.loadFixture(warehouseFixture);
    await signed(f.delivery, f.distributor).decideWarehouseShipment(f.shipmentId, 1);
    await signed(f.delivery, f.distributor).receiveRoadShipmentWithVehicle(
      ethers.id('warehouse-receipt'),
      f.shipmentId,
      100,
      await networkHelpers.time.latest(),
      '',
    );
    await f.place('first-custody-order', 60);
    expect((await f.delivery.getPosition(f.positionId)).reserved).to.equal(60n);
    expect((await f.delivery.getPosition(f.positionId)).available).to.equal(40n);
    expect((await f.orders.getOrder(ethers.id('first-custody-order'))).buyer).to.equal(
      f.manufacturer.address,
    );
    expect(await f.delivery.pendingBuyer()).to.equal(ethers.ZeroAddress);
    await expect(f.place('oversell', 41)).to.be.revertedWithCustomError(f.delivery, 'InvalidState');
    await signed(f.orders, f.supplier).decideRequest(
      ethers.id('first-custody-order'),
      2,
      ethers.id('reject'),
      'encrypted',
    );
    expect((await f.delivery.getPosition(f.positionId)).available).to.equal(100n);
    const expiry = (await networkHelpers.time.latest()) + 100;
    await f.place('expiring-custody-order', 70, expiry);
    await networkHelpers.time.increaseTo(expiry);
    expect((await f.delivery.getPosition(f.positionId)).reserved).to.equal(0n);
    await f.place('after-expiry', 100);
    expect((await f.delivery.getPosition(f.positionId)).available).to.equal(0n);
  });
  it('requires seller approval, separate Distributor dispatch and Manufacturer receipt without double debiting Supplier', async function () {
    const f = await networkHelpers.loadFixture(warehouseFixture);
    await signed(f.delivery, f.distributor).decideWarehouseShipment(f.shipmentId, 1);
    await signed(f.delivery, f.distributor).receiveRoadShipmentWithVehicle(
      ethers.id('warehouse-receipt'),
      f.shipmentId,
      100,
      await networkHelpers.time.latest(),
      '',
    );
    await f.place('custody-fulfilment', 60);
    const orderId = ethers.id('custody-fulfilment');
    const dispatch = {
      ...f.road,
      shipmentId: ethers.id('warehouse-to-factory'),
      referenceId: orderId,
      quantity: 60,
      fromLocation: f.transit,
      toLocation: f.destination,
      occurredAt: await networkHelpers.time.latest(),
    };
    await expect(
      signed(f.delivery, f.distributor).dispatchCustodyOrder(dispatch),
    ).to.be.revertedWithCustomError(f.delivery, 'InvalidState');
    await signed(f.orders, f.supplier).decideRequest(orderId, 1, ethers.id('approve'), 'encrypted');
    dispatch.occurredAt = await networkHelpers.time.latest();
    await expect(
      signed(f.delivery, f.supplier).dispatchCustodyOrder(dispatch),
    ).to.be.revertedWithCustomError(f.delivery, 'Unauthorized');
    await signed(f.delivery, f.distributor).dispatchCustodyOrder(dispatch);
    expect((await f.delivery.getPosition(f.positionId)).position.quantity).to.equal(40n);
    expect((await f.delivery.getPosition(f.positionId)).reserved).to.equal(0n);
    expect(await f.ingredients.manufacturerUsable(f.batchId, f.manufacturer.address)).to.equal(0n);
    await signed(f.delivery, f.manufacturer).receiveRoadShipmentWithVehicle(
      ethers.id('partial'),
      dispatch.shipmentId,
      20,
      await networkHelpers.time.latest(),
      '',
    );
    expect(await f.ingredients.manufacturerUsable(f.batchId, f.manufacturer.address)).to.equal(20n);
    await signed(f.delivery, f.manufacturer).receiveRoadShipmentWithVehicle(
      ethers.id('remaining'),
      dispatch.shipmentId,
      40,
      await networkHelpers.time.latest(),
      '',
    );
    expect(await f.ingredients.manufacturerUsable(f.batchId, f.manufacturer.address)).to.equal(60n);
    expect((await f.orders.getOrder(orderId)).status).to.equal(3n);
    expect((await f.ingredients.getBatch(f.batchId)).availableQuantity).to.equal(199900n);
    expect((await f.delivery.getRoadShipment(dispatch.shipmentId)).status).to.equal(3n);
  });
  it('tracks product road stock by location and restores it after cancellation and rejection', async function () {
    const f = await networkHelpers.loadFixture(fixture);
    const { productId } = await produced(f);
    const send = async (name: string, quantity: number) => {
      const id = ethers.id(name);
      await signed(f.custody, f.manufacturer).createRoadTransfer(
        id,
        productId,
        f.distributor.address,
        quantity,
        f.expiry - 1,
        ethers.id('details'),
        'encrypted',
        f.destination,
        f.transit,
        await networkHelpers.time.latest(),
        'VAB 1234',
      );
      return id;
    };
    const first = await send('cancel-road', 20);
    expect(
      await f.custody.locationStock(productId, f.manufacturer.address, f.destination),
    ).to.equal(40n);
    await signed(f.custody, f.manufacturer).cancel(first, ethers.id('cancel'));
    expect(
      await f.custody.locationStock(productId, f.manufacturer.address, f.destination),
    ).to.equal(60n);
    const second = await send('reject-road', 20);
    await signed(f.custody, f.distributor).reject(
      second,
      ethers.id('reject'),
      'encrypted-rejection',
    );
    expect(
      await f.custody.locationStock(productId, f.manufacturer.address, f.destination),
    ).to.equal(60n);
    const third = await send('receive-road', 20);
    await signed(f.custody, f.distributor).confirmReceiptWithMissing(
      third,
      20,
      0,
      0,
      0,
      await networkHelpers.time.latest(),
      ethers.id('receipt'),
      'encrypted',
    );
    expect(await f.custody.locationStock(productId, f.distributor.address, f.transit)).to.equal(
      20n,
    );
    await signed(f.custody, f.distributor).createRoadTransfer(
      ethers.id('onward'),
      productId,
      f.retailer.address,
      10,
      f.expiry - 1,
      ethers.id('details'),
      'encrypted',
      f.transit,
      f.shop,
      await networkHelpers.time.latest(),
      'ABC 456',
    );
    expect(await f.custody.locationStock(productId, f.distributor.address, f.transit)).to.equal(
      10n,
    );
  });
  it('updates encrypted location references atomically without changing owner or registration history', async function () {
    const f = await networkHelpers.loadFixture(warehouseFixture);
    const original = await f.orders.locationDetailsHash(f.source);
    const changed = ethers.id('updated-private-location');
    const previous = await f.orders.queryFilter(f.orders.filters.LocationRegistered(f.source));
    await expect(
      signed(f.orders, f.stranger).updateLocation(
        f.source,
        original,
        changed,
        'encrypted-location',
      ),
    ).to.be.revertedWithCustomError(f.orders, 'Unauthorized');
    await expect(
      signed(f.orders, f.supplier).updateLocation(
        f.source,
        ethers.ZeroHash,
        changed,
        'encrypted-location',
      ),
    ).to.be.revertedWithCustomError(f.orders, 'InvalidInput');
    const updateTx = await signed(f.orders, f.supplier).updateLocation(
      f.source,
      original,
      changed,
      'encrypted-location',
    );
    await expect(updateTx).to.emit(f.orders, 'LocationUpdated').withArgs(f.source, changed);
    const updateReceipt = await updateTx.wait();
    console.info(`updateLocation gas: ${updateReceipt?.gasUsed.toString()}`);
    expect(await f.orders.locationOwner(f.source)).to.equal(f.supplier.address);
    expect(await f.orders.locationDetailsHash(f.source)).to.equal(changed);
    expect(await f.orders.locationDetailsCid(f.source)).to.equal('encrypted-location');
    await expect(
      signed(f.orders, f.supplier).updateLocation(
        f.source,
        original,
        ethers.id('competing'),
        'stale',
      ),
    ).to.be.revertedWithCustomError(f.orders, 'InvalidInput');
    const history = await f.orders.queryFilter(f.orders.filters.LocationRegistered(f.source));
    expect(history.length).to.equal(previous.length);
    expect(history[0].args.detailsHash).to.equal(original);
  });
  it('anchors private branding with compare-and-set so a competing edit cannot overwrite confirmation', async function () {
    const [admin, other] = await ethers.getSigners();
    const registry = await ethers.deployContract('StakeholderRegistry', [admin.address]);
    const current = ethers.id('first-profile'),
      next = ethers.id('next-profile');
    await registry.updateCompanyBranding(ethers.ZeroHash, current, 'encrypted-profile-cid');
    expect((await registry.getCompanyBranding(admin.address)).contentHash).to.equal(current);
    await expect(
      registry.updateCompanyBranding(ethers.ZeroHash, next, 'stale-cid'),
    ).to.be.revertedWithCustomError(registry, 'InvalidInput');
    await expect(
      signed(registry, other).updateCompanyBranding(ethers.ZeroHash, next, 'foreign-cid'),
    ).to.revert(ethers);
    await registry.updateCompanyBranding(current, next, 'encrypted-next-cid');
    expect((await registry.getCompanyBranding(admin.address)).encryptedCid).to.equal(
      'encrypted-next-cid',
    );
    expect((await registry.getCompanyBranding(other.address)).contentHash).to.equal(
      ethers.ZeroHash,
    );
  });
  it('accepts the deployed atomic-approval policy and rejects old or unavailable configuration before writes', async function () {
    const f = await networkHelpers.loadFixture(warehouseFixture);
    const { verifyApprovalPolicy, verifyMetadataPolicies } =
      await import('../scripts/configure-sepolia.js');
    await verifyMetadataPolicies(
      ethers.provider,
      await f.orders.getAddress(),
      await f.stakeholders.getAddress(),
    );
    await rejects(
      verifyMetadataPolicies(
        {
          provider: null,
          call: async () => ethers.AbiCoder.defaultAbiCoder().encode(['uint8'], [0]),
        },
        await f.orders.getAddress(),
        await f.stakeholders.getAddress(),
      ),
      /does not support confirmed location/,
    );
    await verifyApprovalPolicy(ethers.provider, await f.orders.getAddress());
    const abi = new ethers.Interface(['function supplierManagementPolicy() view returns(uint8)']);
    await rejects(
      verifyApprovalPolicy(
        {
          provider: null,
          call: async () => abi.encodeFunctionResult('supplierManagementPolicy', [1]),
        },
        await f.orders.getAddress(),
      ),
      /requires atomic seller approval policy 2/,
    );
    await rejects(
      verifyApprovalPolicy(
        {
          provider: null,
          call: async () => {
            throw new Error('RPC unavailable');
          },
        },
        await f.orders.getAddress(),
      ),
      /RPC unavailable/,
    );
  });
  it('keeps Orders and its delivery module deployable under the actual Ethereum size limit', async function () {
    const f = await networkHelpers.loadFixture(warehouseFixture);
    expect(f.delivery.interface.hasFunction('receiveRoadShipment')).to.equal(false);
    expect(f.delivery.interface.hasFunction('receiveRoadShipmentWithVehicle')).to.equal(true);
    for (const retired of [
      'propose',
      'allocate',
      'dispatch',
      'receiveIngredient',
      'getShipment',
      'getOrderShipments',
    ]) {
      expect(f.orders.interface.hasFunction(retired)).to.equal(false);
    }
    const sizes: Record<string, number> = {};
    for (const [label, contract] of [
      ['SupplyChainOrders', f.orders],
      ['IngredientDelivery', f.delivery],
      ['CustodyTransfer', f.custody],
      [
        'ProductDelivery',
        await ethers.getContractAt('ProductDelivery', await f.custody.productDelivery()),
      ],
    ] as const) {
      const runtimeBytes =
        ((await ethers.provider.getCode(await contract.getAddress())).length - 2) / 2;
      sizes[label] = runtimeBytes;
      expect(runtimeBytes).to.be.at.most(24576);
    }
    console.info('Deployed runtime bytes:', JSON.stringify(sizes));
    expect(await f.delivery.orders()).to.equal(await f.orders.getAddress());
    expect((await f.ingredients.getBatch(f.batchId)).availableQuantity).to.equal(199900n);
  });
  it('allows Supplier listing edits and reversible archive without altering signed claims or history', async function () {
    const f = await networkHelpers.loadFixture(fixture);
    const before = await f.ingredients.getBatch(f.batchId);
    await expect(
      signed(f.ingredients, f.manufacturer).updateListing(
        f.batchId,
        ethers.ZeroHash,
        ethers.id('edit'),
        'encrypted',
      ),
    ).to.be.revertedWithCustomError(f.ingredients, 'Unauthorized');
    await signed(f.ingredients, f.supplier).updateListing(
      f.batchId,
      ethers.ZeroHash,
      ethers.id('edit'),
      'encrypted-listing',
    );
    await expect(
      signed(f.ingredients, f.supplier).updateListing(
        f.batchId,
        ethers.ZeroHash,
        ethers.id('stale'),
        'encrypted',
      ),
    ).to.be.revertedWithCustomError(f.ingredients, 'InvalidInput');
    expect((await f.ingredients.getListing(f.batchId)).metadataHash).to.equal(ethers.id('edit'));
    const after = await f.ingredients.getBatch(f.batchId);
    expect(after.credentialId).to.equal(before.credentialId);
    expect(after.metadataHash).to.equal(before.metadataHash);
    expect(after.totalQuantity).to.equal(before.totalQuantity);
    await signed(f.ingredients, f.supplier).setArchived(f.batchId, true);
    expect(await f.ingredients.isValidTraceabilitySource(f.batchId)).to.equal(true);
    await expect(
      signed(f.orders, f.manufacturer).requestInterest(
        ethers.id('archived-interest'),
        1,
        f.batchId,
        10,
        f.expiry - 1,
        ethers.id('details'),
        'encrypted',
      ),
    ).to.be.revertedWithCustomError(f.orders, 'InvalidState');
    await signed(f.ingredients, f.supplier).setArchived(f.batchId, false);
    await signed(f.orders, f.manufacturer).requestInterest(
      ethers.id('restored-interest'),
      1,
      f.batchId,
      10,
      f.expiry - 1,
      ethers.id('details'),
      'encrypted',
    );
  });
  it('records Supplier approve/reject decisions once without reserving or transferring stock', async function () {
    const f = await networkHelpers.loadFixture(fixture);
    const request = ethers.id('decision-approved'),
      rejected = ethers.id('decision-rejected');
    for (const key of [request, rejected])
      await signed(f.orders, f.manufacturer).requestInterest(
        key,
        1,
        f.batchId,
        12,
        f.expiry - 1,
        ethers.id('details'),
        'encrypted',
      );
    const stock = (await f.ingredients.getBatch(f.batchId)).availableQuantity;
    await expect(
      signed(f.orders, f.stranger).decideRequest(request, 1, ethers.id('reason'), 'encrypted'),
    ).to.be.revertedWithCustomError(f.orders, 'Unauthorized');
    await signed(f.orders, f.supplier).decideRequest(
      request,
      1,
      ethers.id('reason'),
      'encrypted-reason',
    );
    expect((await f.orders.requestDecision(request)).status).to.equal(1n);
    await expect(
      signed(f.orders, f.supplier).decideRequest(request, 2, ethers.id('reason'), 'encrypted'),
    ).to.be.revertedWithCustomError(f.orders, 'InvalidState');
    await signed(f.orders, f.supplier).decideRequest(
      rejected,
      2,
      ethers.id('rejection'),
      'encrypted',
    );
    expect((await f.orders.getOrder(rejected)).status).to.equal(3n);
    expect((await f.orders.requestDecision(rejected)).status).to.equal(2n);
    expect((await f.ingredients.getBatch(f.batchId)).availableQuantity).to.equal(stock);
    expect((await f.orders.getOrder(request)).allocated).to.equal(0n);
  });
  it('records request-only interest without locations or stock changes and permits company identity evidence', async function () {
    const f = await networkHelpers.loadFixture(fixture);
    const request = ethers.id('interest-only');
    const before = (await f.ingredients.getBatch(f.batchId)).availableQuantity;
    await signed(f.orders, f.manufacturer).requestInterest(
      request,
      1,
      f.batchId,
      12,
      f.expiry - 1,
      ethers.id('request-details'),
      'encrypted',
    );
    expect(await f.orders.requestOnly(request)).to.equal(true);
    const record = await f.orders.getOrder(request);
    expect(record.receivingLocation).to.equal(ethers.ZeroHash);
    expect(record.allocated).to.equal(0n);
    expect(record.dispatched).to.equal(0n);
    expect((await f.ingredients.getBatch(f.batchId)).availableQuantity).to.equal(before);
    expect(f.orders.interface.hasFunction('propose')).to.equal(false);
    expect(f.orders.interface.hasFunction('allocate')).to.equal(false);
    expect(f.orders.interface.hasFunction('dispatch')).to.equal(false);
    await signed(f.orders, f.supplier).requestIdentity(
      request,
      ethers.id('challenge'),
      ethers.id('purpose'),
      ethers.id('claims'),
      f.expiry - 2,
      false,
    );
    const hash = await f.stakeholders.credentialHashOf(f.manufacturer.address);
    await signed(f.orders, f.supplier).attestIdentity(
      request,
      ethers.id('challenge'),
      hash,
      ethers.id('verified-proof'),
      f.expiry - 3,
      'encrypted-presentation',
    );
    expect((await f.orders.getOrder(request)).identityCredentialHash).to.equal(hash);
    expect((await f.ingredients.getBatch(f.batchId)).availableQuantity).to.equal(before);
  });
  it('requests a registered ingredient without a seller catalogue transaction', async function () {
    const f = await networkHelpers.loadFixture(fixture);
    const fresh = ethers.id('automatically-discovered-batch');
    await signed(f.ingredients, f.supplier).registerBatch(
      fresh,
      ethers.id('metadata'),
      'encrypted',
      f.credentialId,
      500,
      ethers.encodeBytes32String('g'),
      f.time,
      f.expiry,
    );
    expect(await f.orders.batchItem(fresh)).to.equal(ethers.ZeroHash);
    const request = ethers.id('direct-batch-request');
    await expect(
      signed(f.orders, f.manufacturer).requestBatch(
        request,
        1,
        fresh,
        100,
        f.destination,
        f.expiry - 1,
        false,
        ethers.id('request-details'),
        'encrypted',
      ),
    ).to.be.revertedWithCustomError(f.orders, 'InvalidState');
    await signed(f.orders, f.manufacturer).requestInterest(
      request,
      1,
      fresh,
      100,
      f.expiry - 1,
      ethers.id('request-details'),
      'encrypted',
    );
    const itemId = await f.orders.batchItem(fresh);
    expect(itemId).to.equal(
      ethers.solidityPackedKeccak256(['string', 'uint8', 'bytes32'], ['registered:', 1, fresh]),
    );
    expect((await f.orders.getOrder(request)).seller).to.equal(f.supplier.address);
    expect((await f.orders.getItem(itemId)).unit).to.equal(ethers.encodeBytes32String('g'));
    await expect(
      signed(f.orders, f.retailer).requestBatch(
        ethers.id('wrong-role-request'),
        1,
        fresh,
        100,
        f.shop,
        f.expiry - 1,
        false,
        ethers.id('details'),
        'encrypted',
      ),
    ).to.be.revert(ethers);
    const delivery = await ethers.getContractAt(
      'IngredientDelivery',
      await f.orders.ingredientDelivery(),
    );
    const warehouseLoc = ethers.id('fresh-warehouse-loc');
    const intakeId = ethers.id('fresh-intake-ship');
    const custodyOrder = ethers.id('fresh-custody-order');
    const locRef = f.privateReference(warehouseLoc, f.distributor.address);
    await signed(f.orders, f.distributor).registerLocation(warehouseLoc, locRef.hash, locRef.cid);
    await signed(delivery, f.distributor).registerWarehouse(warehouseLoc, 'Fresh WH');
    await signed(delivery, f.supplier).dispatchToWarehouse({
      referenceId: fresh,
      shipmentId: intakeId,
      quantity: 100,
      fromLocation: f.source,
      toLocation: warehouseLoc,
      vehicle: 'VAB 1001',
      occurredAt: await networkHelpers.time.latest(),
      expectedAt: f.expiry - 1,
    });
    await signed(delivery, f.distributor).decideWarehouseShipment(intakeId, 1);
    await signed(delivery, f.distributor).receiveRoadShipmentWithVehicle(
      ethers.id('fresh-intake-rcpt'),
      intakeId,
      100,
      await networkHelpers.time.latest(),
      '',
    );
    const posId = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ['bytes32', 'address', 'bytes32'],
        [fresh, f.distributor.address, warehouseLoc],
      ),
    );
    await signed(delivery, f.manufacturer).placeCustodyOrder(
      custodyOrder,
      posId,
      100,
      f.destination,
      f.expiry - 1,
      ethers.id('details'),
      'encrypted',
    );
    expect((await delivery.getPosition(posId)).available).to.equal(0n);
    expect((await f.ingredients.getBatch(fresh)).availableQuantity).to.equal(400n);
  });
  async function fixture() {
    return buildFixture(86400);
  }
  async function productDeliveryFixture() {
    const f = await fixture();
    const { productId } = await produced(f);
    const delivery = await ethers.getContractAt(
      'ProductDelivery',
      await f.custody.productDelivery(),
    );
    const orderId = ethers.id('retailer-product-delivery');
    await signed(f.orders, f.retailer).requestInterest(
      orderId,
      2,
      productId,
      10,
      f.expiry - 1,
      ethers.id('request'),
      'encrypted',
    );
    const transport = async (name: string) => ({
      transferId: ethers.id(name),
      occurredAt: await networkHelpers.time.latest(),
      expectedAt: f.expiry - 1,
      vehicle: 'VAB 1234',
      detailsHash: ethers.id('road'),
      cid: '',
    });
    return { ...f, productId, delivery, orderId, transport };
  }
  it('binds a Retailer evidence request to the original Product order batch', async function () {
    const f = await networkHelpers.loadFixture(productDeliveryFixture);
    const evidenceId = ethers.id('retailer-product-process-evidence');
    await signed(f.evidence, f.retailer).requestEvidence(
      evidenceId,
      f.supplier.address,
      f.batchId,
      ethers.id('product-claims'),
      ethers.id('product-challenge'),
      'encrypted',
      f.expiry - 1,
    );
    await signed(f.orders, f.retailer).bindEvidenceRequest(f.orderId, evidenceId);
    expect(await f.orders.evidenceOrder(evidenceId)).to.equal(f.orderId);
    await signed(f.evidence, f.supplier).respond(
      evidenceId,
      ethers.id('product-process-vp'),
      'encrypted',
      f.expiry - 1,
    );
    await signed(f.evidence, f.retailer).accept(evidenceId, f.credentialId);
    await signed(f.orders, f.retailer).linkEvidence(f.orderId, evidenceId);
    expect(await f.orders.getOrderEvidence(f.orderId)).to.deep.equal([evidenceId]);
  });
  it('atomically approves Product custody delivery and rolls back failed reservation', async function () {
    const f = await networkHelpers.loadFixture(productDeliveryFixture);
    const orderId = ethers.id('atomic-product-approval');
    await signed(f.orders, f.retailer).requestInterest(
      orderId,
      2,
      f.productId,
      10,
      f.expiry - 1,
      ethers.id('request'),
      'encrypted',
    );
    const args = [
      orderId,
      ethers.id('approved'),
      'encrypted',
      f.distributor.address,
      f.transit,
      f.shop,
    ] as const;
    await expect(
      signed(f.orders, f.manufacturer).decideRequest(
        orderId,
        1,
        ethers.id('approved'),
        'encrypted',
      ),
    ).to.revert(ethers);
    await expect(
      f.manufacturer.sendTransaction({
        to: f.orders.target,
        data: new ethers.Interface([
          'function approveIngredientDelivery(bytes32,bytes32,string)',
        ]).encodeFunctionData('approveIngredientDelivery', [
          orderId,
          ethers.id('approved'),
          'encrypted',
        ]),
      }),
    ).to.revert(ethers);
    await expect(signed(f.orders, f.retailer).approveProductDelivery(...args)).to.revert(ethers);
    await expect(signed(f.orders, f.manufacturer).approveProductDelivery(...args)).to.revert(
      ethers,
    );
    expect((await f.orders.requestDecision(orderId)).status).to.equal(0n);
    expect((await f.delivery.get(orderId)).stage).to.equal(0n);
    const intake = ethers.id('atomic-product-intake');
    await signed(f.custody, f.manufacturer).createRoadTransfer(
      intake,
      f.productId,
      f.distributor.address,
      20,
      f.expiry - 1,
      ethers.id('intake'),
      '',
      f.destination,
      f.transit,
      await networkHelpers.time.latest(),
      'VAB 1234',
    );
    await signed(f.custody, f.distributor).confirmReceiptWithMissing(
      intake,
      20,
      0,
      0,
      0,
      await networkHelpers.time.latest(),
      ethers.id('receipt'),
      '',
    );
    await expect(
      signed(f.delivery, f.manufacturer).selectApproved(
        orderId,
        f.distributor.address,
        f.transit,
        f.shop,
      ),
    ).to.be.revertedWithCustomError(f.delivery, 'Unauthorized');
    await expect(
      signed(f.orders, f.manufacturer).approveProductDelivery(
        orderId,
        ethers.id('approved'),
        'encrypted',
        f.distributor.address,
        f.transit,
        f.destination,
      ),
    ).to.revert(ethers);
    expect((await f.orders.requestDecision(orderId)).status).to.equal(0n);
    expect((await f.custody.getInventory(f.productId, f.distributor.address)).reserved).to.equal(
      0n,
    );
    const snapshot = await networkHelpers.takeSnapshot();
    const approval = await (
      await signed(f.orders, f.manufacturer).approveProductDelivery(...args)
    ).wait();
    if (!approval) throw new Error('Product approval was not mined');
    expect((await f.orders.requestDecision(orderId)).status).to.equal(1n);
    expect((await f.delivery.get(orderId)).stage).to.equal(3n);
    expect((await f.custody.getInventory(f.productId, f.distributor.address)).reserved).to.equal(
      10n,
    );
    await expect(signed(f.orders, f.manufacturer).approveProductDelivery(...args)).to.revert(
      ethers,
    );
    const transport = await f.transport('atomic-product-dispatch');
    await signed(f.delivery, f.distributor).dispatch(orderId, transport);
    expect((await f.delivery.get(orderId)).stage).to.equal(4n);
    expect((await f.custody.getInventory(f.productId, f.retailer.address)).available).to.equal(0n);
    await snapshot.restore();
    expect(approval.gasUsed).to.be.lessThan(746967n); // Measured pre-refactor two-transaction baseline.
    console.info(`Product approval gas: atomic=${approval.gasUsed}, historical separate=746967`);
  });
  it('rejects Direct Delivery (mode == 1) on ProductDelivery.select while preserving historical readback', async function () {
    const f = await networkHelpers.loadFixture(productDeliveryFixture);
    await expect(
      f.manufacturer.sendTransaction({
        to: f.delivery.target,
        data: new ethers.Interface([
          'function select(bytes32,uint8,address,bytes32,bytes32)',
        ]).encodeFunctionData('select', [
          f.orderId,
          1,
          f.distributor.address,
          f.destination,
          f.shop,
        ]),
      }),
    ).to.revert(ethers);
  });
  it('prepares actual Product dispatch only after its original batch credential is registered and verified', async function () {
    const f = await networkHelpers.loadFixture(productDeliveryFixture);
    const load = (path: string) => import(new URL(`../../../${path}`, import.meta.url).href);
    const { EthersOrdersGateway } = await load('apps/api/src/modules/orders/orders.gateway.ts');
    const { OrdersService } = await load('apps/api/src/modules/orders/orders.service.ts');
    const { ProductCredentialService } = await load(
      'apps/api/src/modules/product-credentials/product-credential.service.ts',
    );
    const { BatchRuntime } = await load('apps/api/src/modules/order-credentials/batch-runtime.ts');
    const { JsonProductionFlowRepository } = await load(
      'apps/api/src/modules/production-flow/production-flow.repository.ts',
    );
    const { createTraceChainAgent } = await load('packages/ssi/dist/index.js');
    const gateway = new EthersOrdersGateway(
      31337,
      await f.orders.getAddress(),
      'http://127.0.0.1:1',
      {
        ingredients: await f.ingredients.getAddress(),
        products: await f.products.getAddress(),
        custody: await f.custody.getAddress(),
        evidence: await f.evidence.getAddress(),
        stakeholders: await f.stakeholders.getAddress(),
        credentials: await f.credentials.getAddress(),
      },
    );
    Object.defineProperty(gateway, 'provider', { value: ethers.provider });
    // Real mined logs, isolated from any developer's persisted display index and start block.
    gateway.events = async (name: string, event: string, indexed: unknown[] = []) => {
      const contracts: Record<string, any> = { orders: f.orders, productDelivery: f.delivery };
      const logs = await contracts[name].queryFilter(contracts[name].filters[event](...indexed));
      return logs.map((log: any) => ({
        ...log.args.toObject(),
        transactionHash: log.transactionHash,
      }));
    };
    expect(await gateway.credentialRegistryLinked()).to.equal(true);
    const directory = await mkdtemp(join(tmpdir(), 'tc-product-batch-chain-'));
    const wallNow = Date.now;
    let clock = await networkHelpers.time.latest();
    Date.now = () => clock * 1000;
    try {
      const agent = await createTraceChainAgent({
        chainId: 11155111,
        networkName: 'sepolia',
        rpcUrl: 'https://example.invalid',
        kmsSecretKey: '6'.repeat(64),
        publicStorePath: join(directory, 'metadata.json'),
        privateKeyStorePath: join(directory, 'keys.json'),
      });
      const auth = {
        getSession: async (sessionId: string) => {
          const [actor, role] =
            sessionId === 'manufacturer'
              ? [f.manufacturer, CompanyRole.MANUFACTURER]
              : sessionId === 'retailer'
                ? [f.retailer, CompanyRole.RETAILER]
                : [f.distributor, CompanyRole.DISTRIBUTOR];
          return { authenticated: true, authorizationReady: true, address: actor.address, role };
        },
      };
      const pins = new Map<string, string>();
      const store = {
        encryptAndStore: async (value: string) => {
          const cid = 'test:' + sha256(value);
          pins.set(cid, value);
          return { cid, payload: value };
        },
        retrieveAndDecrypt: async (cid: string) => {
          const value = pins.get(cid);
          if (!value) throw new Error('Missing pin');
          return value;
        },
        decrypt: async (value: string) => value,
      };
      const repository = new JsonProductionFlowRepository(join(directory, 'unused-business.json'));
      const runtime = new BatchRuntime({
        gateway: () => gateway,
        agentProvider: async () => agent,
        authService: auth,
        contentStore: store,
        repository,
        ecosystemId: () => 'test-ecosystem',
        clock: () => clock,
      });
      const batchReference = 'verified-product-batch',
        productId = ethers.id(batchReference);
      const batchCredential = await runtime.prepareProductDraft(f.manufacturer.address, {
        batchId: productId,
        batchReference,
        productName: 'Verified product',
        quantity: '20',
        unit: 'each',
        producedAt: clock,
        expiresAt: f.expiry - 2,
        ingredientLinks: [{ batchId: f.batchId, quantity: '1' }],
      });
      const metadata = JSON.stringify({
        batchReference,
        productName: 'Verified product',
        batchCredential,
      });
      const metadataPin = await store.encryptAndStore(metadata);
      await signed(f.products, f.manufacturer).createProductAt(
        productId,
        sha256(metadata),
        metadataPin.cid,
        20,
        ethers.encodeBytes32String('each'),
        clock,
        f.expiry - 2,
        [f.batchId],
        [1],
        f.destination,
      );
      const prodCredId = ethers.id(`prod-cred-${productId}`);
      await signed(f.credentials, f.manufacturer).registerCredential(
        prodCredId,
        ethers.id(`prod-cred-hash-${productId}`),
        'ipfs://prod-cred',
        f.manufacturer.address,
        4,
        f.expiry - 2,
      );
      await signed(f.products, f.manufacturer).registerProductCredential(productId, prodCredId);
      const intake = ethers.id('verified-product-intake');
      await signed(f.custody, f.manufacturer).createRoadTransfer(
        intake,
        productId,
        f.distributor.address,
        20,
        f.expiry - 2,
        ethers.id('intake'),
        '',
        f.destination,
        f.transit,
        await networkHelpers.time.latest(),
        'VAB 1234',
      );
      await signed(f.custody, f.distributor).confirmReceiptWithMissing(
        intake,
        20,
        0,
        0,
        0,
        await networkHelpers.time.latest(),
        ethers.id('receipt'),
        '',
      );
      const orderId = ethers.id('verified-product-order');
      await signed(f.orders, f.retailer).requestInterest(
        orderId,
        2,
        productId,
        10,
        f.expiry - 2,
        ethers.id('request'),
        'encrypted',
      );
      await signed(f.orders, f.manufacturer).approveProductDelivery(
        orderId,
        ethers.id('approve'),
        'encrypted',
        f.distributor.address,
        f.transit,
        f.shop,
      );
      clock = await networkHelpers.time.latest();
      const productCredentials = new ProductCredentialService(runtime);
      const orders = new OrdersService(
        auth,
        gateway,
        store,
        repository,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        productCredentials,
      );
      const dispatchInput = {
        action: 'product-order-dispatch',
        operationId: '00000000-0000-4000-8000-000000000009',
        orderId,
        occurredAt: clock,
        expectedAt: f.expiry - 2,
        vehicle: 'VAB 1234',
      };
      await rejects(
        orders.prepareLogistics('distributor', dispatchInput),
        /The Manufacturer must register a valid Product Credential/,
      );
      const prepared = await runtime.registerProduct('manufacturer', productId);
      expect(prepared.state).to.equal('REGISTRATION_REQUIRED');
      await rejects(
        orders.prepareLogistics('distributor', dispatchInput),
        /The Manufacturer must register a valid Product Credential/,
      );
      await f.manufacturer.sendTransaction({
        to: prepared.transaction.to,
        data: prepared.transaction.data,
      });
      clock = await networkHelpers.time.latest();
      const verified = await productCredentials.detail('retailer', orderId);
      expect(verified.verification.verified).to.equal(true);
      expect(verified.holderWallet).to.equal(f.manufacturer.address);
      expect(verified.credential.claims.totalRegisteredQuantity).to.equal('20');
      expect(verified.orderedQuantity).to.equal('10');
      await productCredentials.attachmentReady('manufacturer', orderId);
      const second = new ProductCredentialService(
        new BatchRuntime({
          gateway: () => gateway,
          agentProvider: async () => agent,
          authService: auth,
          contentStore: store,
          repository: new JsonProductionFlowRepository(join(directory, 'fresh-backend.json')),
          ecosystemId: () => 'test-ecosystem',
          clock: () => clock,
        }),
      );
      expect((await second.detail('retailer', orderId)).verification.verified).to.equal(true);
      const allowed = await orders.prepareLogistics('distributor', {
        ...dispatchInput,
        occurredAt: clock,
      });
      await f.distributor.sendTransaction({
        to: allowed.transaction.to,
        data: allowed.transaction.data,
      });
      expect((await f.delivery.get(orderId)).stage).to.equal(4n);
      expect((await second.detail('retailer', orderId)).orderDead).to.equal(false);
    } finally {
      Date.now = wallNow;
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('reserves received product custody at Manufacturer selection and settles Retailer receipt without double deduction', async function () {
    const f = await networkHelpers.loadFixture(productDeliveryFixture);
    const intake = ethers.id('product-custody');
    const gas: bigint[] = [];
    gas.push(
      await gasUsed(
        await signed(f.custody, f.manufacturer).createRoadTransfer(
          intake,
          f.productId,
          f.distributor.address,
          20,
          f.expiry - 1,
          ethers.id('intake'),
          '',
          f.destination,
          f.transit,
          await networkHelpers.time.latest(),
          'VAB 1234',
        ),
      ),
    );
    await expect(
      signed(f.orders, f.manufacturer).approveProductDelivery(
        f.orderId,
        ethers.id('approved'),
        'encrypted',
        f.distributor.address,
        f.transit,
        f.shop,
      ),
    ).to.revert(ethers);
    gas.push(
      await gasUsed(
        await signed(f.custody, f.distributor).confirmReceiptWithMissing(
          intake,
          20,
          0,
          0,
          0,
          await networkHelpers.time.latest(),
          ethers.id('intake-receipt'),
          '',
        ),
      ),
    );
    gas.push(
      await gasUsed(
        await signed(f.orders, f.manufacturer).approveProductDelivery(
          f.orderId,
          ethers.id('approved'),
          'encrypted',
          f.distributor.address,
          f.transit,
          f.shop,
        ),
      ),
    );
    expect((await f.custody.getInventory(f.productId, f.distributor.address)).available).to.equal(
      10n,
    );
    expect(await f.custody.locationStock(f.productId, f.distributor.address, f.transit)).to.equal(
      10n,
    );
    await expect(
      f.manufacturer.sendTransaction({
        to: f.delivery.target,
        data: new ethers.Interface([
          'function select(bytes32,uint8,address,bytes32,bytes32)',
        ]).encodeFunctionData('select', [
          f.orderId,
          1,
          f.distributor.address,
          f.destination,
          f.shop,
        ]),
      }),
    ).to.revert(ethers);
    const t = await f.transport('warehouse-product-shipment');
    gas.push(await gasUsed(await signed(f.delivery, f.distributor).dispatch(f.orderId, t)));
    gas.push(
      await gasUsed(
        await signed(f.custody, f.retailer).confirmReceiptWithMissing(
          t.transferId,
          10,
          0,
          0,
          0,
          await networkHelpers.time.latest(),
          ethers.id('retail-receipt'),
          '',
        ),
      ),
    );
    expect((await f.custody.getInventory(f.productId, f.manufacturer.address)).available).to.equal(
      40n,
    );
    expect((await f.custody.getInventory(f.productId, f.distributor.address)).available).to.equal(
      10n,
    );
    expect((await f.custody.getInventory(f.productId, f.retailer.address)).available).to.equal(10n);
    console.info(
      `Product custody-order legs: 5 transactions, ${gas.reduce((sum, used) => sum + used, 0n)} gas`,
    );
  });
  it('blocks product route substitution and expired requested Manufacturer proof', async function () {
    const f = await networkHelpers.loadFixture(productDeliveryFixture);
    const intake = ethers.id('product-custody-proof');
    await signed(f.custody, f.manufacturer).createRoadTransfer(
      intake,
      f.productId,
      f.distributor.address,
      20,
      f.expiry - 1,
      ethers.id('intake'),
      '',
      f.destination,
      f.transit,
      await networkHelpers.time.latest(),
      'VAB 1234',
    );
    await signed(f.custody, f.distributor).confirmReceiptWithMissing(
      intake,
      20,
      0,
      0,
      0,
      await networkHelpers.time.latest(),
      ethers.id('intake-receipt'),
      '',
    );
    await expect(
      signed(f.orders, f.stranger).approveProductDelivery(
        f.orderId,
        ethers.id('approved'),
        'encrypted',
        f.distributor.address,
        f.transit,
        f.shop,
      ),
    ).to.revert(ethers);
    await expect(
      signed(f.orders, f.manufacturer).approveProductDelivery(
        f.orderId,
        ethers.id('approved'),
        'encrypted',
        f.distributor.address,
        f.destination,
        f.shop,
      ),
    ).to.revert(ethers);
    await signed(f.orders, f.manufacturer).approveProductDelivery(
      f.orderId,
      ethers.id('approved'),
      'encrypted',
      f.distributor.address,
      f.transit,
      f.shop,
    );
    const challenge = ethers.id('manufacturer-proof');
    const until = (await networkHelpers.time.latest()) + 60;
    await signed(f.delivery, f.distributor).act(
      4,
      f.distributor.address,
      f.orderId,
      ethers.ZeroAddress,
      challenge,
      0,
      ethers.ZeroHash,
      ethers.ZeroHash,
      until,
    );
    await expect(
      signed(f.delivery, f.distributor).dispatch(f.orderId, await f.transport('unverified')),
    ).to.revert(ethers);
    const hash = (await f.stakeholders.getStakeholder(f.manufacturer.address)).credentialHash;
    await signed(f.delivery, f.distributor).act(
      5,
      f.distributor.address,
      f.orderId,
      ethers.ZeroAddress,
      challenge,
      0,
      hash,
      ethers.id('proof'),
      until,
    );
    await networkHelpers.time.increaseTo(until);
    await expect(
      signed(f.delivery, f.distributor).dispatch(f.orderId, await f.transport('expired-proof')),
    ).to.revert(ethers);
  });
  it('releases a cancelled product custody reservation exactly once and rejects expired direct assignment', async function () {
    const f = await networkHelpers.loadFixture(productDeliveryFixture);
    const intake = ethers.id('reserved-products');
    await signed(f.custody, f.manufacturer).createRoadTransfer(
      intake,
      f.productId,
      f.distributor.address,
      20,
      f.expiry - 1,
      ethers.id('intake'),
      '',
      f.destination,
      f.transit,
      await networkHelpers.time.latest(),
      'VAB 1234',
    );
    await signed(f.custody, f.distributor).confirmReceiptWithMissing(
      intake,
      20,
      0,
      0,
      0,
      await networkHelpers.time.latest(),
      ethers.id('receipt'),
      '',
    );
    await signed(f.orders, f.manufacturer).approveProductDelivery(
      f.orderId,
      ethers.id('approved'),
      'encrypted',
      f.distributor.address,
      f.transit,
      f.shop,
    );
    await signed(f.delivery, f.manufacturer).close(f.orderId);
    expect((await f.custody.getInventory(f.productId, f.distributor.address)).available).to.equal(
      20n,
    );
    expect(await f.custody.locationStock(f.productId, f.distributor.address, f.transit)).to.equal(
      20n,
    );
    await expect(signed(f.delivery, f.manufacturer).close(f.orderId)).to.revert(ethers);
    await expect(
      signed(f.delivery, f.distributor).dispatch(f.orderId, await f.transport('cancelled')),
    ).to.revert(ethers);
  });
  it('blocks expired product dispatch and lets a participant release its expired custody reservation once', async function () {
    const f = await networkHelpers.loadFixture(productDeliveryFixture);
    const intake = ethers.id('expiring-product-custody');
    await signed(f.custody, f.manufacturer).createRoadTransfer(
      intake,
      f.productId,
      f.distributor.address,
      20,
      f.expiry - 1,
      ethers.id('intake'),
      '',
      f.destination,
      f.transit,
      await networkHelpers.time.latest(),
      'VAB 1234',
    );
    await signed(f.custody, f.distributor).confirmReceiptWithMissing(
      intake,
      20,
      0,
      0,
      0,
      await networkHelpers.time.latest(),
      ethers.id('receipt'),
      '',
    );
    await signed(f.orders, f.manufacturer).approveProductDelivery(
      f.orderId,
      ethers.id('approved'),
      'encrypted',
      f.distributor.address,
      f.transit,
      f.shop,
    );
    await networkHelpers.time.increaseTo(f.expiry - 1);
    expect((await f.delivery.get(f.orderId)).stage).to.equal(6n);
    await expect(
      signed(f.delivery, f.distributor).dispatch(f.orderId, await f.transport('expired')),
    ).to.revert(ethers);
    await signed(f.delivery, f.retailer).close(f.orderId);
    expect((await f.custody.getInventory(f.productId, f.distributor.address)).available).to.equal(
      20n,
    );
    await expect(signed(f.delivery, f.retailer).close(f.orderId)).to.revert(ethers);
  });
  async function buildFixture(lifetime: number) {
    const [admin, supplier, manufacturer, distributor, retailer, stranger] =
      await ethers.getSigners();
    const stakeholders = await ethers.deployContract('StakeholderRegistry', [admin.address]);
    const credentials = await ethers.deployContract('CredentialRegistry', [stakeholders]);
    await stakeholders.configureCredentialRegistry(credentials);
    const ingredients = await ethers.deployContract('IngredientRegistry', [
      stakeholders,
      credentials,
    ]);
    const evidence = await ethers.deployContract('EvidenceRegistry', [stakeholders, credentials]);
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
    const privateContents = new Map<string, string>();
    const privateReference = (
      recordId: string,
      owner: string,
      value: Record<string, unknown> = {},
    ) => {
      const serialized = JSON.stringify({
        ...value,
        tracechainBinding: {
          chainId: 31337,
          contractAddress: String(orders.target).toLowerCase(),
          owner,
          recordId: recordId.toLowerCase(),
          version: 1,
        },
      });
      const hash = sha256(serialized);
      const cid = `fixture:${hash}`;
      privateContents.set(cid, serialized);
      return { hash, cid };
    };
    const time = await networkHelpers.time.latest();
    const expiry = time + lifetime;
    for (const [actor, role] of [
      [supplier, 2],
      [manufacturer, 3],
      [distributor, 4],
      [retailer, 5],
    ] as const) {
      const hash = ethers.id(`company:${actor.address}`);
      const app = ethers.id(`app:${actor.address}`);
      await signed(stakeholders, actor).submitApplication(
        app,
        ethers.id('profile'),
        'encrypted',
        role,
        ethers.ZeroHash,
      );
      await stakeholders.approveApplication(app, hash, 'encrypted', expiry);
      await credentials.registerCredential(
        ethers.id(`credential:${actor.address}`),
        hash,
        'encrypted',
        actor.address,
        1,
        expiry,
      );
    }
    const source = ethers.id('source-location'),
      destination = ethers.id('production-location'),
      transit = ethers.id('distributor-location'),
      shop = ethers.id('retailer-location');
    for (const [actor, location] of [
      [supplier, source],
      [manufacturer, destination],
      [distributor, transit],
      [retailer, shop],
    ] as const) {
      const reference = privateReference(location, actor.address, {
        label: 'Registered location',
        address: 'Registered address',
      });
      await signed(orders, actor).registerLocation(location, reference.hash, reference.cid);
    }
    const batchId = ethers.id('ingredient-grams'),
      credentialId = ethers.id('ingredient-credential'),
      itemId = ethers.id('ingredient-item');
    await signed(credentials, supplier).registerCredential(
      credentialId,
      ethers.id('signed-vc'),
      'encrypted-vc',
      supplier.address,
      2,
      expiry,
    );
    await signed(ingredients, supplier).registerBatch(
      batchId,
      sha256(JSON.stringify(ingredientMetadata(supplier.address))),
      'encrypted-ingredient-metadata',
      credentialId,
      200000,
      ethers.encodeBytes32String('g'),
      time,
      expiry,
    );
    await signed(orders, supplier).listItem(
      itemId,
      'Ingredient',
      1,
      batchId,
      ethers.id('metadata'),
    );
    const orderId = ethers.id('100-kg-request');
    const orderContent = privateReference(orderId, manufacturer.address);
    await signed(orders, manufacturer).requestInterest(
      orderId,
      1,
      batchId,
      100000,
      expiry - 1,
      orderContent.hash,
      orderContent.cid,
    );
    const evidenceId = ethers.id('exact-batch-evidence');
    await signed(evidence, manufacturer).requestEvidence(
      evidenceId,
      supplier.address,
      batchId,
      ethers.id('claims'),
      ethers.id('fresh-challenge'),
      'encrypted',
      expiry - 1,
    );
    await signed(orders, manufacturer).bindEvidenceRequest(orderId, evidenceId);
    await signed(orders, manufacturer).bindEvidenceRequest(orderId, evidenceId); // exact retry is a no-op
    await signed(evidence, supplier).respond(
      evidenceId,
      ethers.id('verified-vp'),
      'encrypted',
      expiry - 1,
    );
    await signed(evidence, manufacturer).accept(evidenceId, credentialId);
    await signed(orders, manufacturer).linkEvidence(orderId, evidenceId);
    return {
      admin,
      supplier,
      manufacturer,
      distributor,
      retailer,
      stranger,
      stakeholders,
      credentials,
      ingredients,
      evidence,
      products,
      custody,
      orders,
      source,
      destination,
      transit,
      shop,
      batchId,
      credentialId,
      itemId,
      orderId,
      evidenceId,
      time,
      expiry,
      privateContents,
      privateReference,
    };
  }
  async function custodyReceiveIngredient(
    system: Awaited<ReturnType<typeof fixture>>,
    batchId: string,
    quantity: number,
    accepted: number,
    _damaged: number,
    _rejected: number,
    _missing: number,
    tag = 'default',
  ) {
    const delivery = await ethers.getContractAt(
      'IngredientDelivery',
      await system.orders.ingredientDelivery(),
    );
    const warehouseLoc = ethers.id(`wh-loc:${tag}`);
    const intakeId = ethers.id(`intake:${tag}`);
    const custodyOrderId = ethers.id(`custody-order:${tag}`);
    const shipmentId = ethers.id(`custody-shipment:${tag}`);
    const locRef = system.privateReference(warehouseLoc, system.distributor.address, {
      label: 'Registered location',
      address: 'Registered address',
    });
    await signed(system.orders, system.distributor).registerLocation(
      warehouseLoc,
      locRef.hash,
      locRef.cid,
    );
    await signed(delivery, system.distributor).registerWarehouse(warehouseLoc, 'Custody WH');
    await signed(delivery, system.supplier).dispatchToWarehouse({
      referenceId: batchId,
      shipmentId: intakeId,
      quantity,
      fromLocation: system.source,
      toLocation: warehouseLoc,
      vehicle: 'VAB 1234',
      occurredAt: await networkHelpers.time.latest(),
      expectedAt: system.expiry - 1,
    });
    await signed(delivery, system.distributor).decideWarehouseShipment(intakeId, 1);
    await signed(delivery, system.distributor).receiveRoadShipmentWithVehicle(
      ethers.id(`intake-rcpt:${tag}`),
      intakeId,
      quantity,
      await networkHelpers.time.latest(),
      '',
    );
    const posId = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ['bytes32', 'address', 'bytes32'],
        [batchId, system.distributor.address, warehouseLoc],
      ),
    );
    const orderRef = system.privateReference(custodyOrderId, system.manufacturer.address);
    const approveRef = system.privateReference(
      ethers.id(`request-decision:${custodyOrderId.toLowerCase()}`),
      system.supplier.address,
    );
    await signed(delivery, system.manufacturer).placeCustodyOrder(
      custodyOrderId,
      posId,
      quantity,
      system.destination,
      system.expiry - 1,
      orderRef.hash,
      orderRef.cid,
    );
    await signed(system.orders, system.supplier).decideRequest(
      custodyOrderId,
      1,
      approveRef.hash,
      approveRef.cid,
    );
    await signed(delivery, system.distributor).dispatchCustodyOrder({
      referenceId: custodyOrderId,
      shipmentId,
      quantity,
      fromLocation: warehouseLoc,
      toLocation: system.destination,
      vehicle: 'VAB 5678',
      occurredAt: await networkHelpers.time.latest(),
      expectedAt: system.expiry - 1,
    });
    await signed(delivery, system.manufacturer).receiveRoadShipmentWithVehicle(
      ethers.id(`rcpt:${tag}`),
      shipmentId,
      accepted,
      await networkHelpers.time.latest(),
      '',
    );
    return { delivery, shipmentId, custodyOrderId };
  }
  it('requires a non-empty encrypted reference when registering a location', async function () {
    const system = await networkHelpers.loadFixture(fixture);
    const location = ethers.id('additional-supplier-location');
    const detailsHash = ethers.id('additional-supplier-location-details');
    await expect(
      signed(system.orders, system.supplier).registerLocation(location, detailsHash, ''),
    ).to.be.revertedWithCustomError(system.orders, 'InvalidInput');

    await signed(system.orders, system.supplier).registerLocation(
      location,
      detailsHash,
      'ipfs://location-details',
    );
    expect(await system.orders.locationDetailsCid(location)).to.equal('ipfs://location-details');
  });
  it('requires a non-empty encrypted reference when creating a request', async function () {
    const system = await networkHelpers.loadFixture(fixture);
    const requestId = ethers.id('cid-required-request');
    const detailsHash = ethers.id('cid-required-request-details');
    await expect(
      signed(system.orders, system.manufacturer).requestInterest(
        requestId,
        1,
        system.batchId,
        10,
        system.expiry - 1,
        detailsHash,
        '',
      ),
    ).to.be.revertedWithCustomError(system.orders, 'InvalidInput');

    await signed(system.orders, system.manufacturer).requestInterest(
      requestId,
      1,
      system.batchId,
      10,
      system.expiry - 1,
      detailsHash,
      'ipfs://request-details',
    );
    expect((await system.orders.getOrder(requestId)).detailsCid).to.equal('ipfs://request-details');
  });
  it('requires a non-empty encrypted reference when dispatching a shipment', async function () {
    const system = await networkHelpers.loadFixture(fixture);
    const { productId } = await produced(system);
    const shipmentId = ethers.id('cid-required-shipment');
    const shipmentHash = ethers.id('cid-required-shipment-details');
    const dispatchAt = await networkHelpers.time.latest();
    await expect(
      signed(system.custody, system.manufacturer).createRoadTransfer(
        shipmentId,
        productId,
        system.distributor.address,
        10,
        system.expiry - 1,
        ethers.ZeroHash,
        '',
        system.destination,
        system.transit,
        dispatchAt,
        'VAB 1234',
      ),
    ).to.be.revertedWithCustomError(system.custody, 'InvalidInput');

    await expect(
      signed(system.custody, system.manufacturer).createRoadTransfer(
        shipmentId,
        productId,
        system.distributor.address,
        10,
        system.expiry - 1,
        shipmentHash,
        'ipfs://shipment-details',
        system.destination,
        system.transit,
        dispatchAt,
        'VAB 1234',
      ),
    ).to.emit(system.custody, 'TransferCreated');
  });
  for (const unit of ['kg', 'litre', 'unit']) {
    it(`preserves ${unit} quantities through listing, ordering, dispatch and receipt`, async function () {
      const system = await networkHelpers.loadFixture(fixture);
      const batchId = ethers.id(`registered-batch:${unit}`),
        itemId = ethers.id(`registered-item:${unit}`),
        orderId = ethers.id(`registered-order:${unit}`);
      const encodedUnit = ethers.encodeBytes32String(unit);
      await signed(system.ingredients, system.supplier).registerBatch(
        batchId,
        ethers.id('metadata'),
        'encrypted',
        system.credentialId,
        200000,
        encodedUnit,
        system.time,
        system.expiry,
      );
      await signed(system.orders, system.supplier).listItem(
        itemId,
        'Registered unit item',
        1,
        batchId,
        ethers.id('metadata'),
      );
      expect((await system.orders.getItem(itemId)).unit).to.equal(encodedUnit);
      await expect(
        signed(system.orders, system.manufacturer).requestOrder(
          orderId,
          itemId,
          100000,
          ethers.encodeBytes32String('g'),
          system.destination,
          system.expiry - 1,
          false,
          ethers.id('details'),
          'encrypted',
        ),
      ).to.be.revertedWithCustomError(system.orders, 'InvalidState');
      const { custodyOrderId } = await custodyReceiveIngredient(
        system,
        batchId,
        100000,
        95000,
        3000,
        0,
        2000,
        `unit-${unit}`,
      );
      expect((await system.orders.getOrder(custodyOrderId)).requested).to.equal(100000n);
      expect((await system.ingredients.getBatch(batchId)).availableQuantity).to.equal(100000n);
      expect(
        await system.ingredients.manufacturerUsable(batchId, system.manufacturer.address),
      ).to.equal(95000n);
    });
  }
  async function received(system: Awaited<ReturnType<typeof fixture>>) {
    const { shipmentId } = await custodyReceiveIngredient(
      system,
      system.batchId,
      100000,
      95000,
      3000,
      0,
      2000,
      'received-default',
    );
    return shipmentId;
  }
  async function produced(system: Awaited<ReturnType<typeof fixture>>) {
    const shipmentId = await received(system);
    const productId = ethers.id('finished-product');
    await signed(system.products, system.manufacturer).createProductAt(
      productId,
      sha256(productPayload),
      'encrypted-product-metadata',
      60,
      ethers.encodeBytes32String('each'),
      await networkHelpers.time.latest(),
      system.expiry - 1,
      [system.batchId],
      [60000],
      system.destination,
    );
    const prodCredId = ethers.id(`prod-cred-${productId}`);
    await signed(system.credentials, system.manufacturer).registerCredential(
      prodCredId,
      ethers.id(`prod-cred-hash-${productId}`),
      'ipfs://prod-cred',
      system.manufacturer.address,
      4,
      system.expiry - 1,
    );
    await signed(system.products, system.manufacturer).registerProductCredential(
      productId,
      prodCredId,
    );
    return { shipmentId, productId };
  }
  it('keeps usable stock zero after evidence acceptance and enforces the 100/95/60/35 kg workflow', async function () {
    const system = await networkHelpers.loadFixture(fixture);
    expect(
      await system.ingredients.manufacturerUsable(system.batchId, system.manufacturer.address),
    ).to.equal(0n);
    await produced(system);
    const stock = await system.ingredients.getReceivedStock(
      system.batchId,
      system.manufacturer.address,
      system.destination,
    );
    expect(stock.usable).to.equal(35000n);
    expect(stock.consumed).to.equal(60000n);
    expect((await system.ingredients.getBatch(system.batchId)).availableQuantity).to.equal(100000n);
  });
  it('allows exact received-stock consumption and preserves the product ingredient link', async function () {
    const system = await networkHelpers.loadFixture(fixture);
    await received(system);
    const productId = ethers.id('exactly-consumed-product');

    await signed(system.products, system.manufacturer).createProductAt(
      productId,
      ethers.id('exactly-consumed-product-metadata'),
      'encrypted',
      4,
      ethers.encodeBytes32String('each'),
      await networkHelpers.time.latest(),
      system.expiry - 1,
      [system.batchId],
      [95000],
      system.destination,
    );
    const prodCredId = ethers.id(`prod-cred-${productId}`);
    await signed(system.credentials, system.manufacturer).registerCredential(
      prodCredId,
      ethers.id(`prod-cred-hash-${productId}`),
      'ipfs://prod-cred',
      system.manufacturer.address,
      4,
      system.expiry - 1,
    );
    await signed(system.products, system.manufacturer).registerProductCredential(
      productId,
      prodCredId,
    );
    await expect(
      signed(system.custody, system.manufacturer).createTransfer(
        ethers.id('blocked-standalone-transfer'),
        productId,
        system.distributor.address,
        1,
        system.expiry - 2,
        ethers.id('standalone-ship'),
        'ipfs://standalone',
      ),
    ).to.be.revertedWithCustomError(system.custody, 'InvalidState');

    const stock = await system.ingredients.getReceivedStock(
      system.batchId,
      system.manufacturer.address,
      system.destination,
    );
    expect(stock.usable).to.equal(0n);
    expect(stock.consumed).to.equal(95000n);
    expect(
      await system.ingredients.manufacturerUsable(system.batchId, system.manufacturer.address),
    ).to.equal(0n);
    const links = await system.products.getIngredientLinks(productId);
    expect(links).to.have.length(1);
    expect(links[0].batchId).to.equal(system.batchId);
    expect(links[0].quantity).to.equal(95000n);
    await expect(
      signed(system.products, system.manufacturer).createProductAt(
        ethers.id('too-much'),
        ethers.id('meta'),
        'encrypted',
        1,
        ethers.encodeBytes32String('each'),
        await networkHelpers.time.latest(),
        system.expiry - 1,
        [system.batchId],
        [95001],
        system.destination,
      ),
    ).to.be.revertedWithCustomError(system.ingredients, 'InvalidState');
  });
  it('preserves product links through distributor and retailer shipments without a direct manufacturer-retailer route', async function () {
    const system = await networkHelpers.loadFixture(fixture);
    const { productId } = await produced(system);
    const delivery = await ethers.getContractAt(
      'ProductDelivery',
      await system.custody.productDelivery(),
    );
    const orderId = ethers.id('retail-order'),
      firstLeg = ethers.id('first-leg');
    const retailDetails = system.privateReference(orderId, system.retailer.address);
    const firstLegDetails = system.privateReference(firstLeg, system.manufacturer.address);
    expect(await system.orders.batchItem(productId)).to.equal(ethers.ZeroHash);
    await signed(system.custody, system.manufacturer).createRoadTransfer(
      firstLeg,
      productId,
      system.distributor.address,
      60,
      system.expiry - 1,
      firstLegDetails.hash,
      firstLegDetails.cid,
      system.destination,
      system.transit,
      await networkHelpers.time.latest(),
      'VAB 1111',
    );
    await signed(system.custody, system.distributor).confirmReceiptWithMissing(
      firstLeg,
      60,
      0,
      0,
      0,
      await networkHelpers.time.latest(),
      ethers.id('receipt'),
      'encrypted',
    );
    await signed(system.orders, system.retailer).requestInterest(
      orderId,
      2,
      productId,
      60,
      system.expiry - 1,
      retailDetails.hash,
      retailDetails.cid,
    );
    const approveDetails = system.privateReference(
      ethers.id(`request-decision:${orderId.toLowerCase()}`),
      system.manufacturer.address,
    );
    await signed(system.orders, system.manufacturer).approveProductDelivery(
      orderId,
      approveDetails.hash,
      approveDetails.cid,
      system.distributor.address,
      system.transit,
      system.shop,
    );
    const secondLeg = ethers.id('second-leg');
    await signed(delivery, system.distributor).dispatch(orderId, {
      transferId: secondLeg,
      occurredAt: await networkHelpers.time.latest(),
      expectedAt: system.expiry - 1,
      vehicle: 'VAB 2222',
      detailsHash: ethers.id('shipment'),
      cid: 'encrypted',
    });
    await signed(system.custody, system.retailer).confirmReceiptWithMissing(
      secondLeg,
      59,
      0,
      0,
      1,
      await networkHelpers.time.latest(),
      ethers.id('receipt'),
      'encrypted',
    );
    expect(
      (await system.custody.getInventory(productId, system.retailer.address)).available,
    ).to.equal(59n);
    expect(await system.custody.missingQuantity(secondLeg)).to.equal(1n);
    expect(await system.custody.transferOrder(secondLeg)).to.equal(orderId);
    expect((await system.products.getIngredientLinks(productId))[0].batchId).to.equal(
      system.batchId,
    );
    await signed(system.ingredients, system.supplier).setStatus(
      system.batchId,
      3,
      ethers.id('recall'),
      'encrypted-recall',
    );
    expect(await system.products.isTransferable(productId)).to.equal(false);
    // Exercise actual API ABI loading, event decoding, access filtering and recall traversal
    // against the same isolated Hardhat ledger (no HTTP node or developer .env involved).
    // Load across the workspace boundary only for this integration test, without
    // including the API source tree in the contracts package's TypeScript program.
    const { EthersOrdersGateway } = await import(
      new URL('../../../apps/api/src/modules/orders/orders.gateway.ts', import.meta.url).href
    );
    const { OrdersService } = await import(
      new URL('../../../apps/api/src/modules/orders/orders.service.ts', import.meta.url).href
    );
    const gateway = new EthersOrdersGateway(
      31337,
      await system.orders.getAddress(),
      'http://127.0.0.1:1',
      {
        ingredients: await system.ingredients.getAddress(),
        products: await system.products.getAddress(),
        custody: await system.custody.getAddress(),
        evidence: await system.evidence.getAddress(),
        stakeholders: await system.stakeholders.getAddress(),
      },
    );
    Object.defineProperty(gateway, 'provider', { value: ethers.provider });
    const metadata = localMetadata(
      system.supplier.address,
      system.manufacturer.address,
      system.privateContents,
    );
    const service = new OrdersService(
      {
        getSession: async () => ({
          authenticated: true,
          authorizationReady: true,
          address: system.supplier.address,
          role: CompanyRole.SUPPLIER,
        }),
      } as any,
      gateway,
      metadata.store as any,
      metadata.repository as any,
      undefined,
      undefined,
      undefined,
    );
    const traced = (await service.recall('supplier', system.batchId)) as {
      products: Array<{ productBatchId: string }>;
      transfers: Array<{ transferId: string; recipient: string }>;
    };
    expect(traced.products.map((product) => product.productBatchId)).to.include(productId);
    expect(traced.transfers.map((transfer) => transfer.transferId)).to.include(secondLeg);
    expect(
      traced.transfers.find((transfer) => transfer.transferId === secondLeg)?.recipient,
    ).to.equal(system.retailer.address);
    expect(traced.transfers.every((transfer) => !('shipmentCid' in transfer))).to.equal(true);
  });
  it('appends corrections after consumption without rewriting the original receipt or consumed quantity', async function () {
    const system = await networkHelpers.loadFixture(fixture);
    const { shipmentId } = await produced(system);
    const correctionId = ethers.id('correction');
    await expect(
      system.orders.appendCorrection(
        correctionId,
        shipmentId,
        ethers.id('reason'),
        ethers.id('corrected-values'),
        'encrypted-correction',
        await networkHelpers.time.latest(),
        true,
        34000,
      ),
    ).to.emit(system.orders, 'CorrectionAppended');
    expect(
      (
        await system.ingredients.getReceivedStock(
          system.batchId,
          system.manufacturer.address,
          system.destination,
        )
      ).usable,
    ).to.equal(34000n);
    const delivery = await ethers.getContractAt(
      'IngredientDelivery',
      await system.orders.ingredientDelivery(),
    );
    expect((await delivery.getRoadShipment(shipmentId)).received).to.equal(95000n);
    expect(
      (
        await system.ingredients.getReceivedStock(
          system.batchId,
          system.manufacturer.address,
          system.destination,
        )
      ).consumed,
    ).to.equal(60000n);
    await expect(
      system.orders.appendCorrection(
        correctionId,
        shipmentId,
        ethers.id('reason'),
        ethers.id('values'),
        'encrypted-correction',
        await networkHelpers.time.latest(),
        true,
        33000,
      ),
    ).to.be.revertedWithCustomError(system.orders, 'InvalidInput');
  });

  it('supports optional Company Role VC attachment on Order, Shipment, Custody Position, and Custody Transfer', async () => {
    const f = await warehouseFixture();
    const supplierCredId = await f.credentials.credentialIdByHash(
      await f.stakeholders.credentialHashOf(f.supplier.address),
    );
    const distributorCredId = await f.credentials.credentialIdByHash(
      await f.stakeholders.credentialHashOf(f.distributor.address),
    );
    const manufacturerCredId = await f.credentials.credentialIdByHash(
      await f.stakeholders.credentialHashOf(f.manufacturer.address),
    );

    // 1. Order starts with no VC attached (bytes32(0))
    const orderId = ethers.id('opt-vc-order');
    const expiry = (await networkHelpers.time.latest()) + 3600;
    await signed(f.orders, f.manufacturer).requestInterest(
      orderId,
      1,
      f.batchId,
      10,
      expiry,
      ethers.id('req-details'),
      'cid-req',
    );
    expect(await f.orders.attachedCredentials(orderId, f.supplier.address)).to.equal(
      ethers.ZeroHash,
    );
    expect(await f.orders.attachedCredentials(orderId, f.manufacturer.address)).to.equal(
      ethers.ZeroHash,
    );

    // Supplier attaches independently; Manufacturer stays unattached
    await expect(signed(f.orders, f.supplier).attachCompanyCredential(0, orderId, supplierCredId))
      .to.emit(f.orders, 'OrderCredentialAttached')
      .withArgs(orderId, f.supplier.address, supplierCredId);
    expect(await f.orders.attachedCredentials(orderId, f.supplier.address)).to.equal(
      supplierCredId,
    );
    expect(await f.orders.attachedCredentials(orderId, f.manufacturer.address)).to.equal(
      ethers.ZeroHash,
    );

    // Manufacturer attaches independently
    await signed(f.orders, f.manufacturer).attachCompanyCredential(0, orderId, manufacturerCredId);
    expect(await f.orders.attachedCredentials(orderId, f.manufacturer.address)).to.equal(
      manufacturerCredId,
    );

    // Rejects another company's VC, batch VC (wrong type), and non-participant
    await expect(
      signed(f.orders, f.supplier).attachCompanyCredential(0, orderId, manufacturerCredId),
    ).to.be.revertedWithCustomError(f.orders, 'InvalidState');
    await expect(
      signed(f.orders, f.distributor).attachCompanyCredential(0, orderId, distributorCredId),
    ).to.be.revertedWithCustomError(f.orders, 'Unauthorized');

    // 2. Shipment (target = 1) & Custody Position (target = 2)
    await signed(f.orders, f.supplier).attachCompanyCredential(1, f.shipmentId, supplierCredId);
    await signed(f.orders, f.distributor).attachCompanyCredential(
      1,
      f.shipmentId,
      distributorCredId,
    );
    expect(await f.orders.attachedCredentials(f.shipmentId, f.supplier.address)).to.equal(
      supplierCredId,
    );
    expect(await f.orders.attachedCredentials(f.shipmentId, f.distributor.address)).to.equal(
      distributorCredId,
    );

    await signed(f.orders, f.supplier).attachCompanyCredential(2, f.positionId, supplierCredId);
    expect(await f.orders.attachedCredentials(f.positionId, f.supplier.address)).to.equal(
      supplierCredId,
    );
    expect(await f.orders.attachedCredentials(f.positionId, f.distributor.address)).to.equal(
      ethers.ZeroHash,
    );

    // 3. CustodyTransfer independent attachment and revoked credential rejection
    const pf = await networkHelpers.loadFixture(productDeliveryFixture);
    const pfManufacturerCredId = await pf.credentials.credentialIdByHash(
      await pf.stakeholders.credentialHashOf(pf.manufacturer.address),
    );
    const transferId = ethers.id('opt-vc-transfer');
    await signed(pf.custody, pf.manufacturer).createRoadTransfer(
      transferId,
      pf.productId,
      pf.distributor.address,
      5,
      (await networkHelpers.time.latest()) + 3600,
      ethers.id('ship-hash'),
      'cid-ship',
      pf.destination,
      pf.transit,
      await networkHelpers.time.latest(),
      'TRK 99',
    );
    await signed(pf.custody, pf.manufacturer).attachTransferCredential(
      transferId,
      pfManufacturerCredId,
    );
    expect((await pf.custody.getTransfer(transferId)).senderCredentialId).to.equal(
      pfManufacturerCredId,
    );
    expect((await pf.custody.getTransfer(transferId)).recipientCredentialId).to.equal(
      ethers.ZeroHash,
    );

    // Revoking a credential blocks future attachment, while historical attachment stays readable
    await signed(f.credentials, f.admin).revokeCredential(distributorCredId, ethers.id('revoked'));
    await expect(
      signed(f.orders, f.distributor).attachCompanyCredential(2, f.positionId, distributorCredId),
    ).to.be.revertedWithCustomError(f.orders, 'InvalidState');
    expect(await f.orders.attachedCredentials(f.shipmentId, f.distributor.address)).to.equal(
      distributorCredId,
    );
  });
});
