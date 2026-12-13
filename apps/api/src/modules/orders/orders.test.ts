import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, createCipheriv } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  CredentialRetrievalError,
  IpfsEncryptedCredentialStore,
} from '../ssi/encrypted-credential.store.js';
import { ingredientBatchRequestSchema } from '../ingredient-batches/ingredient-batch.schema.js';
import { productRequestSchema } from '../production-flow/production-flow.schema.js';
import { RepositoryTraceabilityMetadataReader } from '../product-traceability/product-traceability.metadata.js';
import express from 'express';
import request from 'supertest';
import { CompanyRole, encodeIngredientDeliveryQr, encodeShipmentQr } from '@tracechain/shared';
import { encodeBytes32String, id, Interface, ZeroAddress, ZeroHash } from 'ethers';
import { OrdersService } from './orders.service.js';
import { createOrdersRouter } from './orders.routes.js';
import type { OrdersGateway } from './orders.gateway.js';
import { ReadModelGateway } from './read-model.js';
import type { AuthService } from '../auth/auth.service.js';
import type { CredentialContentStore } from '../ssi/encrypted-credential.store.js';
import type { ProductionFlowRepository } from '../production-flow/production-flow.repository.js';
import type { StakeholderDirectory } from '../stakeholder-directory/stakeholder-directory.service.js';

const buyer = '0x1000000000000000000000000000000000000001';
const seller = '0x2000000000000000000000000000000000000002';
const outsider = '0x3000000000000000000000000000000000000003';
const orderId = id('order'),
  itemId = id('item'),
  batchId = id('batch');
const operationId = '00000000-0000-4000-8000-000000000001';
afterEach(() => vi.unstubAllEnvs());

it('keeps exact request reconciliation pending until its confirmed event exists and propagates RPC failures', async () => {
  const f = fixture();
  f.gateway.events.mockResolvedValueOnce([]);
  await request(f.app).get(`/api/orders/confirmed/${orderId}`).expect(409);
  const loaded = await request(f.app).get(`/api/orders/confirmed/${orderId}`).expect(200);
  expect(loaded.body.order.orderId).toBe(orderId);
  expect(loaded.body.order.item.name).toBe('Actual ingredient');
  expect(loaded.body.ordersAddress).toBe(seller);
  f.gateway.events.mockRejectedValueOnce(new Error('RPC unavailable'));
  await request(f.app).get(`/api/orders/confirmed/${orderId}`).expect(503);
  expect(f.gateway.prepare).not.toHaveBeenCalled();
});

it('denies unauthenticated and unrelated exact request reads', async () => {
  await request(fixture(buyer, false).app).get(`/api/orders/confirmed/${orderId}`).expect(403);
  const response = await request(fixture(outsider).app)
    .get(`/api/orders/confirmed/${orderId}`)
    .expect(409);
  expect(response.body).not.toHaveProperty('order');
});

it('persists owner-only product presentation separately and preserves it across photo replacements', async () => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const f = fixture(seller, true, CompanyRole.MANUFACTURER);
  remoteUploads(f);
  const previousRead = f.gateway.read.getMockImplementation()!;
  let media = { contentHash: ZeroHash, encryptedCid: '', updatedAt: '0' };
  f.gateway.read.mockImplementation(async (contract, method, args) =>
    method === 'getProduct'
      ? { manufacturer: seller }
      : method === 'getMedia'
        ? media
        : previousRead(contract, method, args),
  );
  const publish = () => {
    const args = f.gateway.prepare.mock.calls.at(-1)![3] as string[];
    media = { contentHash: args[1], encryptedCid: args[2], updatedAt: '1' };
  };
  await request(f.app)
    .post(`/api/orders/catalogue/products/${batchId}/image`)
    .send({ data: png, fileName: 'product.png', mimeType: 'image/png' })
    .expect(200);
  publish();
  const input = {
    expectedHash: media.contentHash,
    description: 'Updated listing description',
    category: 'Cocoa',
    price: '12.50',
    currency: 'MYR',
  };
  await request(f.app)
    .post(`/api/orders/catalogue/products/${batchId}/presentation`)
    .send(input)
    .expect(200);
  publish();
  const key = id(`catalogue-media:product:${batchId.toLowerCase()}`);
  const uploaded = () => JSON.parse(f.store.encryptAndStore.mock.calls.at(-1)![0] as string);
  // Nothing is stored locally: a cancelled transaction leaves the confirmed copy untouched.
  expect(await f.repository.findPrivate('products', key)).toBeUndefined();
  const content = uploaded();
  expect(content.presentation).toEqual({
    description: input.description,
    category: input.category,
    price: input.price,
    currency: input.currency,
  });
  expect(content.data).toBe(png);
  // The single read returns the mined values, and the hash the next edit sends as `expectedHash`.
  const reread = await request(f.app).get(`/api/orders/catalogue/products/${batchId}`).expect(200);
  expect(reread.body).toMatchObject({
    ...content.presentation,
    presentationHash: media.contentHash,
    imagePath: `/catalogue/products/${batchId}/image`,
  });
  const identical = await request(f.app)
    .post(`/api/orders/catalogue/products/${batchId}/presentation`)
    .send(input)
    .expect(200);
  expect(identical.body.state).toBe('COMPLETE');
  await request(f.app)
    .post(`/api/orders/catalogue/products/${batchId}/presentation`)
    .send({ ...input, description: 'Conflicting old revision' })
    .expect(409);
  await request(f.app)
    .post(`/api/orders/catalogue/products/${batchId}/image`)
    .send({ data: png, fileName: 'replacement.png', mimeType: 'image/png' })
    .expect(200);
  expect(uploaded().presentation).toEqual(content.presentation);
  await request(f.app).get(`/api/orders/catalogue/products/${batchId}/image`).expect(200);
  f.auth.getSession.mockResolvedValue({
    authenticated: true,
    authorizationReady: true,
    address: outsider,
    role: CompanyRole.MANUFACTURER,
  });
  await request(f.app)
    .post(`/api/orders/catalogue/products/${batchId}/presentation`)
    .send({ ...input, expectedHash: media.contentHash })
    .expect(403);
});
describe('Manufacturer-selected Retailer product delivery', () => {
  function product(actor = seller, role = CompanyRole.MANUFACTURER) {
    const f = fixture(actor, true, role),
      previous = f.gateway.read.getMockImplementation()!,
      expiresAt = Math.floor(Date.now() / 1000) + 3600;
    f.gateway.read.mockImplementation(async (c, m, args) => {
      if (m === 'productDeliveryPolicy') return 1;
      if (c === 'productDelivery' && m === 'get')
        return {
          manufacturer: seller,
          retailer: buyer,
          distributor: outsider,
          batchId,
          mode: 2,
          stage: 3,
        };
      if (m === 'getOrder') return { ...(await previous(c, m)), requested: '10', expiresAt };
      if (m === 'requestedBatch') return batchId;
      if (m === 'getProduct') return { manufacturer: seller };
      if (m === 'locationOwner') return args?.[0] === id('retailer-location') ? buyer : actor;
      if (m === 'getInventory') return { available: '10' };
      if (m === 'locationStock') return '10';
      return previous(c, m);
    });
    return f;
  }
  const selection = {
    action: 'product-order-select' as const,
    operationId,
    orderId,
    mode: 1 as 1 | 2,
    distributor: outsider,
    fromLocation: id('manufacturer-location'),
    toLocation: id('retailer-location'),
  };
  it.each(['product-order-select', 'product-order-respond'])(
    'rejects retired %s logistics actions',
    async (action) => {
      const f = product();
      await request(f.app)
        .post('/api/orders/logistics/prepare')
        .send({ ...selection, action })
        .expect(400);
      expect(f.gateway.prepare).not.toHaveBeenCalled();
      expect(f.store.encryptAndStore).not.toHaveBeenCalled();
    },
  );
  it('lets the product Distributor attach on the transfer that stocked its warehouse', async () => {
    const f = product(outsider, CompanyRole.DISTRIBUTOR),
      previous = f.gateway.read.getMockImplementation()!,
      previousEvents = f.gateway.events.getMockImplementation()!,
      inbound = id('inbound-transfer'),
      warehouseLoc = id('manufacturer-location');
    f.gateway.events.mockImplementation(async (c, e) => {
      if (c === 'custody' && e === 'TransferCreated') {
        return [
          { transferId: inbound, productBatchId: batchId, sender: seller, recipient: outsider },
        ];
      }
      if (c === 'delivery' && e === 'WarehouseRegistered') {
        return [{ location: warehouseLoc }];
      }
      return previousEvents(c, e);
    });
    f.gateway.read.mockImplementation(async (c, m, args) => {
      if (c === 'productDelivery' && m === 'get')
        return {
          ...(await previous(c, m, args)),
          mode: 2,
          fromLocation: warehouseLoc,
        };
      if (c === 'delivery' && m === 'custodyPolicy') return 1;
      if (c === 'delivery' && m === 'custodyOrders') return { positionId: ZeroHash, quantity: '0' };
      if (c === 'delivery' && m === 'get') return { stage: 0 };
      if (c === 'delivery' && m === 'warehouses') return { distributor: outsider };
      if (c === 'custody' && ['productDeliveryCarrier', 'dispatchConfirmedBy'].includes(m))
        return ZeroAddress;
      if (c === 'custody' && m === 'vehicleRegistration') return '';
      if (c === 'custody' && m === 'dispatchLocation') return ZeroHash;
      if (c === 'custody' && m === 'reportedDispatchAt') return 0;
      if (c === 'custody' && m === 'transferOrder') return ZeroHash;
      if (c === 'custody' && m === 'receivingLocation') return warehouseLoc;
      if (c === 'custody' && m === 'getTransfer')
        return {
          status: 2,
          sender: seller,
          recipient: outsider,
          productBatchId: batchId,
          recipientCredentialId: id('distributor-vc'),
        };
      return previous(c, m, args);
    });
    const [order] = (await f.service.state('session')).orders;
    expect(
      order!.companyCredentials?.find((entry: any) => entry.roleLabel === 'Distributor'),
    ).toMatchObject({
      credentialId: id('distributor-vc'),
      attachTo: { resourceType: 'CUSTODY_TRANSFER', resourceId: inbound },
    });
  });
  it('dispatches only an approved custody assignment and rejects a retired direct assignment', async () => {
    const f = product(outsider, CompanyRole.DISTRIBUTOR);
    const input = {
      action: 'product-order-dispatch' as const,
      operationId,
      orderId,
      vehicle: 'VAB 1234',
      occurredAt: Math.floor(Date.now() / 1000) - 1,
      expectedAt: Math.floor(Date.now() / 1000) + 600,
    };
    const read = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (c, m, args) =>
      c === 'productDelivery' && m === 'get'
        ? { ...(await read(c, m, args)), mode: 1 }
        : read(c, m, args),
    );
    await expect(f.service.prepareLogistics('session', input)).rejects.toMatchObject({
      code: 'PRODUCT_DELIVERY_NOT_READY',
    });
    expect(f.gateway.prepare).not.toHaveBeenCalled();
    f.gateway.read.mockImplementation(read);
    await f.service.prepareLogistics('session', input);
    expect(f.gateway.prepare).toHaveBeenCalledWith(outsider, 'productDelivery', 'dispatch', [
      orderId,
      expect.objectContaining({ vehicle: 'VAB 1234' }),
    ]);
  });
  it.each(['REQUIRED', 'SUSPENDED', 'ADMINISTRATOR_REVOKED'])(
    'refuses the dispatch API when Product VC validation returns %s',
    async (state) => {
      const f = product(outsider, CompanyRole.DISTRIBUTOR);
      (f.service as any).productCredentials = { dispatchState: vi.fn(async () => state) };
      const result = await request(f.app)
        .post('/api/orders/logistics/prepare')
        .send({
          action: 'product-order-dispatch',
          operationId,
          orderId,
          vehicle: 'VAB 1234',
          occurredAt: Math.floor(Date.now() / 1000) - 1,
          expectedAt: Math.floor(Date.now() / 1000) + 600,
        })
        .expect(409);
      expect(result.body.error.code).toBe('PRODUCT_CREDENTIAL_REQUIRED');
      expect(f.gateway.prepare).not.toHaveBeenCalled();
      expect(f.store.encryptAndStore).not.toHaveBeenCalled();
    },
  );
});
describe('Supplier-selected direct or custody fulfilment', () => {
  function selection() {
    const f = fixture(seller, true, CompanyRole.SUPPLIER),
      read = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method) => {
      if (method === 'custodyPolicy') return 1;
      if (method === 'getOrder') return { ...(await read(contract, method)), requested: '10' };
      if (method === 'get') return { stage: 1 };
      if (method === 'requestDecision') return { status: 1 };
      if (method === 'requestedBatch') return batchId;
      if (method === 'getPosition')
        return { position: { supplier: seller, batchId }, available: '10' };
      if (method === 'locationOwner') return buyer;
      return read(contract, method);
    });
    return f;
  }
  const input = {
    action: 'arrange-from-custody' as const,
    operationId,
    orderId,
    positionId: id('stock'),
    receivingLocation: id('factory'),
  };
  it('removes the separate Supplier custody selection route', async () => {
    const f = selection();
    await request(f.app).post('/api/orders/logistics/prepare').send(input).expect(400);
    expect(f.gateway.prepare).not.toHaveBeenCalled();
  });
  it('rejects an ingredient request that names no Distributor warehouse stock', async () => {
    const f = fixture(),
      read = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (c, m) =>
      [
        'ingredientDeliveryPolicy',
        'registeredRequestPolicy',
        'requestOnlyPolicy',
        'custodyPolicy',
      ].includes(m)
        ? 1
        : read(c, m),
    );
    await expect(
      f.service.prepare('session', {
        action: 'request',
        operationId,
        itemId,
        batchId,
        kind: 1,
        quantity: '10',
        unit: 'g',
        location: id('factory'),
        requestOnly: true,
        expiresAt: Math.floor(Date.now() / 1000) + 600,
        evidenceRequired: false,
        note: '',
      }),
    ).rejects.toMatchObject({ code: 'CUSTODY_STOCK_REQUIRED', status: 400 });
    expect(f.store.encryptAndStore).not.toHaveBeenCalled();
    expect(f.gateway.prepare).not.toHaveBeenCalled();
  });
});
describe('single-transaction seller approval', () => {
  const approve = (decision: 1 | 2) => ({
    action: 'decide-request' as const,
    operationId,
    orderId,
    decision,
    reason: 'Checked',
  });
  function approvalFixture(role: CompanyRole, actor = seller) {
    const f = fixture(actor, true, role),
      read = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (c: string, m: string, args?: unknown[]) => {
      if (m === 'supplierManagementPolicy') return 2;
      if (['ingredientDeliveryPolicy', 'requestOnly'].includes(m)) return 1;
      if (m === 'requestDecision') return { status: 0 };
      if (m === 'requestedBatch') return batchId;
      if (m === 'getProduct') return { manufacturer: seller };
      if (m === 'locationOwner') return args?.[0] === id('warehouse') ? outsider : buyer;
      if (m === 'getInventory') return { available: '1000000000' };
      if (m === 'locationStock') return '1000000000';
      return (read as (...input: unknown[]) => unknown)(c, m, args);
    });
    return f;
  }
  it('prepares one Supplier approval and no separate release transaction', async () => {
    const f = approvalFixture(CompanyRole.SUPPLIER);
    const prepared = await f.service.prepare('session', approve(1));
    expect(f.gateway.prepare).toHaveBeenCalledTimes(1);
    expect(f.gateway.prepare.mock.calls[0].slice(0, 3)).toEqual([
      seller,
      'orders',
      'decideRequest',
    ]);
    expect(f.gateway.encode).not.toHaveBeenCalled();
    expect(prepared).not.toHaveProperty('releaseTransaction');
  });
  it('prepares atomic Product approval using the stored Retailer custody selection', async () => {
    const f = approvalFixture(CompanyRole.MANUFACTURER);
    const content = vi.spyOn(f.service as any, 'readOptionalPrivateRecord').mockResolvedValue({
      custodySource: { distributor: outsider, location: id('warehouse') },
      receivingLocation: id('shop'),
    });
    const prepared = await f.service.prepare('session', approve(1));
    expect(f.gateway.prepare).toHaveBeenCalledWith(seller, 'orders', 'approveProductDelivery', [
      orderId,
      expect.any(String),
      expect.any(String),
      outsider,
      id('warehouse'),
      id('shop'),
    ]);
    expect(f.gateway.encode).not.toHaveBeenCalled();
    expect(prepared).not.toHaveProperty('releaseTransaction');
    expect(content).toHaveBeenCalledTimes(1);
  });
  it('rejects the previous deployment before preparing an approval or uploading', async () => {
    const f = approvalFixture(CompanyRole.SUPPLIER),
      read = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (c, m, args) =>
      m === 'supplierManagementPolicy' ? 1 : read(c, m, args),
    );
    await expect(f.service.prepare('session', approve(1))).rejects.toMatchObject({
      code: 'REQUEST_DECISION_UPGRADE_REQUIRED',
    });
    expect(f.gateway.prepare).not.toHaveBeenCalled();
    expect(f.store.encryptAndStore).not.toHaveBeenCalled();
  });
  it('refuses Product approval without a recoverable custody source before uploading', async () => {
    const f = approvalFixture(CompanyRole.MANUFACTURER);
    vi.spyOn(f.service as any, 'readOptionalPrivateRecord').mockResolvedValue(undefined);
    await expect(f.service.prepare('session', approve(1))).rejects.toMatchObject({
      code: 'CUSTODY_STOCK_REQUIRED',
    });
    expect(f.store.encryptAndStore).not.toHaveBeenCalled();
    expect(f.gateway.prepare).not.toHaveBeenCalled();
  });
  it('does not arrange delivery or fetch the custody source for a rejection', async () => {
    const f = approvalFixture(CompanyRole.MANUFACTURER);
    const content = vi.spyOn(f.service as any, 'readOptionalPrivateRecord');
    await f.service.prepare('session', approve(2));
    expect(f.gateway.prepare.mock.calls[0].slice(0, 3)).toEqual([
      seller,
      'orders',
      'decideRequest',
    ]);
    expect(content).not.toHaveBeenCalled();
    expect(f.gateway.encode).not.toHaveBeenCalled();
  });
  it('rejects another company before preparing or uploading', async () => {
    const f = approvalFixture(CompanyRole.SUPPLIER, outsider);
    await expect(f.service.prepare('session', approve(1))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(f.gateway.prepare).not.toHaveBeenCalled();
    expect(f.store.encryptAndStore).not.toHaveBeenCalled();
  });
  it.each([CompanyRole.SUPPLIER, CompanyRole.MANUFACTURER])(
    'requires current verified batch evidence before approval or upload: %s',
    async (role) => {
      const f = approvalFixture(role);
      const approvalState = vi.fn().mockRejectedValue(new Error('Batch credential revoked'));
      Object.assign(f.service, {
        [role === CompanyRole.SUPPLIER ? 'ingredientCredentials' : 'productCredentials']: {
          approvalState,
        },
      });
      await expect(f.service.prepare('session', approve(1))).rejects.toThrow(
        'Batch credential revoked',
      );
      expect(approvalState).toHaveBeenCalledWith('session', orderId);
      expect(f.store.encryptAndStore).not.toHaveBeenCalled();
      expect(f.gateway.prepare).not.toHaveBeenCalled();
    },
  );
});

describe('custody-only product requests', () => {
  it('rejects a Retailer request that names no Distributor warehouse stock', async () => {
    const f = fixture(buyer, true, CompanyRole.RETAILER),
      read = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (c, m) => (m === 'custodyPolicy' ? 1 : read(c, m)));
    await expect(
      f.service.prepare('session', {
        action: 'request',
        operationId,
        itemId,
        batchId,
        kind: 2,
        quantity: '2',
        unit: 'each',
        location: id('shop'),
        requestOnly: true,
        expiresAt: Math.floor(Date.now() / 1000) + 600,
        evidenceRequired: false,
        note: '',
      }),
    ).rejects.toMatchObject({ code: 'CUSTODY_STOCK_REQUIRED', status: 400 });
    expect(f.gateway.prepare).not.toHaveBeenCalled();
  });
});
describe('cross-company management denial', () => {
  it('rejects another company receiving location before storing a new order', async () => {
    const f = fixture(),
      previous = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method) =>
      method === 'locationOwner' ? outsider : previous(contract, method),
    );
    await expect(
      f.service.prepare('session', {
        action: 'request',
        operationId,
        itemId,
        kind: 1,
        batchId,
        quantity: '10',
        unit: 'g',
        location: id('foreign-factory'),
        expiresAt: Math.floor(Date.now() / 1000) + 600,
        note: '',
      } as any),
    ).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
    expect(f.store.encryptAndStore).not.toHaveBeenCalled();
    expect(f.gateway.prepare).not.toHaveBeenCalled();
  });
  it('rejects a Supplier attempting to order ingredients as a Manufacturer', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    await expect(
      f.service.prepare('session', {
        action: 'request',
        operationId,
        kind: 1,
        batchId,
        quantity: '10',
      } as any),
    ).rejects.toMatchObject({ code: 'BUYER_ROLE_REQUIRED', status: 403 });
    expect(f.store.encryptAndStore).not.toHaveBeenCalled();
  });
  it.each([CompanyRole.MANUFACTURER, CompanyRole.DISTRIBUTOR])(
    'preserves legitimate product dispatch by its owner or current custodian: %s',
    async (role) => {
      const f = fixture(outsider, true, role),
        previous = f.gateway.read.getMockImplementation()!;
      f.gateway.read.mockImplementation(async (contract, method) => {
        if (method === 'custodyPolicy') return 1;
        if (method === 'getProduct')
          return { manufacturer: role === CompanyRole.MANUFACTURER ? outsider : buyer };
        if (method === 'getInventory') return { available: '10' };
        return previous(contract, method);
      });
      await f.service.prepareLogistics('session', {
        action: 'product-dispatch',
        operationId,
        batchId,
        quantity: '10',
        recipient: buyer,
        fromLocation: id('source'),
        toLocation: id('target'),
        vehicle: 'VAB 1234',
        occurredAt: Math.floor(Date.now() / 1000) - 60,
        expectedAt: Math.floor(Date.now() / 1000) + 600,
      });
      expect(f.gateway.prepare).toHaveBeenCalledWith(
        outsider,
        'custody',
        'createRoadTransfer',
        expect.any(Array),
      );
    },
  );
  it.each([
    'close',
    'evidence',
    'bind-evidence',
    'recall',
    'ingredient-archive',
    'ingredient-update',
    'list',
    'decide-request',
  ])('rejects foreign records before preparing or storing: %s', async (action) => {
    const f = fixture(outsider, true, CompanyRole.SUPPLIER);
    await expect(
      f.service.prepare('session', {
        action,
        operationId,
        orderId,
        batchId,
        kind: 1,
        name: 'Foreign ingredient',
        evidenceId: id('proof'),
        archived: true,
      } as any),
    ).rejects.toMatchObject({ status: expect.any(Number) });
    expect(f.gateway.prepare).not.toHaveBeenCalled();
    expect(f.store.encryptAndStore).not.toHaveBeenCalled();
  });
  it.each([
    'stock-dispatch',
    'product-dispatch',
    'warehouse-decision',
    'order-dispatch',
    'shipment-vehicle',
    'warehouse',
  ])('denies same-role resource substitution in logistics: %s', async (action) => {
    const role =
      action === 'product-dispatch'
        ? CompanyRole.MANUFACTURER
        : action === 'stock-dispatch'
          ? CompanyRole.SUPPLIER
          : CompanyRole.DISTRIBUTOR;
    const f = fixture(outsider, true, role),
      previous = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method) => {
      if (method === 'custodyPolicy' || method === 'reviewPolicy') return 1;
      if (method === 'getProduct') return { manufacturer: buyer };
      if (method === 'getRoadShipment') return { sender: seller, recipient: buyer };
      if (method === 'custodyOrders') return { positionId: id('position') };
      if (method === 'getPosition') return { position: { distributor: buyer } };
      if (method === 'locationOwner') return buyer;
      return previous(contract, method);
    });
    await expect(
      f.service.prepareLogistics('session', {
        action,
        operationId,
        orderId,
        batchId,
        shipmentId: id('shipment'),
        quantity: '10',
        fromLocation: id('source'),
        toLocation: id('destination'),
        location: id('warehouse'),
        occurredAt: Math.floor(Date.now() / 1000) - 60,
        expectedAt: Math.floor(Date.now() / 1000) + 600,
        vehicle: 'VAB 1234',
        decision: 1,
        name: 'Warehouse',
        recipient: buyer,
      } as any),
    ).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND', status: 404 });
    expect(f.gateway.prepare).not.toHaveBeenCalled();
    expect(f.store.encryptAndStore).not.toHaveBeenCalled();
  });
  it('rejects a valid QR when the shipment belongs to a different receiver', async () => {
    vi.stubEnv('VITE_PUBLIC_APP_URL', 'http://localhost:5173');
    const f = fixture(outsider, true, CompanyRole.DISTRIBUTOR),
      previous = f.gateway.read.getMockImplementation()!;
    const shipmentId = id('other-company-shipment');
    f.gateway.read.mockImplementation(async (contract, method) =>
      method === 'custodyPolicy'
        ? 1
        : method === 'getRoadShipment'
          ? { recipient: buyer }
          : previous(contract, method),
    );
    const qrPayload = encodeShipmentQr({
      shipmentId,
      kind: 'ingredient',
      chainId: 31337,
      ordersAddress: seller,
      publicAppUrl: 'http://localhost:5173',
    });
    await expect(
      f.service.prepareLogistics('session', {
        action: 'shipment-receive',
        operationId,
        shipmentId,
        kind: 'ingredient',
        quantity: '10',
        occurredAt: Math.floor(Date.now() / 1000),
        qrPayload,
      }),
    ).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
    expect(f.gateway.prepare).not.toHaveBeenCalled();
  });
  it('prepares ingredient receipt with the retained ABI when no replacement vehicle is entered', async () => {
    vi.stubEnv('VITE_PUBLIC_APP_URL', 'http://localhost:5173');
    const f = fixture(buyer, true, CompanyRole.MANUFACTURER);
    const read = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method, ...args) =>
      method === 'custodyPolicy'
        ? 1
        : method === 'getRoadShipment'
          ? { recipient: buyer }
          : read(contract, method, ...args),
    );
    const shipmentId = id('receipt-no-new-vehicle');
    const qrPayload = encodeShipmentQr({
      shipmentId,
      kind: 'ingredient',
      chainId: 31337,
      ordersAddress: seller,
      publicAppUrl: 'http://localhost:5173',
    });
    await f.service.prepareLogistics('session', {
      action: 'shipment-receive',
      operationId,
      shipmentId,
      kind: 'ingredient',
      quantity: '10',
      occurredAt: Math.floor(Date.now() / 1000),
      qrPayload,
    });
    expect(f.gateway.prepare).toHaveBeenCalledWith(
      buyer,
      'delivery',
      'receiveRoadShipmentWithVehicle',
      expect.arrayContaining([shipmentId, '10', '']),
    );
    f.gateway.prepare.mockClear();
    await f.service.prepareLogistics('session', {
      action: 'shipment-receive',
      operationId: id('receipt-with-new-vehicle'),
      shipmentId,
      kind: 'ingredient',
      quantity: '10',
      occurredAt: Math.floor(Date.now() / 1000),
      qrPayload,
      vehicle: 'VAB 1234',
    });
    expect(f.gateway.prepare).toHaveBeenCalledWith(
      buyer,
      'delivery',
      'receiveRoadShipmentWithVehicle',
      expect.arrayContaining([shipmentId, '10', 'VAB 1234']),
    );
  });
});
describe('private custody and company proof inbox', () => {
  it('marks a proof from a missing or reset chain context unavailable without reusing its presentation', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER),
      previous = f.gateway.read.getMockImplementation()!;
    Object.assign(f.repository, {
      listEvidence: vi.fn().mockResolvedValue([
        {
          requestId: id('stale'),
          requester: buyer,
          supplier: seller,
          orderContext: true,
          identityProof: {
            purpose: 'Old order proof',
            expiresAt: 2000000000,
            status: 'VERIFIED',
          },
        },
      ]),
    });
    const status = vi.fn();
    Object.assign(f.service, { flow: { companyIdentityProofOutcome: status } });
    f.gateway.read.mockImplementation(async (contract, method) =>
      method === 'getOrder'
        ? {
            buyer: '0x0000000000000000000000000000000000000000',
            seller: '0x0000000000000000000000000000000000000000',
          }
        : previous(contract, method),
    );
    expect((await f.service.informationRequests('session')).requests[0].status).toBe('UNAVAILABLE');
    expect(status).not.toHaveBeenCalled();
  });
  it('lists shared company requests from their single verified load, without reloading each one', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    Object.assign(f.repository, {
      listEvidence: vi.fn().mockRejectedValue(new Error('stale journal')),
    });
    const shared = (n: string, status: string) => ({
      requestId: id(n),
      requester: buyer,
      supplier: seller,
      sharedIdentity: true,
      identityProof: { purpose: n, expiresAt: 2000000000, status },
    });
    const outcome = vi.fn();
    Object.assign(f.service, {
      flow: {
        listSharedCompanyRequests: vi.fn().mockResolvedValue({
          records: [shared('a', 'VERIFIED'), shared('b', 'PRESENTED')],
          products: [],
          unavailable: [],
        }),
        companyIdentityProofOutcome: outcome,
      },
    });
    f.gateway.read.mockResolvedValue({ buyer, seller, requester: buyer, supplier: seller });
    const { requests } = await f.service.informationRequests('session');
    expect(requests.map((row) => [row.purpose, row.status])).toEqual([
      ['a', 'VERIFIED'],
      ['b', 'PRESENTED'],
    ]);
    expect(outcome).not.toHaveBeenCalled();
    expect(f.repository.listEvidence).not.toHaveBeenCalled();
  });
  it('never puts product quality in a catalogue or traceability summary', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    const serialized = JSON.stringify({
      batchReference: 'Q-1',
      productName: 'Bar',
      quality: { status: 'secret-quality', tests: [] },
    });
    const contentHash = `0x${createHash('sha256').update(serialized).digest('hex')}`;
    const record = { owner: seller, cid: 'cid', contentHash, payload: serialized };
    Object.assign(f.repository, { findPrivate: vi.fn().mockResolvedValue(record) });
    Object.assign((f.service as any).store, {
      decrypt: vi.fn().mockResolvedValue(serialized),
      retrieveAndDecrypt: vi.fn().mockResolvedValue(serialized),
    });
    const catalogue = await (f.service as any).discoverBatch(2, id('Q-1'), {
      manufacturer: seller,
      metadataHash: contentHash,
      publicCid: 'cid',
    });
    const trace = await new RepositoryTraceabilityMetadataReader(
      { retrieveAndDecrypt: async () => serialized } as never,
      {
        ingredient: async () => undefined,
        product: async () => ({ cid: 'cid', contentHash }),
      },
    ).product(id('Q-1'));
    for (const summary of [catalogue, trace]) {
      expect(summary.name).toBe('Bar');
      expect(JSON.stringify(summary)).not.toContain('quality');
    }
    expect(f.repository.findPrivate).not.toHaveBeenCalled();
  });
  it.each([
    ['retryable', 'RETRYABLE'],
    ['unavailable', 'UNAVAILABLE'],
  ] as const)(
    'shows one %s row and never reloads the local copy of that request',
    async (kind, status) => {
      const f = fixture(seller, true, CompanyRole.SUPPLIER);
      const requestId = id('order-identity');
      Object.assign(f.repository, {
        listEvidence: vi.fn().mockResolvedValue([
          {
            requestId,
            requester: buyer,
            supplier: seller,
            orderContext: true,
            identityProof: { purpose: 'Local copy', expiresAt: 2000000000, status: 'REQUESTED' },
          },
        ]),
      });
      const reference = { verifier: seller, presenter: buyer, expiresAt: 2000000000, status: 1 };
      const outcome = vi.fn().mockRejectedValue(Object.assign(new Error('busy'), { status: 503 }));
      Object.assign(f.service, {
        flow: {
          companyIdentityProofOutcome: outcome,
          listSharedCompanyRequests: vi.fn().mockResolvedValue({
            records: [],
            products: [],
            unavailable: [],
            retryable: [],
            [kind]: [{ requestId, reference }],
          }),
        },
      });
      const { requests } = await f.service.informationRequests('session');
      expect(requests).toMatchObject([{ requestId, status }]);
      expect(requests).toHaveLength(1);
      expect(outcome).not.toHaveBeenCalled();
    },
  );
  it('shows product requests and unreadable ones as their own rows', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    Object.assign(f.repository, { listEvidence: vi.fn().mockResolvedValue([]) });
    const reference = { verifier: seller, presenter: buyer, expiresAt: 2000000000, status: 2 };
    Object.assign(f.service, {
      flow: {
        listSharedCompanyRequests: vi.fn().mockResolvedValue({
          records: [],
          products: [
            {
              requestId: id('p'),
              reference,
              request: {
                purpose: 'Fields',
                productBatchId: id('batch'),
                requiredClaims: ['productName'],
                optionalClaims: ['quantity'],
              },
            },
          ],
          unavailable: [{ requestId: id('u'), reference }],
          retryable: [{ requestId: id('r'), reference }],
        }),
      },
    });
    const result = await f.service.informationRequests('session');
    expect(result.unavailableCount).toBe(1);
    expect(result.retryableCount).toBe(1);
    expect(result.requests).toMatchObject([
      {
        context: 'product',
        status: 'PRESENTED',
        direction: 'sent',
        requestedFieldsCount: 2,
        requiredFieldsCount: 1,
        productBatchId: id('batch'),
      },
      { context: 'unavailable', status: 'UNAVAILABLE', referenceId: id('u') },
      { context: 'retry', status: 'RETRYABLE', referenceId: id('r') },
    ]);
  });
  it.each([
    [outsider, CompanyRole.DISTRIBUTOR, 1, 1],
    ['0x4000000000000000000000000000000000000004', CompanyRole.DISTRIBUTOR, 0, 0],
    [seller, CompanyRole.SUPPLIER, 1, 1],
    [buyer, CompanyRole.MANUFACTURER, 0, 1],
  ] as const)(
    'restricts inventory for %s / %s on the server',
    async (actor, role, privateCount, catalogueCount) => {
      const f = fixture(actor, true, role),
        read = f.gateway.read.getMockImplementation()!,
        events = f.gateway.events.getMockImplementation()!;
      const positionId = id('private-warehouse-position');
      f.gateway.events.mockImplementation(async (contract, event) =>
        event === 'CustodyPositionCreated' ? [{ positionId }] : events(contract, event),
      );
      f.gateway.read.mockImplementation(async (contract, method) =>
        method === 'ingredientDeliveryPolicy' || method === 'custodyPolicy'
          ? 1
          : method === 'getPosition'
            ? {
                position: {
                  batchId,
                  supplier: seller,
                  distributor: outsider,
                  location: id('warehouse'),
                  unit: encodeBytes32String('g'),
                  quantity: '100',
                },
                reserved: '60',
                available: '40',
              }
            : method === 'get'
              ? { stage: 0 }
              : method === 'custodyOrders'
                ? { positionId: id('other'), quantity: '0' }
                : method === 'isAuthorized' || method === 'isValidTraceabilitySource'
                  ? true
                  : read(contract, method),
      );
      const result = await f.service.state('session');
      expect(result.logistics?.positions).toHaveLength(privateCount);
      expect(result.catalogue[0]?.custodyPositions ?? []).toHaveLength(catalogueCount);
      if (role === CompanyRole.DISTRIBUTOR && !privateCount)
        expect(result.catalogue).toHaveLength(0);
      if (role === CompanyRole.MANUFACTURER) {
        expect(result.catalogue[0].custodyPositions[0]).toMatchObject({ available: '40' });
        expect(result.catalogue[0].custodyPositions[0]).not.toHaveProperty('quantity');
        expect(result.catalogue[0].custodyPositions[0]).not.toHaveProperty('reserved');
      }
      if (privateCount === 0) expect(result.logistics?.productPositions).toHaveLength(0);
      f.gateway.events.mockClear();
      const focused = await f.service.state('session', 'custody-inventory');
      // The page keeps only rows whose supplier or distributor is this actor.
      expect(focused.actor).toBeTruthy();
      expect(focused.logistics?.positions).toHaveLength(privateCount);
      expect(focused.catalogue).toHaveLength(privateCount);
      expect(
        f.gateway.events.mock.calls.some(([, event]) =>
          [
            'OrderRequested',
            'OrderTransferLinked',
            'RoadShipmentDispatched',
            'ItemListed',
          ].includes(event),
        ),
      ).toBe(false);
      expect(focused.orders).toEqual([]);
    },
  );
  it('lists only exact participants’ company proof requests without credential payloads', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    const proof = {
      purpose: 'Confirm company role',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      status: 'REQUESTED',
      presentationPayload: { ciphertext: 'private-secret' },
    };
    const records = [
      {
        requestId: id('received'),
        requester: seller,
        supplier: outsider,
        deliveryOrderId: id('incoming'),
        identityProof: proof,
      },
      {
        requestId: id('sent'),
        requester: buyer,
        supplier: seller,
        orderContext: true,
        identityProof: proof,
      },
      { requestId: id('foreign'), requester: buyer, supplier: outsider, identityProof: proof },
    ];
    const status = vi.fn().mockResolvedValue({ status: 'REQUESTED' });
    Object.assign(f.repository, { listEvidence: vi.fn().mockResolvedValue(records) });
    Object.assign(f.service, { flow: { companyIdentityProofOutcome: status } });
    const response = await request(f.app).get('/api/orders/information-requests').expect(200);
    expect(response.body.requests).toHaveLength(2);
    expect(response.body.requests.map((row: any) => row.direction).sort()).toEqual([
      'received',
      'sent',
    ]);
    expect(response.body.requests.find((row: any) => row.context === 'delivery').referenceId).toBe(
      id('incoming'),
    );
    expect(JSON.stringify(response.body)).not.toContain('private-secret');
    expect(JSON.stringify(response.body)).not.toContain(id('foreign'));
    expect(status).toHaveBeenCalledTimes(2);
  });
});
describe('warehouse-first transport preparation', () => {
  it('binds Supplier company proof to the incoming custody shipment and its exact Distributor', async () => {
    const f = fixture(outsider, true, CompanyRole.DISTRIBUTOR),
      previous = f.gateway.read.getMockImplementation()!;
    const shipmentId = id('custody-offer');
    f.gateway.read.mockImplementation(async (contract, method) =>
      method === 'reviewPolicy'
        ? 1
        : method === 'getRoadShipment'
          ? { leg: 1, sender: seller, recipient: outsider, batchId }
          : method === 'get'
            ? { stage: 2, distributor: outsider }
            : previous(contract, method),
    );
    const status = vi.fn().mockResolvedValue({ status: 'NOT_REQUESTED' });
    Object.assign(f.service, { flow: { getCompanyIdentityProofStatus: status }, messaging: {} });
    await f.service.identity('session', shipmentId, { action: 'status' }, true);
    const reference = id(
      `ingredient-delivery-identity:${shipmentId.toLowerCase()}:${outsider.toLowerCase()}`,
    );
    expect(status).toHaveBeenCalledWith('session', reference);
    const record = {
      deliveryOrderId: shipmentId,
      requestId: reference,
      requester: seller,
      supplier: outsider,
    } as any;
    expect(await f.service.deliveryIdentityParticipants(record)).toBe(true);
    expect(await f.service.deliveryIdentityParticipants({ ...record, requester: buyer })).toBe(
      false,
    );
  });
  it('finishes a proof request whose delivery contract step was cancelled', async () => {
    const f = fixture(outsider, true, CompanyRole.DISTRIBUTOR),
      previous = f.gateway.read.getMockImplementation()!;
    let anchored = id('none');
    f.gateway.read.mockImplementation(async (contract, method) =>
      method === 'reviewPolicy'
        ? 1
        : method === 'getRoadShipment'
          ? { leg: 1, sender: seller, recipient: outsider, batchId }
          : method === 'get'
            ? { stage: 2, distributor: outsider, identityChallenge: anchored }
            : previous(contract, method),
    );
    const challengeHash = id('challenge');
    const status = vi.fn().mockResolvedValue({
      status: 'REQUESTED',
      challengeHash,
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    });
    Object.assign(f.service, { flow: { getCompanyIdentityProofStatus: status } });
    const act = (action: 'status' | 'finish') =>
      f.service.identity('session', id('custody-offer'), { action }, true);
    await expect(act('status')).resolves.toMatchObject({ unfinished: true });
    await expect(act('finish')).resolves.toHaveProperty('transaction');
    expect(f.gateway.prepare).toHaveBeenCalledTimes(1);
    anchored = challengeHash;
    await expect(act('status')).resolves.not.toHaveProperty('unfinished');
    await expect(act('finish')).resolves.toEqual({ state: 'COMPLETE' });
  });
  it('prepares custody decisions only through the updated child contract', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER),
      previous = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method) =>
      method === 'custodyPolicy' || method === 'reviewPolicy' ? 1 : previous(contract, method),
    );
    await expect(
      f.service.prepareLogistics('session', {
        action: 'warehouse-decision',
        operationId,
        shipmentId: id('incoming'),
        decision: 2,
      }),
    ).rejects.toMatchObject({ code: 'DISTRIBUTOR_REQUIRED', status: 403 });
    const distributor = fixture(outsider, true, CompanyRole.DISTRIBUTOR),
      read = distributor.gateway.read.getMockImplementation()!;
    distributor.gateway.read.mockImplementation(async (contract, method) =>
      method === 'custodyPolicy' || method === 'reviewPolicy'
        ? 1
        : method === 'getRoadShipment'
          ? { sender: seller, recipient: outsider }
          : read(contract, method),
    );
    await distributor.service.prepareLogistics('session', {
      action: 'warehouse-decision',
      operationId,
      shipmentId: id('incoming'),
      decision: 2,
    });
    expect(distributor.gateway.prepare).toHaveBeenCalledWith(
      outsider,
      'delivery',
      'decideWarehouseShipment',
      [id('incoming'), 2],
    );
  });
  it('hides buyer/seller notes from the warehouse custodian before seller approval', async () => {
    const f = fixture(outsider, true, CompanyRole.DISTRIBUTOR);
    const read = f.gateway.read.getMockImplementation()!,
      events = f.gateway.events.getMockImplementation()!;
    const positionId = id('private-position'),
      location = id('warehouse');
    f.gateway.events.mockImplementation((contract, event) =>
      event === 'CustodyPositionCreated'
        ? Promise.resolve([{ positionId }])
        : events(contract, event),
    );
    f.gateway.read.mockImplementation(async (contract, method) => {
      if (method === 'ingredientDeliveryPolicy' || method === 'custodyPolicy') return 1;
      if (method === 'get')
        return { stage: '0', distributor: '0x0000000000000000000000000000000000000000' };
      if (method === 'getPosition')
        return {
          position: {
            batchId,
            supplier: seller,
            distributor: outsider,
            location,
            unit: encodeBytes32String('g'),
            quantity: '100',
          },
          available: '90',
          reserved: '10',
        };
      if (method === 'custodyOrders')
        return { positionId, quantity: '10', dispatched: '0', received: '0' };
      if (method === 'isAuthorized' || method === 'isValidTraceabilitySource') return true;
      if (method === 'getOrder')
        return {
          ...(await read(contract, method)),
          detailsHash: id('private-note'),
          detailsCid: 'encrypted-note',
        };
      return read(contract, method);
    });
    await f.repository.savePrivate('products', {
      id: orderId,
      contentHash: id('private-note'),
      cid: 'encrypted-note',
      payload: { ciphertext: JSON.stringify({ note: 'Buyer confidential note' }) },
    });
    const result = await f.service.state('session');
    expect(result.orders).toHaveLength(1);
    expect(result.orders[0].custodyOrder.distributor).toBe(outsider);
    expect(result.orders[0].details).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('Buyer confidential note');
  });
  const now = Math.floor(Date.now() / 1000);
  const road = {
    action: 'stock-dispatch',
    operationId,
    batchId,
    quantity: '10',
    fromLocation: id('source'),
    toLocation: id('warehouse'),
    vehicle: 'vab 1234',
    occurredAt: now - 60,
    expectedAt: now + 3600,
  };
  function warehouse(actor = seller, authorized = true) {
    const f = fixture(
      actor,
      authorized,
      actor === seller ? CompanyRole.SUPPLIER : CompanyRole.MANUFACTURER,
    );
    const previous = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method, ...rest) =>
      method === 'custodyPolicy'
        ? 1
        : method === 'getPosition'
          ? { position: { batchId, unit: encodeBytes32String('g') }, available: '20' }
          : method === 'locationOwner'
            ? actor
            : previous(contract, method, ...rest),
    );
    return f;
  }
  it('prepares canonical road data with an authenticated sender and normalized vehicle', async () => {
    const f = warehouse();
    const response = await request(f.app).post('/api/orders/logistics/prepare').send(road);
    expect(response.status).toBe(200);
    expect(f.gateway.prepare).toHaveBeenCalledWith(seller, 'delivery', 'dispatchToWarehouse', [
      expect.objectContaining({
        vehicle: 'VAB 1234',
        referenceId: batchId,
        quantity: '10',
        occurredAt: now - 60,
      }),
    ]);
  });
  it.each(['InvalidInput', 'InsufficientInventory', 'InvalidState', 'Unauthorized'])(
    'reports ABI-decoded product handoff simulation errors before signing: %s',
    async (name) => {
      const f = warehouse(buyer);
      const read = f.gateway.read.getMockImplementation()!;
      f.gateway.read.mockImplementation(async (contract, method, args) =>
        method === 'getProduct' ? { manufacturer: buyer } : read(contract, method, args),
      );
      const artifact = JSON.parse(
        readFileSync(
          new URL(
            '../../../../../packages/contracts/artifacts/contracts/traceability/CustodyTransfer.sol/CustodyTransfer.json',
            import.meta.url,
          ),
          'utf8',
        ),
      );
      const abi = new Interface(artifact.abi);
      const decoded = abi.parseError(
        abi.encodeErrorResult(name, name === 'Unauthorized' ? [buyer] : []),
      );
      f.gateway.prepare.mockRejectedValueOnce(
        Object.assign(new Error('private RPC internals'), {
          code: 'CALL_EXCEPTION',
          revert: decoded,
        }),
      );
      const response = await request(f.app)
        .post('/api/orders/logistics/prepare')
        .send({ ...road, action: 'product-dispatch', recipient: outsider })
        .expect(409);
      expect(response.body.error.code).toBe('PRODUCT_HANDOFF_REJECTED');
      expect(response.body.error.message).toContain(name);
      expect(response.body.error.message).toContain('No transaction was submitted');
      expect(response.body.error.message).not.toContain('private RPC');
    },
  );
  it('rejects malformed input, future times, invalid arrival and unauthenticated access', async () => {
    const f = warehouse();
    for (const changes of [
      { vehicle: ' ' },
      { quantity: '1.5' },
      { occurredAt: now + 3600 },
      { expectedAt: now - 100 },
      { fromLocation: 'invalid' },
    ])
      expect(
        (
          await request(f.app)
            .post('/api/orders/logistics/prepare')
            .send({ ...road, ...changes })
        ).status,
      ).toBe(400);
    expect(f.gateway.prepare).not.toHaveBeenCalled();
    expect(
      (await request(warehouse(seller, false).app).post('/api/orders/logistics/prepare').send(road))
        .status,
    ).toBe(403);
  });
  it('requires available warehouse stock and selects the atomic reservation method', async () => {
    const f = warehouse(buyer);
    const input = {
      action: 'request' as const,
      operationId,
      kind: 1 as const,
      batchId,
      quantity: '20',
      unit: 'g',
      positionId: id('position'),
      location: id('factory'),
      expiresAt: now + 3600,
      note: '',
    };
    await f.service.prepare('session', input);
    expect(f.gateway.prepare).toHaveBeenCalledWith(
      buyer,
      'delivery',
      'placeCustodyOrder',
      expect.arrayContaining([input.positionId, '20', input.location]),
    );
    f.gateway.prepare.mockClear();
    await expect(f.service.prepare('session', { ...input, quantity: '21' })).rejects.toMatchObject({
      code: 'INSUFFICIENT_CUSTODY_STOCK',
    });
    expect(f.gateway.prepare).not.toHaveBeenCalled();
  });
  it('rejects a substituted shipment QR before preparing receipt and distinguishes RPC outages', async () => {
    const f = warehouse(buyer);
    const qrPayload = encodeShipmentQr({
      shipmentId: id('other'),
      kind: 'ingredient',
      chainId: 31337,
      ordersAddress: seller,
      publicAppUrl: 'http://localhost:5173',
    });
    await expect(
      f.service.prepareLogistics('session', {
        action: 'shipment-receive',
        operationId,
        shipmentId: id('intended'),
        kind: 'ingredient',
        quantity: '10',
        occurredAt: now,
        qrPayload,
      }),
    ).rejects.toMatchObject({ code: 'SHIPMENT_QR_INVALID' });
    const sender = warehouse();
    sender.gateway.prepare.mockRejectedValueOnce(
      Object.assign(new Error('revert'), { code: 'CALL_EXCEPTION' }),
    );
    expect(
      (await request(sender.app).post('/api/orders/logistics/prepare').send(road)).body.error.code,
    ).toBe('CUSTODY_TRANSITION_REJECTED');
    sender.gateway.prepare.mockRejectedValueOnce(new Error('RPC unavailable'));
    expect(
      (await request(sender.app).post('/api/orders/logistics/prepare').send(road)).status,
    ).toBe(503);
  });
});
function fixture(
  actor = buyer,
  authorized = true,
  role = CompanyRole.MANUFACTURER,
  applicationLogos?: ConstructorParameters<typeof OrdersService>[8],
) {
  const auth = {
    getSession: vi.fn().mockResolvedValue({
      authenticated: authorized,
      authorizationReady: authorized,
      address: actor,
      role,
    }),
  };
  const records = new Map<string, any>();
  const repository = {
    findPrivate: vi.fn(async (_kind, key) => records.get(key)),
    savePrivate: vi.fn(async (_kind, record) => {
      records.set(record.id, record);
    }),
  };
  const store = {
    encryptAndStore: vi.fn(async (text) => ({
      cid: 'encrypted-cid',
      payload: { ciphertext: text },
    })),
    decrypt: vi.fn(async (payload) => payload.ciphertext),
  };
  const gateway = {
    chainId: 31337,
    address: seller,
    encode: vi.fn(async (_contract: string, _method: string, _args: unknown[]) => ({
      chainId: 31337,
      to: seller,
      data: '0x02',
      value: '0x0',
    })),
    events: vi.fn(async (_contract: string, name: string) =>
      name === 'ItemListed'
        ? [{ itemId, batchId }]
        : name === 'OrderRequested'
          ? [{ orderId }]
          : name === 'LocationRegistered'
            ? [
                {
                  location: id('private-location'),
                  company: seller,
                  detailsHash: id('private-label'),
                },
              ]
            : [],
    ),
    read: vi.fn(async (_contract: string, method: string) => {
      if (method === 'productDeliveryPolicy') return 0;
      if (method === 'fulfilmentPolicy') return 2;
      if (method === 'locationOwner') return actor;
      if (method === 'custodyPolicy' || method === 'reviewPolicy') return 0;
      if (method === 'ingredientDeliveryPolicy') return 0;
      if (method === 'getItem')
        return {
          seller,
          kind: '1',
          unit: encodeBytes32String('g'),
          name: 'Actual ingredient',
          active: true,
        };
      if (method === 'getOrder')
        return {
          seller,
          buyer,
          itemId,
          requested: '100000',
          allocated: '0',
          dispatched: '0',
          status: '1',
          proposedBatch: batchId,
          expiresAt: String(Math.floor(Date.now() / 1000) + 3600),
        };
      if (method === 'getBatch')
        return {
          unit: encodeBytes32String('g'),
          supplier: seller,
          availableQuantity: '200000',
          status: '1',
          expiresAt: '2000000000',
        };
      if (method === 'getOrderEvidence') return [];
      if (method === 'getListing')
        return { metadataHash: `0x${'0'.repeat(64)}`, encryptedCid: '', archived: false };
      if (method === 'getInventory')
        return { available: '0', reserved: '0', damaged: '0', rejected: '0' };
      if (method === 'locationDetailsHash') return ZeroHash;
      if (method === 'locationDetailsCid') return '';
      if (method === 'getMedia' || method === 'getCompanyBranding')
        return { contentHash: ZeroHash, encryptedCid: '', updatedAt: '0' };
      if (method === 'locationTracked') return false;
      if (method === 'productionLocation') return id('factory');
      if (method === 'requestDecision')
        return {
          status: '0',
          detailsHash: `0x${'0'.repeat(64)}`,
          encryptedCid: '',
          recordedAt: '0',
        };
      if (method === 'requestOnly') return true;
      if (method === 'requestedBatch') return batchId;
      if (method === 'approvedReceivedQuantity') return '0';
      if (method === 'supplierManagementPolicy') return 2;
      if (method === 'listingManagementPolicy') return 1;
      if (method === 'isUsable') return true;
      if (method === 'isTransferable') return true;
      if (method === 'hasPermission') return true;
      if (method === 'isAuthorized' || method === 'isValidTraceabilitySource') return true;
      throw new Error(`Unexpected ${method}`);
    }),
    prepare: vi
      .fn()
      .mockResolvedValue({ chainId: 31337, to: seller, data: '0x1234', value: '0x0' }),
  };
  const service = new OrdersService(
    auth as unknown as AuthService,
    gateway as unknown as OrdersGateway,
    store as unknown as CredentialContentStore,
    repository as unknown as ProductionFlowRepository,
    undefined,
    undefined,
    {
      resolve: vi.fn(async (walletAddress: string) => ({
        active: true,
        applicationId: id(`application:${walletAddress.toLowerCase()}`),
        companyName:
          walletAddress.toLowerCase() === seller.toLowerCase()
            ? 'Verified Supplier'
            : 'Verified Buyer',
        role: walletAddress.toLowerCase() === seller.toLowerCase() ? CompanyRole.SUPPLIER : role,
        walletAddress,
      })),
      resolveMany: vi.fn(async (wallets: string[]) =>
        wallets.map((walletAddress) => ({
          active: true as const,
          applicationId: id(`application:${walletAddress.toLowerCase()}`),
          companyName:
            walletAddress.toLowerCase() === seller.toLowerCase()
              ? 'Verified Supplier'
              : 'Verified Buyer',
          role: walletAddress.toLowerCase() === seller.toLowerCase() ? CompanyRole.SUPPLIER : role,
          walletAddress,
        })),
      ),
      list: vi.fn(async () => []),
    } as unknown as StakeholderDirectory,
    undefined,
    applicationLogos,
  );
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.use(
    '/api/orders',
    createOrdersRouter(() => service, 'session'),
  );
  return { app, gateway, service, store, repository, auth };
}
/** Serves each upload back by its CID, as IPFS does. */
function remoteUploads(f: ReturnType<typeof fixture>) {
  const uploads = new Map<string, string>();
  f.store.encryptAndStore.mockImplementation(async (text) => {
    const cid = uploads.size ? `encrypted-cid-${uploads.size}` : 'encrypted-cid';
    uploads.set(cid, text);
    return { cid, payload: { ciphertext: text } };
  });
  Object.assign(f.store, {
    retrieveAndDecrypt: vi.fn(async (cid: string) => uploads.get(cid)),
  });
}
describe('Supplier inventory read scope', () => {
  it('serves an approved company logo from the encrypted application source without a local media record', async () => {
    const remoteLogo = {
      bytes: Buffer.from('remote approved logo'),
      contentHash: id('remote approved logo'),
      fileName: 'company-logo.png',
      mimeType: 'image/png',
    };
    const read = vi.fn(async () => remoteLogo);
    const f = fixture(seller, true, CompanyRole.SUPPLIER, { read });

    const branding = await request(f.app).get('/api/orders/branding/me').expect(200);
    expect(branding.body.branding.logoPath).toBe(`/branding/${seller}/logo`);
    const media = await request(f.app).get(`/api/orders/branding/${seller}/logo`).expect(200);
    expect(media.body).toEqual(remoteLogo.bytes);
    expect(read).toHaveBeenCalledWith(id(`application:${seller.toLowerCase()}`), seller);
  });

  it('returns service-unavailable for a failed authorization read on inventory and branding', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    f.auth.getSession.mockResolvedValue({
      authenticated: true,
      authorizationReady: false,
      authorizationStatus: 'UNAVAILABLE',
      address: seller,
    } as any);
    for (const path of [
      '/api/orders',
      '/api/orders?scope=supplier-inventory',
      '/api/orders/branding/me',
    ]) {
      const response = await request(f.app).get(path).expect(503);
      expect(response.body.error.code).toBe('BLOCKCHAIN_AUTHORIZATION_UNAVAILABLE');
    }
    expect(f.gateway.events).not.toHaveBeenCalled();
  });
  function inventory() {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    const events = f.gateway.events.getMockImplementation()!;
    f.gateway.events.mockImplementation(async (contract, name) => {
      const records = await events(contract, name);
      return records.map((entry) => ({ ...entry, seller }));
    });
    return f;
  }
  it('preserves own inventory and remaining-stock calculations with fewer reads', async () => {
    const full = inventory();
    const scoped = inventory();
    const expected = await full.service.state('session');
    const actual = await scoped.service.state('session', 'supplier-inventory');
    expect(actual.supplierStock).toEqual(expected.supplierStock);
    expect(actual.catalogue.map((item) => item.itemId)).toEqual(
      expected.catalogue.map((item) => item.itemId),
    );
    expect(scoped.gateway.read.mock.calls.length).toBeLessThan(full.gateway.read.mock.calls.length);
    expect(
      scoped.gateway.events.mock.calls.some(([, event]) =>
        [
          'ProductCreated',
          'ShipmentDispatched',
          'LocationRegistered',
          'OrderTransferLinked',
        ].includes(event),
      ),
    ).toBe(false);
  });
  it('rejects other roles and unauthenticated callers', async () => {
    await request(fixture(buyer).app).get('/api/orders?scope=supplier-inventory').expect(403);
    await request(fixture(seller, false, CompanyRole.SUPPLIER).app)
      .get('/api/orders?scope=supplier-inventory')
      .expect(403);
  });
  it('skips foreign listings and orders before loading their details', async () => {
    const f = inventory();
    f.gateway.events.mockImplementation(async (_contract, event) =>
      event === 'ItemListed'
        ? [{ itemId: id('foreign-item'), batchId, seller: outsider }]
        : event === 'OrderRequested'
          ? [{ orderId: id('foreign-order'), seller: outsider }]
          : [],
    );
    const result = await f.service.state('session', 'supplier-inventory');
    expect(result.catalogue).toEqual([]);
    expect(
      f.gateway.read.mock.calls.some(([, method]) => ['getItem', 'getOrder'].includes(method)),
    ).toBe(false);
  });
  it('validates the scope parameter', async () => {
    await request(inventory().app).get('/api/orders?scope=invalid').expect(400);
  });
});

describe('order API and private metadata', () => {
  function remoteProduct(failure?: 'missing' | 'tampered' | 'wrong-batch') {
    const nowSec = Math.floor(Date.now() / 1000);
    const f = fixture(buyer, true, CompanyRole.RETAILER);
    const events = f.gateway.events.getMockImplementation()!;
    f.gateway.events.mockImplementation(async (contract, event) =>
      event === 'ProductCreated' ? [{ batchId, manufacturer: seller }] : events(contract, event),
    );
    const serialized = JSON.stringify({
      batchReference: failure === 'wrong-batch' ? 'another-batch' : 'batch',
      productName: 'Recovered product name',
      privateMetadata: 'CONFIDENTIAL-NOTES',
    });
    const hash = `0x${createHash('sha256').update(serialized).digest('hex')}`;
    const read = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method, args) => {
      if (method === 'getItem')
        return { seller, kind: 2, unit: encodeBytes32String('each'), active: true };
      if (method === 'productionRecordedAt') return 1;
      if (method === 'productionLocation') return id('factory');
      if (method === 'getIngredientLinks') return [];
      if (method === 'locationTracked') return false;
      if (method === 'getInventory')
        return { available: '0', reserved: '0', damaged: '0', rejected: '0' };
      if (method === 'getProduct')
        return {
          manufacturer: seller,
          metadataHash: hash,
          publicCid: 'shared-product-cid',
          totalQuantity: '123',
          unit: encodeBytes32String('each'),
          status: 1,
          producedAt: 1,
          expiresAt: 2000000000,
        };
      if (method === 'isTransferable') return true;
      return read(contract, method, args);
    });
    const retrieveAndDecrypt = vi.fn(async () => {
      if (failure === 'missing') throw new Error('Unavailable encrypted content');
      return failure === 'tampered' ? serialized.replace('Recovered', 'Altered') : serialized;
    });
    Object.assign(f.store, { retrieveAndDecrypt });
    return { ...f, retrieveAndDecrypt };
  }
  it('recovers product names from the authoritative CID without a local product journal', async () => {
    const f = remoteProduct();
    const state = await f.service.state('session');
    expect(state.catalogue[0].name).toBe('Recovered product name');
    expect(f.retrieveAndDecrypt).toHaveBeenCalledWith('shared-product-cid');
    expect(JSON.stringify(state)).not.toContain('CONFIDENTIAL-NOTES');
    expect(f.repository.savePrivate).not.toHaveBeenCalled();
    expect(f.gateway.prepare).not.toHaveBeenCalled();
  });
  it.each([
    ['missing', 'PRODUCT_METADATA_UNAVAILABLE'],
    ['tampered', 'PRODUCT_METADATA_INTEGRITY_MISMATCH'],
    ['wrong-batch', 'PRODUCT_METADATA_BINDING_MISMATCH'],
  ] as const)(
    'does not hide failed product metadata as an unavailable name: %s',
    async (failure, code) => {
      await expect(remoteProduct(failure).service.state('session')).rejects.toMatchObject({ code });
    },
  );
  it('returns a controlled 503 when event providers are unavailable', async () => {
    const f = fixture();
    f.gateway.events.mockRejectedValue(new Error('RPC failure'));
    const response = await request(f.app).get('/api/orders').expect(503);
    expect(response.body.error).toEqual({
      code: 'ORDER_SERVICE_UNAVAILABLE',
      message:
        'Orders could not be loaded. Retry or ask the API operator to check the order service.',
    });
    expect(JSON.stringify(response.body)).not.toContain('RPC failure');
  });
  function remoteIngredient(
    options: {
      missing?: boolean;
      wrongKey?: boolean;
      tampered?: boolean;
      wrongBatch?: boolean;
      wrongSupplier?: boolean;
    } = {},
  ) {
    const deviceB = fixture();
    const events = deviceB.gateway.events.getMockImplementation()!;
    deviceB.gateway.events.mockImplementation(async (c, n) =>
      n === 'IngredientBatchRegistered'
        ? [{ batchId, supplier: seller }]
        : n === 'ItemListed'
          ? []
          : events(c, n),
    );
    const metadata = {
      batchId: options.wrongBatch ? 'another batch' : 'batch',
      supplierWallet: options.wrongSupplier ? outsider : seller,
      ingredientName: 'Remote cocoa',
      category: 'Cocoa',
      price: '12.50',
      currency: 'MYR',
      internalQualityRemarks: 'PRIVATE-CLAIM',
    };
    const metadataHash = `0x${createHash('sha256').update(JSON.stringify(metadata)).digest('hex')}`;
    const serialized = JSON.stringify({
      metadata: options.tampered ? { ...metadata, ingredientName: 'Altered' } : metadata,
      sdJwt: 'PRIVATE-CREDENTIAL',
    });
    // Device A pins encrypted content; Device B has only chain facts and shared ciphertext.
    const key = Buffer.alloc(32, 1),
      iv = Buffer.alloc(12, 2);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(serialized), cipher.final()]);
    const envelope = {
      algorithm: 'aes-256-gcm' as const,
      version: 1 as const,
      iv: iv.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
    const decryptor = new IpfsEncryptedCredentialStore(
      options.wrongKey ? Buffer.alloc(32, 3) : key,
      'https://unused.test',
      'synthetic',
    );
    const retrieveAndDecrypt = vi.fn(async () => {
      if (options.missing) throw new Error('Content unavailable');
      return decryptor.decrypt(envelope);
    });
    Object.assign(deviceB.store, { retrieveAndDecrypt });
    const read = deviceB.gateway.read.getMockImplementation()!;
    deviceB.gateway.read.mockImplementation(async (c, m, args) =>
      m === 'getBatch'
        ? { ...(await read(c, m, args)), metadataHash, encryptedCid: 'shared-ingredient-cid' }
        : read(c, m, args),
    );
    return { ...deviceB, retrieveAndDecrypt };
  }

  it('recovers the Manufacturer catalogue from encrypted chain-referenced metadata with an empty journal', async () => {
    const deviceB = remoteIngredient();
    const state = await deviceB.service.state('session');
    expect(state.catalogue[0]).toMatchObject({
      name: 'Remote cocoa',
      category: 'Cocoa',
      price: '12.50',
      currency: 'MYR',
    });
    expect(JSON.stringify(state)).not.toContain('PRIVATE');
    expect(deviceB.retrieveAndDecrypt).toHaveBeenCalledWith('shared-ingredient-cid');
    expect(deviceB.repository.savePrivate).not.toHaveBeenCalled();
    expect(deviceB.gateway.prepare).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    'recovers confirmed listing overrides and checks their deployment binding (foreign=%s)',
    async (foreign) => {
      const f = remoteIngredient();
      const retrieve = f.retrieveAndDecrypt.getMockImplementation()!;
      const listing = JSON.stringify({
        name: 'Supplier listing name',
        category: 'Updated category',
        price: '15.00',
        currency: 'MYR',
        tracechainBinding: {
          version: 1,
          chainId: foreign ? 1 : 31337,
          contractAddress: seller,
          owner: seller,
          recordId: id(`ingredient-listing:${batchId.toLowerCase()}`),
        },
      });
      f.retrieveAndDecrypt.mockImplementation(async (cid) =>
        cid === 'listing-cid' ? listing : retrieve(cid),
      );
      const read = f.gateway.read.getMockImplementation()!;
      f.gateway.read.mockImplementation(async (c, m, args) =>
        m === 'getListing'
          ? {
              metadataHash: `0x${createHash('sha256').update(listing).digest('hex')}`,
              encryptedCid: 'listing-cid',
              archived: false,
            }
          : read(c, m, args),
      );
      if (foreign)
        await expect(f.service.state('session')).rejects.toMatchObject({
          code: 'ENCRYPTED_RECORD_BINDING_MISMATCH',
        });
      else
        expect((await f.service.state('session')).catalogue[0]).toMatchObject({
          name: 'Supplier listing name',
          price: '15.00',
          credentialName: 'Remote cocoa',
        });
      expect(f.repository.savePrivate).not.toHaveBeenCalled();
    },
  );
  it.each([
    [{ missing: true }, 'INGREDIENT_METADATA_UNAVAILABLE'],
    [{ wrongKey: true }, 'INGREDIENT_METADATA_UNAVAILABLE'],
    [{ tampered: true }, 'INGREDIENT_METADATA_INTEGRITY_MISMATCH'],
    [{ wrongBatch: true }, 'INGREDIENT_METADATA_BINDING_MISMATCH'],
    [{ wrongSupplier: true }, 'INGREDIENT_METADATA_BINDING_MISMATCH'],
  ])('fails closed for remote ingredient content %j', async (options, code) => {
    await expect(remoteIngredient(options).service.state('session')).rejects.toMatchObject({
      code,
    });
  });

  it('publishes real product availability, recorded origin and traceability status to Retailers', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const f = fixture(buyer, true, CompanyRole.RETAILER);
    const metadata = JSON.stringify({
      batchReference: 'batch',
      origin: 'Malaysia',
      productName: 'Dark chocolate bar',
    });
    const metadataHash = `0x${createHash('sha256').update(metadata).digest('hex')}`;
    await f.repository.savePrivate('products', {
      cid: 'product-cid',
      contentHash: metadataHash,
      id: batchId,
      owner: seller,
      payload: { ciphertext: metadata },
    });
    Object.assign(f.store, { retrieveAndDecrypt: vi.fn(async () => metadata) });
    const previousRead = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method) => {
      if (method === 'getItem')
        return {
          seller,
          kind: '2',
          unit: encodeBytes32String('each'),
          active: true,
        };
      if (method === 'getProduct')
        return {
          manufacturer: seller,
          metadataHash,
          publicCid: 'product-cid',
          totalQuantity: '123',
          unit: encodeBytes32String('each'),
          status: '1',
          expiresAt: '2000000000',
          producedAt: '1900000000',
        };
      if (method === 'getInventory')
        return { available: '40', reserved: '2', damaged: '0', rejected: '0' };
      if (method === 'locationTracked') return true;
      if (method === 'productionLocation') return id('factory');
      if (method === 'productionRecordedAt') return '1900000010';
      if (method === 'getIngredientLinks') return [];
      if (method === 'isTransferable') return true;
      return previousRead(contract, method);
    });
    const previousEvents = f.gateway.events.getMockImplementation()!;
    f.gateway.events.mockImplementation(async (contract, name) => {
      if (name === 'ProductCreated') return [{ batchId, manufacturer: seller }];
      if (name === 'InventoryInitialized') return [{ productBatchId: batchId }];
      return previousEvents(contract, name);
    });

    const response = await request(f.app).get('/api/orders').expect(200);
    expect(response.body.catalogue[0]).toMatchObject({
      countryOfOrigin: 'Malaysia',
      credentialLabel: 'Linked credentials active',
      credentialStatus: 1,
      name: 'Dark chocolate bar',
      batchDetails: [expect.objectContaining({ manufacturerAvailable: '40' })],
    });
    expect(response.body.catalogue[0].batchDetails[0].manufacturerAvailable).not.toBe('123');
  });

  function deliveryFixture(actor = seller, role = CompanyRole.SUPPLIER, stage = 1) {
    const f = fixture(actor, true, role),
      read = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method, args) => {
      if (method === 'ingredientDeliveryPolicy') return 1;
      if (method === 'get')
        return {
          stage,
          distributor: outsider,
          assignmentDeadline: Math.floor(Date.now() / 1000) + 3600,
          reservedQuantity: '10',
          pickedUpAt: 1,
        };
      if (method === 'requestedBatch') return batchId;
      if (method === 'approvedReceivedQuantity') return '0';
      if (method === 'requestDecision')
        return { ...(await read(contract, method, args)), status: 1, recordedAt: 1 };
      if (method === 'locationOwner') return buyer;
      return read(contract, method, args);
    });
    return f;
  }
  it('includes demand-adjusted stock only for the authenticated Supplier', async () => {
    const supplier = fixture(seller, true, CompanyRole.SUPPLIER);
    const response = await request(supplier.app).get('/api/orders');
    expect(response.status).toBe(200);
    expect(response.body.supplierStock).toEqual([
      expect.objectContaining({
        batchId,
        availableQuantity: '200000',
        pendingQuantity: '100000',
        remainingAfterRequests: '100000',
      }),
    ]);
    const manufacturer = fixture();
    const buyerResponse = await request(manufacturer.app).get('/api/orders');
    expect(buyerResponse.status).toBe(200);
    expect(buyerResponse.body).not.toHaveProperty('supplierStock');
  });
  it('rejects the retired direct receipt action at the HTTP boundary', async () => {
    const f = fixture();
    const response = await request(f.app)
      .post('/api/orders/prepare')
      .send({
        action: 'approved-receipt',
        operationId,
        orderId,
        quantity: '1',
        location: id('factory'),
        occurredAt: 1,
      });
    expect(response.status).toBe(400);
    expect(f.gateway.prepare).not.toHaveBeenCalled();
  });
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  it('stores and serves an authorized Supplier image without exposing storage references', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    remoteUploads(f);
    const uploaded = await request(f.app)
      .post(`/api/orders/catalogue/ingredients/${batchId}/image`)
      .send({ data: png, fileName: 'cocoa.png', mimeType: 'image/png' })
      .expect(200);
    expect(uploaded.body.image).toMatchObject({
      mimeType: 'image/png',
      path: `/catalogue/ingredients/${batchId}/image`,
      supplierProvided: true,
      width: 1,
      height: 1,
    });
    expect(JSON.stringify(uploaded.body)).not.toContain('encrypted-cid');
    expect(uploaded.body.state).toBe('TRANSACTION_REQUIRED');
    const mediaArgs = f.gateway.prepare.mock.calls.at(-1)?.[3] as string[];
    const ingredientRead = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method, args) =>
      method === 'getMedia'
        ? { contentHash: mediaArgs[1], encryptedCid: mediaArgs[2], updatedAt: '1' }
        : ingredientRead(contract, method, args),
    );
    const image = await request(f.app)
      .get(`/api/orders/catalogue/ingredients/${batchId}/image`)
      .expect(200)
      .expect('Content-Type', 'image/png');
    expect(image.headers['x-content-type-options']).toBe('nosniff');
    expect(image.body).toEqual(Buffer.from(png, 'base64'));
    expect(image.headers['cache-control']).toBe('private, no-cache, must-revalidate');
    expect(image.headers.vary).toContain('Cookie');
    await request(f.app)
      .get(`/api/orders/catalogue/ingredients/${batchId}/image`)
      .set('If-None-Match', image.headers.etag)
      .expect(304);
    f.auth.getSession.mockResolvedValue({ authenticated: false });
    await request(f.app)
      .get(`/api/orders/catalogue/ingredients/${batchId}/image`)
      .set('If-None-Match', image.headers.etag)
      .expect(403);
  });

  it('serves a confirmed ingredient image from IPFS despite a corrupt local media journal', async () => {
    const deviceA = fixture(seller, true, CompanyRole.SUPPLIER);
    await request(deviceA.app)
      .post(`/api/orders/catalogue/ingredients/${batchId}/image`)
      .send({ data: png, fileName: 'cocoa.png', mimeType: 'image/png' })
      .expect(200);
    const mediaArgs = deviceA.gateway.prepare.mock.calls.at(-1)?.[3] as string[];
    const serialized = deviceA.store.encryptAndStore.mock.calls.at(-1)?.[0] as string;
    const deviceB = fixture(buyer, true, CompanyRole.MANUFACTURER);
    const retrieveAndDecrypt = vi.fn(async (cid: string) => {
      if (cid !== mediaArgs[2]) throw new Error('IPFS object unavailable');
      return serialized;
    });
    Object.assign(deviceB.store, { retrieveAndDecrypt });
    deviceB.repository.findPrivate.mockRejectedValue(new SyntaxError('Corrupt local journal'));
    const read = deviceB.gateway.read.getMockImplementation()!;
    deviceB.gateway.read.mockImplementation(async (contract, method, args) =>
      method === 'getMedia'
        ? { contentHash: mediaArgs[1], encryptedCid: mediaArgs[2], updatedAt: '1' }
        : read(contract, method, args),
    );

    const image = await request(deviceB.app)
      .get(`/api/orders/catalogue/ingredients/${batchId}/image`)
      .expect(200)
      .expect('Content-Type', 'image/png');

    expect(image.body).toEqual(Buffer.from(png, 'base64'));
    expect(retrieveAndDecrypt).toHaveBeenCalledWith(mediaArgs[2]);
    expect(deviceB.repository.findPrivate).not.toHaveBeenCalled();
    expect(deviceB.repository.savePrivate).not.toHaveBeenCalled();
    expect(deviceB.gateway.prepare).not.toHaveBeenCalled();
    retrieveAndDecrypt.mockRejectedValueOnce(new Error('Encrypted image unavailable'));
    const unavailable = await request(deviceB.app)
      .get(`/api/orders/catalogue/ingredients/${batchId}/image`)
      .expect(503);
    expect(unavailable.body.error.code).toBe('ENCRYPTED_RECORD_UNAVAILABLE');
    retrieveAndDecrypt.mockRejectedValueOnce(
      new CredentialRetrievalError(
        'IPFS_RATE_LIMITED',
        'Content retrieval is temporarily limited by the storage provider. Retry after the cooldown.',
        429,
        60_000,
      ),
    );
    const limited = await request(deviceB.app)
      .get(`/api/orders/catalogue/ingredients/${batchId}/image`)
      .expect(503);
    expect(limited.body.error.message).toContain('Retry after the cooldown');
    retrieveAndDecrypt.mockResolvedValueOnce(serialized.replace('image/png', 'image/jpeg'));
    const altered = await request(deviceB.app)
      .get(`/api/orders/catalogue/ingredients/${batchId}/image`)
      .expect(409);
    expect(altered.body.error.code).toBe('ENCRYPTED_RECORD_INTEGRITY_MISMATCH');
    retrieveAndDecrypt.mockResolvedValueOnce('{invalid-json');
    const malformed = await request(deviceB.app)
      .get(`/api/orders/catalogue/ingredients/${batchId}/image`)
      .expect(409);
    expect(malformed.body.error.code).toBe('ENCRYPTED_RECORD_INTEGRITY_MISMATCH');
  });

  it('stores and serves an authorized Manufacturer product image without exposing storage references', async () => {
    const f = fixture(buyer, true, CompanyRole.MANUFACTURER);
    remoteUploads(f);
    const read = f.gateway.read.getMockImplementation()!;
    const events = f.gateway.events.getMockImplementation()!;
    const productBatchId = id('PRODUCT-001');
    const location = id('manufacturer-factory');
    const metadata = JSON.stringify({
      batchReference: 'PRODUCT-001',
      category: 'Confectionery',
      description: 'Manufacturer-provided public catalogue copy.',
      price: '12.00',
      currency: 'MYR',
      productName: 'Finished Chocolate',
      productionLocation: location,
      productionLocationName: 'Shah Alam Chocolate Plant',
    });
    const metadataHash = `0x${createHash('sha256').update(metadata).digest('hex')}`;
    await f.store.encryptAndStore(metadata);
    f.gateway.read.mockImplementation(async (contract, method, args) =>
      method === 'getProduct'
        ? {
            manufacturer: buyer,
            status: 1,
            metadataHash,
            publicCid: 'encrypted-cid',
            totalQuantity: '123',
            unit: encodeBytes32String('each'),
            producedAt: 1_790_000_000,
            expiresAt: 2_000_000_000,
          }
        : method === 'getIngredientLinks'
          ? []
          : method === 'productionLocation'
            ? location
            : method === 'productionRecordedAt'
              ? 1_790_000_100
              : read(contract, method, args),
    );
    f.gateway.events.mockImplementation(async (contract, name) =>
      name === 'ProductCreated'
        ? [{ productBatchId, manufacturer: buyer, blockNumber: 50 }]
        : events(contract, name),
    );
    await f.repository.savePrivate('products', {
      cid: 'encrypted-cid',
      contentHash: metadataHash,
      id: productBatchId,
      owner: buyer,
      payload: { ciphertext: metadata },
    });
    const uploaded = await request(f.app)
      .post(`/api/orders/catalogue/products/${productBatchId}/image`)
      .send({ data: png, fileName: 'finished-product.png', mimeType: 'image/png' })
      .expect(200);
    expect(uploaded.body.image).toMatchObject({
      height: 1,
      manufacturerProvided: true,
      mimeType: 'image/png',
      path: `/catalogue/products/${productBatchId}/image`,
      width: 1,
    });
    expect(JSON.stringify(uploaded.body)).not.toContain('encrypted-cid');
    expect(uploaded.body.state).toBe('TRANSACTION_REQUIRED');
    const mediaArgs = f.gateway.prepare.mock.calls.at(-1)?.[3] as string[];
    const productRead = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method, args) =>
      method === 'getMedia'
        ? { contentHash: mediaArgs[1], encryptedCid: mediaArgs[2], updatedAt: '1' }
        : productRead(contract, method, args),
    );
    const image = await request(f.app)
      .get(`/api/orders/catalogue/products/${productBatchId}/image`)
      .expect(200)
      .expect('Content-Type', 'image/png');
    expect(image.body).toEqual(Buffer.from(png, 'base64'));
    const state = await f.service.state('session');
    const product = state.catalogue.find((entry) => Number(entry.kind) === 2);
    expect(product, JSON.stringify(state.catalogue, null, 2)).toMatchObject({
      batchReference: 'PRODUCT-001',
      category: 'Confectionery',
      description: 'Manufacturer-provided public catalogue copy.',
      imagePath: `/catalogue/products/${productBatchId}/image`,
      name: 'Finished Chocolate',
      price: '12.00',
      currency: 'MYR',
      productionLocation: location,
      productionLocationName: 'Shah Alam Chocolate Plant',
    });
    expect(JSON.stringify(product)).not.toContain(png);
    expect(JSON.stringify(product)).not.toContain('ciphertext');
    await request(f.app)
      .post(`/api/orders/catalogue/products/${productBatchId}/presentation`)
      .send({
        expectedHash: mediaArgs[1],
        description: 'Updated public product listing.',
        category: 'Confectionery',
        price: '13.50',
        currency: 'MYR',
      })
      .expect(200);
    const updatedArgs = f.gateway.prepare.mock.calls.at(-1)![3] as string[];
    const previous = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method, args) =>
      method === 'getMedia'
        ? { contentHash: updatedArgs[1], encryptedCid: updatedArgs[2] }
        : previous(contract, method, args),
    );
    const refreshed = await f.service.state('session');
    const updated = refreshed.catalogue.find((entry) => Number(entry.kind) === 2);
    expect(updated).toMatchObject({
      description: 'Updated public product listing.',
      price: '13.50',
      imagePath: `/catalogue/products/${productBatchId}/image`,
      name: 'Finished Chocolate',
      productionLocation: location,
    });
    expect(JSON.stringify(updated)).not.toContain(png);
    expect(f.gateway.prepare.mock.calls.at(-1)?.slice(1, 3)).toEqual(['products', 'updateMedia']);
  });

  it('rejects an oversized product image and a product image from another Manufacturer', async () => {
    const owner = fixture(buyer, true, CompanyRole.MANUFACTURER);
    const ownerRead = owner.gateway.read.getMockImplementation()!;
    owner.gateway.read.mockImplementation(async (contract, method, args) =>
      method === 'getProduct'
        ? { manufacturer: buyer, status: 1 }
        : ownerRead(contract, method, args),
    );
    const oversized = Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64');
    const invalid = await request(owner.app)
      .post(`/api/orders/catalogue/products/${batchId}/image`)
      .send({ data: oversized, fileName: 'large.png', mimeType: 'image/png' })
      .expect(400);
    expect(invalid.body.error.code).toBe('IMAGE_TOO_LARGE');

    const other = fixture(seller, true, CompanyRole.MANUFACTURER);
    const otherRead = other.gateway.read.getMockImplementation()!;
    other.gateway.read.mockImplementation(async (contract, method, args) =>
      method === 'getProduct'
        ? { manufacturer: buyer, status: 1 }
        : otherRead(contract, method, args),
    );
    await request(other.app)
      .post(`/api/orders/catalogue/products/${batchId}/image`)
      .send({ data: png, fileName: 'product.png', mimeType: 'image/png' })
      .expect(403);
    expect(other.store.encryptAndStore).not.toHaveBeenCalled();
  });

  it('rejects oversized, unsupported, mismatched and corrupt catalogue images', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    const oversized = Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64');
    const cases = [
      {
        body: { data: oversized, fileName: 'large.png', mimeType: 'image/png' },
        code: 'IMAGE_TOO_LARGE',
      },
      {
        body: { data: png, fileName: 'image.svg', mimeType: 'image/svg+xml' },
        code: 'INVALID_REQUEST',
      },
      {
        body: { data: png, fileName: 'image.jpg', mimeType: 'image/png' },
        code: 'IMAGE_TYPE_MISMATCH',
      },
      {
        body: {
          data: Buffer.from('not an image').toString('base64'),
          fileName: 'image.png',
          mimeType: 'image/png',
        },
        code: 'IMAGE_INVALID',
      },
    ];
    for (const entry of cases) {
      const response = await request(f.app)
        .post(`/api/orders/catalogue/ingredients/${batchId}/image`)
        .send(entry.body)
        .expect(400);
      expect(response.body.error.code).toBe(entry.code);
    }
  });

  it('rejects cross-Supplier image updates and cross-company logo updates', async () => {
    const otherSupplier = fixture(outsider, true, CompanyRole.SUPPLIER);
    await request(otherSupplier.app)
      .post(`/api/orders/catalogue/ingredients/${batchId}/image`)
      .send({ data: png, fileName: 'ingredient.png', mimeType: 'image/png' })
      .expect(403);
    expect(otherSupplier.store.encryptAndStore).not.toHaveBeenCalled();

    const company = fixture(buyer, true, CompanyRole.MANUFACTURER);
    await request(company.app)
      .post(`/api/orders/branding/${seller}/logo`)
      .send({ data: png, fileName: 'logo.png', mimeType: 'image/png' })
      .expect(403);
    await request(company.app)
      .post(`/api/orders/branding/${buyer}/logo`)
      .send({ data: png, fileName: 'logo.png', mimeType: 'image/png', wallet: seller })
      .expect(400);
    expect(company.store.encryptAndStore).not.toHaveBeenCalled();
  });

  it('returns only whitelisted catalogue media and verified company presentation fields', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    remoteUploads(f);
    await request(f.app)
      .post(`/api/orders/catalogue/ingredients/${batchId}/image`)
      .send({ data: png, fileName: 'ingredient.png', mimeType: 'image/png' })
      .expect(200);
    await request(f.app)
      .post(`/api/orders/branding/${seller}/logo`)
      .send({ data: png, fileName: 'logo.png', mimeType: 'image/png' })
      .expect(200);
    const ingredientMediaArgs = f.gateway.prepare.mock.calls[0]?.[3] as string[];
    const companyMediaArgs = f.gateway.prepare.mock.calls[1]?.[3] as string[];
    const mediaRead = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method, args) =>
      method === 'getMedia'
        ? {
            contentHash: ingredientMediaArgs[1],
            encryptedCid: ingredientMediaArgs[2],
            updatedAt: '1',
          }
        : method === 'getCompanyBranding' && args?.[0] === seller
          ? {
              contentHash: companyMediaArgs[1],
              encryptedCid: companyMediaArgs[2],
              updatedAt: '1',
            }
          : mediaRead(contract, method, args),
    );
    const uploadsBeforeConfirmedRetry = f.store.encryptAndStore.mock.calls.length;
    expect(
      (
        await request(f.app)
          .post(`/api/orders/branding/${seller}/logo`)
          .send({ data: png, fileName: 'logo.png', mimeType: 'image/png' })
          .expect(200)
      ).body.state,
    ).toBe('COMPLETE');
    expect(f.store.encryptAndStore).toHaveBeenCalledTimes(uploadsBeforeConfirmedRetry);
    const events = f.gateway.events.getMockImplementation()!;
    f.gateway.events.mockImplementation(async (contract, name) =>
      name === 'IngredientBatchRegistered'
        ? [{ batchId, supplier: seller, blockNumber: 42 }]
        : events(contract, name),
    );
    const response = await request(f.app).get('/api/orders');
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.catalogue[0]).toMatchObject({
      imagePath: `/catalogue/ingredients/${batchId}/image`,
      sellerLogoPath: `/branding/${seller}/logo`,
      sellerName: 'Verified Supplier',
      sellerRole: CompanyRole.SUPPLIER,
    });
    const serialized = JSON.stringify(response.body.catalogue);
    expect(serialized).not.toContain(png);
    expect(serialized).not.toContain('encrypted-cid');
    expect(serialized).not.toContain('ciphertext');
  });
  it('prepares a version-checked listing edit and reads only the hash-matched public fields', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    remoteUploads(f);
    await request(f.app)
      .post('/api/orders/prepare')
      .send({
        action: 'ingredient-update',
        operationId,
        batchId,
        expectedHash: `0x${'0'.repeat(64)}`,
        name: 'Supplier listing name',
        category: 'cocoa',
        description: 'Business description',
        price: '14.50',
        currency: 'MYR',
      })
      .expect(200);
    const args = f.gateway.prepare.mock.calls[0][3] as any[];
    expect(f.gateway.prepare).toHaveBeenCalledWith(seller, 'ingredients', 'updateListing', [
      batchId,
      `0x${'0'.repeat(64)}`,
      expect.any(String),
      'encrypted-cid',
    ]);
    const read = f.gateway.read.getMockImplementation()!,
      events = f.gateway.events.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method) =>
      method === 'getListing'
        ? { metadataHash: args[2], encryptedCid: args[3], archived: false }
        : read(contract, method),
    );
    f.gateway.events.mockImplementation(async (contract, name) =>
      name === 'IngredientBatchRegistered'
        ? [{ batchId, supplier: seller }]
        : events(contract, name),
    );
    const result = await f.service.state('session');
    expect(result.catalogue[0]).toMatchObject({
      name: 'Supplier listing name',
      price: '14.50',
      currency: 'MYR',
      nameSource: 'Supplier listing metadata',
    });
    expect(result.catalogue[0].batchDetails[0].supplierAvailable).toBe('200000');
    const stale = await request(f.app)
      .post('/api/orders/prepare')
      .send({
        action: 'ingredient-update',
        operationId,
        batchId,
        expectedHash: `0x${'0'.repeat(64)}`,
        name: 'Stale edit',
        category: 'cocoa',
        description: '',
        currency: 'MYR',
      })
      .expect(409);
    expect(stale.body.error.code).toBe('INGREDIENT_LISTING_CHANGED');
  });
  it('restricts edits and archive/restore to the owner and effective permission', async () => {
    const other = fixture(outsider, true, CompanyRole.SUPPLIER);
    await request(other.app)
      .post('/api/orders/prepare')
      .send({ action: 'ingredient-archive', operationId, batchId, archived: true })
      .expect(403);
    expect(other.gateway.prepare).not.toHaveBeenCalled();
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    for (const archived of [true, false]) {
      await request(f.app)
        .post('/api/orders/prepare')
        .send({ action: 'ingredient-archive', operationId, batchId, archived })
        .expect(200);
      expect(f.gateway.prepare).toHaveBeenLastCalledWith(seller, 'ingredients', 'setArchived', [
        batchId,
        archived,
      ]);
    }
    expect(f.store.encryptAndStore).not.toHaveBeenCalled();
    const read = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (c, m) => (m === 'hasPermission' ? false : read(c, m)));
    await request(f.app)
      .post('/api/orders/prepare')
      .send({ action: 'ingredient-archive', operationId, batchId, archived: true })
      .expect(403);
  });
  it('records decisions only for an open seller-owned request and prevents repeated decisions', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    remoteUploads(f);
    const response = await request(f.app)
      .post('/api/orders/prepare')
      .send({
        action: 'decide-request',
        operationId,
        orderId,
        decision: 1,
        reason: 'Can supply this quantity',
      })
      .expect(200);
    expect(f.gateway.prepare).toHaveBeenCalledWith(seller, 'orders', 'decideRequest', [
      orderId,
      1,
      expect.any(String),
      'encrypted-cid',
    ]);
    const args = f.gateway.prepare.mock.calls[0][3] as any[],
      read = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (c, m) =>
      m === 'requestDecision'
        ? { status: '1', detailsHash: args[2], encryptedCid: args[3], recordedAt: '1' }
        : read(c, m),
    );
    expect((await f.service.state('session')).orders[0].decision.reason).toBe(
      'Can supply this quantity',
    );
    const repeat = await request(f.app)
      .post('/api/orders/prepare')
      .send({
        action: 'decide-request',
        operationId,
        orderId,
        decision: 2,
        reason: 'Changed my mind',
      })
      .expect(409);
    expect(repeat.body.error.code).toBe('REQUEST_ALREADY_DECIDED');
    const buyerFixture = fixture();
    await request(buyerFixture.app)
      .post('/api/orders/prepare')
      .send({ action: 'decide-request', operationId, orderId, decision: 1, reason: 'Self approve' })
      .expect(404);
    expect(buyerFixture.gateway.prepare).not.toHaveBeenCalled();
    expect(response.body.resultId).toBeTruthy();
  });
  it('distinguishes an older listing deployment from an RPC outage', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER),
      read = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (c, m) => {
      if (m === 'listingManagementPolicy')
        throw Object.assign(new Error('missing'), { code: 'CALL_EXCEPTION', data: '0x' });
      return read(c, m);
    });
    const old = await request(f.app)
      .post('/api/orders/prepare')
      .send({ action: 'ingredient-archive', operationId, batchId, archived: true })
      .expect(409);
    expect(old.body.error.code).toBe('INGREDIENT_MANAGEMENT_UPGRADE_REQUIRED');
    f.gateway.read.mockImplementation(async (c, m) => {
      if (m === 'listingManagementPolicy') throw new Error('RPC unavailable');
      return read(c, m);
    });
    await request(f.app)
      .post('/api/orders/prepare')
      .send({ action: 'ingredient-archive', operationId, batchId, archived: true })
      .expect(503);
    expect(f.gateway.prepare).not.toHaveBeenCalled();
  });
  it('prepares a request-only interest without requiring or inventing a location', async () => {
    const f = fixture();
    const read = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method) =>
      ['requestOnlyPolicy', 'registeredRequestPolicy'].includes(method)
        ? 1
        : read(contract, method),
    );
    const response = await request(f.app)
      .post('/api/orders/prepare')
      .send({
        action: 'request',
        operationId,
        itemId,
        batchId,
        kind: 1,
        requestOnly: true,
        quantity: '12',
        unit: 'g',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        evidenceRequired: false,
        note: 'Interested in this ingredient',
      })
      .expect(200);
    expect(f.gateway.prepare).toHaveBeenCalledWith(buyer, 'orders', 'requestInterest', [
      response.body.resultId,
      1,
      batchId,
      '12',
      expect.any(Number),
      expect.any(String),
      'encrypted-cid',
    ]);
    expect(
      f.gateway.prepare.mock.calls.some(([, , method]) =>
        ['registerLocation', 'allocate', 'dispatch'].includes(method),
      ),
    ).toBe(false);
  });
  it('rejects request-only interest on an older deployment before preparing stock actions', async () => {
    const f = fixture();
    const read = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method) =>
      method === 'requestOnlyPolicy' ? 0 : read(contract, method),
    );
    const response = await request(f.app)
      .post('/api/orders/prepare')
      .send({
        action: 'request',
        operationId,
        itemId,
        batchId,
        kind: 1,
        requestOnly: true,
        quantity: '12',
        unit: 'g',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        evidenceRequired: false,
        note: '',
      })
      .expect(409);
    expect(response.body.error.code).toBe('REQUEST_ONLY_UPGRADE_REQUIRED');
    expect(f.gateway.prepare).not.toHaveBeenCalled();
    expect(f.store.encryptAndStore).not.toHaveBeenCalled();
  });
  it('discovers registered ingredients without publishing and exposes only the allowed business summary', async () => {
    const f = fixture();
    const fresh = id('reference');
    const metadata = {
      ingredientName: 'Registered item',
      category: 'ingredient',
      batchId: 'reference',
      supplierWallet: seller,
      price: '12.50',
      currency: 'MYR',
      exactSourceFacility: 'PRIVATE',
      internalQualityRemarks: 'PRIVATE',
    };
    const hash = `0x${createHash('sha256').update(JSON.stringify(metadata)).digest('hex')}`;
    const originalEvents = f.gateway.events.getMockImplementation()!;
    const originalRead = f.gateway.read.getMockImplementation()!;
    f.gateway.events.mockImplementation(async (contract, name) =>
      name === 'IngredientBatchRegistered'
        ? [{ batchId: fresh, supplier: seller }]
        : originalEvents(contract, name),
    );
    f.gateway.read.mockImplementation(async (contract, method) =>
      method === 'getBatch'
        ? {
            ...(await originalRead(contract, method)),
            supplier: seller,
            metadataHash: hash,
            encryptedCid: 'source-cid',
          }
        : originalRead(contract, method),
    );
    Object.assign(f.store, {
      retrieveAndDecrypt: vi.fn(async () =>
        JSON.stringify({ metadata, sdJwt: 'PRIVATE-CREDENTIAL' }),
      ),
    });
    const state = await f.service.state('session');
    const entry = state.catalogue.find((item) => item.registeredBatch);
    expect(entry).toMatchObject({
      name: 'Registered item',
      price: '12.50',
      currency: 'MYR',
      batches: [fresh],
    });
    expect(JSON.stringify(state)).not.toContain('PRIVATE');
    expect(f.gateway.prepare).not.toHaveBeenCalled();
  });
  it('prepares a direct registered batch request and reports an outdated deployed suite explicitly', async () => {
    const f = fixture();
    const read = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method) =>
      method === 'registeredRequestPolicy' ? 1 : read(contract, method),
    );
    const input = {
      action: 'request',
      operationId,
      itemId,
      batchId,
      kind: 1,
      quantity: '100',
      unit: 'g',
      location: id('receiving'),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      evidenceRequired: true,
      note: '',
    };
    await request(f.app).post('/api/orders/prepare').send(input).expect(200);
    expect(f.gateway.prepare).toHaveBeenCalledWith(
      buyer,
      'orders',
      'requestBatch',
      expect.arrayContaining([1, batchId, '100']),
    );
    f.gateway.prepare.mockClear();
    f.gateway.read.mockImplementation(async (contract, method) =>
      method === 'registeredRequestPolicy' ? 0 : read(contract, method),
    );
    const failed = await request(f.app).post('/api/orders/prepare').send(input).expect(409);
    expect(failed.body.error.code).toBe('REGISTERED_REQUEST_UPGRADE_REQUIRED');
    expect(f.gateway.prepare).not.toHaveBeenCalled();
  });
  it('validates informational price precision and currency on both registration forms', () => {
    const ingredient = {
      batchReference: 'price-test',
      category: 'ingredient',
      ingredientName: 'Name',
      certifications: [],
      origin: 'Origin',
      quantity: '10',
      unit: 'litre',
      productionDate: '2026-01-01',
      expiryDate: '2099-01-01',
      price: '12.50',
      currency: 'MYR',
    };
    const product = {
      batchReference: 'price-test',
      category: 'product',
      productName: 'Name',
      ingredientLinks: [{ batchId, quantity: '1' }],
      producedAt: '2026-01-01',
      expiresAt: '2099-01-01',
      quantity: '10',
      unit: 'each',
      price: '12.50',
      currency: 'MYR',
    };
    expect(ingredientBatchRequestSchema.safeParse(ingredient).success).toBe(true);
    expect(productRequestSchema.safeParse(product).success).toBe(true);
    for (const price of ['-1', '1.234', '1e3']) {
      expect(ingredientBatchRequestSchema.safeParse({ ...ingredient, price }).success).toBe(false);
      expect(productRequestSchema.safeParse({ ...product, price }).success).toBe(false);
    }
    expect(productRequestSchema.safeParse({ ...product, currency: 'my' }).success).toBe(false);
  });
  it.each([
    ['propose', { action: 'propose', operationId, orderId, batchId, location: id('loc') }],
    ['allocate', { action: 'allocate', operationId, orderId, quantity: '100' }],
    [
      'dispatch',
      {
        action: 'dispatch',
        operationId,
        orderId,
        quantity: '100',
        occurredAt: Math.floor(Date.now() / 1000) - 60,
        expectedAt: Math.floor(Date.now() / 1000) + 3600,
      },
    ],
    [
      'non-product receipt',
      {
        action: 'receipt',
        operationId,
        shipmentId: id('ship'),
        accepted: '10',
        damaged: '0',
        rejected: '0',
        missing: '0',
        occurredAt: Math.floor(Date.now() / 1000) - 60,
        product: false,
      },
    ],
    [
      'forward',
      {
        action: 'forward',
        operationId,
        shipmentId: id('ship'),
        quantity: '10',
        expectedAt: Math.floor(Date.now() / 1000) + 3600,
        occurredAt: Math.floor(Date.now() / 1000) - 60,
        fromLocation: id('from-loc'),
        toLocation: id('to-loc'),
      },
    ],
  ])('rejects retired %s action before preparing or uploading', async (_label, body) => {
    const { app, gateway, store } = fixture(seller, true, CompanyRole.SUPPLIER);
    await request(app).post('/api/orders/prepare').send(body).expect(400);
    expect(gateway.prepare).not.toHaveBeenCalled();
    expect(store.encryptAndStore).not.toHaveBeenCalled();
  });
  it('rejects an unreadable hashed unit instead of inventing a unit label', async () => {
    const { app, gateway } = fixture(seller, true, CompanyRole.SUPPLIER);
    gateway.read.mockResolvedValue({
      supplier: seller,
      unit: id('legacy-unit-hash'),
      status: '1',
      expiresAt: '2000000000',
    } as any);
    const response = await request(app)
      .post('/api/orders/prepare')
      .send({ action: 'list', operationId, name: 'Ingredient', kind: 1, batchId })
      .expect(409);
    expect(response.body.error.code).toBe('CATALOGUE_UNIT_INVALID');
    expect(gateway.prepare).not.toHaveBeenCalled();
  });
  it.each(['g', 'kg', 'litre', 'each', 'unit'])(
    'publishes %s batches using their registered unit without conversion',
    async (unit) => {
      const { app, gateway } = fixture(seller, true, CompanyRole.SUPPLIER);
      gateway.read.mockImplementation(async (_contract, method) =>
        method === 'catalogueUnitPolicy'
          ? (2 as any)
          : ({
              supplier: seller,
              unit: encodeBytes32String(unit),
              status: '1',
              expiresAt: '2000000000',
            } as any),
      );
      await request(app)
        .post('/api/orders/prepare')
        .send({ action: 'list', operationId, name: 'Ingredient', kind: 1, batchId })
        .expect(200);
      expect(gateway.prepare).toHaveBeenCalledWith(
        seller,
        'orders',
        'listItem',
        expect.arrayContaining(['Ingredient', 1, batchId]),
      );
    },
  );
  it('reports that the old deployed contract needs updating for litre instead of rejecting the unit itself', async () => {
    const { app, gateway } = fixture(seller, true, CompanyRole.SUPPLIER);
    gateway.read.mockImplementation(async (_contract, method) => {
      if (method === 'catalogueUnitPolicy')
        throw Object.assign(new Error('missing function in older deployment'), {
          code: 'CALL_EXCEPTION',
          data: '0x',
        });
      return {
        supplier: seller,
        unit: encodeBytes32String('litre'),
        status: '1',
        expiresAt: '2000000000',
      } as any;
    });
    const response = await request(app)
      .post('/api/orders/prepare')
      .send({ action: 'list', operationId, name: 'Ingredient', kind: 1, batchId })
      .expect(409);
    expect(response.body.error.code).toBe('CATALOGUE_UPGRADE_REQUIRED');
    expect(gateway.prepare).not.toHaveBeenCalled();
  });
  it('returns batch eligibility and the existing unit for the seller selection', async () => {
    const { app, gateway } = fixture(seller, true, CompanyRole.SUPPLIER);
    gateway.events.mockImplementation(async (_contract, name) =>
      name === 'IngredientBatchRegistered' ? [{ batchId, supplier: seller }] : ([] as any),
    );
    const read = gateway.read.getMockImplementation()!;
    gateway.read.mockImplementation(async (contract, method) =>
      method === 'getBatch'
        ? {
            supplier: seller,
            availableQuantity: '200000',
            unit: encodeBytes32String('litre'),
            status: '1',
            expiresAt: '2000000000',
          }
        : read(contract, method),
    );
    const response = await request(app).get('/api/orders').expect(200);
    expect(response.body.listingBatches[0]).toMatchObject({
      batchId,
      unit: 'litre',
      eligible: true,
    });
  });
  it('does not mislabel an RPC failure as an unsupported unit or old contract', async () => {
    const { app, gateway } = fixture(seller, true, CompanyRole.SUPPLIER);
    gateway.read.mockImplementation(async (_contract, method) => {
      if (method === 'catalogueUnitPolicy')
        throw Object.assign(new Error('RPC connection failed'), { code: 'NETWORK_ERROR' });
      return {
        supplier: seller,
        unit: encodeBytes32String('litre'),
        status: '1',
        expiresAt: '2000000000',
      } as any;
    });
    const response = await request(app)
      .post('/api/orders/prepare')
      .send({ action: 'list', operationId, name: 'Ingredient', kind: 1, batchId })
      .expect(503);
    expect(response.body.error.code).toBe('CATALOGUE_POLICY_UNAVAILABLE');
  });
  it('loads chain catalogue and separates reservations, dispatch and evidence without granting physical stock', async () => {
    const { app } = fixture();
    const response = await request(app).get('/api/orders').expect(200);
    expect(response.body.catalogue[0]).toMatchObject({
      name: 'Actual ingredient',
      unit: 'g',
      batchDetails: [
        { batchId, supplierAvailable: '200000', expiresAt: '2000000000', status: '1' },
      ],
    });
    expect(response.body.orders[0]).toMatchObject({
      requested: '100000',
      allocated: '0',
      dispatched: '0',
      evidenceIds: [],
    });
    expect(response.body.shipments).toEqual([]);
  });
  it('hides other-company orders and private location labels before decrypting', async () => {
    const { app, store } = fixture(outsider);
    const response = await request(app).get('/api/orders').expect(200);
    expect(response.body.orders).toEqual([]);
    expect(response.body.locations[0].label).toBeUndefined();
    expect(store.decrypt).not.toHaveBeenCalled();
  });
  it('requires current company authorization before reading or preparing state', async () => {
    const { app, gateway } = fixture(buyer, false);
    await request(app).get('/api/orders').expect(403);
    await request(app)
      .post('/api/orders/prepare')
      .send({ action: 'close', operationId, orderId })
      .expect(403);
    expect(gateway.prepare).not.toHaveBeenCalled();
    expect(gateway.events).not.toHaveBeenCalled();
  });
  it.each(['1.5', '1e5', '-1', '0', ' 10', '0x10'])(
    'rejects unsupported quantity precision %s before calldata',
    async (quantity) => {
      const { app, gateway } = fixture();
      await request(app)
        .post('/api/orders/prepare')
        .send({
          action: 'request-batch',
          operationId,
          batchId,
          kind: 1,
          quantity,
          unit: 'g',
          location: id('receiving'),
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          evidenceRequired: false,
          note: 'Test',
        })
        .expect(400);
      expect(gateway.prepare).not.toHaveBeenCalled();
    },
  );
  it('encodes explicit canonical units and keeps private order notes in encrypted storage', async () => {
    const { app, gateway, store } = fixture();
    const body = {
      action: 'request',
      operationId,
      itemId,
      quantity: '100000',
      unit: 'g',
      location: id('receiving'),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      evidenceRequired: true,
      note: 'Private delivery instructions',
    };
    const response = await request(app).post('/api/orders/prepare').send(body).expect(200);
    expect(store.encryptAndStore).toHaveBeenCalled();
    const args = gateway.prepare.mock.calls[0] as any;
    expect(args[0]).toBe(buyer);
    expect(args[2]).toBe('requestOrder');
    expect(args[3][2]).toBe('100000');
    expect(args[3][3]).toBe(encodeBytes32String('g'));
    expect(JSON.stringify(response.body)).not.toContain(body.note);
    await request(app)
      .post('/api/orders/prepare')
      .send({ ...body, unit: 'kg' })
      .expect(400);
  });
  it('keeps a litre request quantity and unit exactly as submitted', async () => {
    const { app, gateway } = fixture();
    const previous = gateway.read.getMockImplementation()!;
    gateway.read.mockImplementation(async (contract, method) =>
      method === 'getItem'
        ? { seller, kind: 1, unit: encodeBytes32String('litre') }
        : previous(contract, method),
    );
    await request(app)
      .post('/api/orders/prepare')
      .send({
        action: 'request',
        operationId,
        itemId,
        quantity: '200000',
        unit: 'litre',
        location: id('receiving'),
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        evidenceRequired: false,
        note: '',
      })
      .expect(200);
    const args = gateway.prepare.mock.calls[0] as any;
    expect(args[3][2]).toBe('200000');
    expect(args[3][3]).toBe(encodeBytes32String('litre'));
  });
  it('lets a cancelled request be retried with changed values', async () => {
    const { service } = fixture();
    const body = {
      action: 'request' as const,
      operationId,
      itemId,
      quantity: '100000',
      unit: 'g' as const,
      location: id('receiving'),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      evidenceRequired: true,
      note: 'Original',
    };
    await service.prepare('session', body);
    await expect(service.prepare('session', { ...body, note: 'Changed' })).resolves.toHaveProperty(
      'transaction',
    );
  });
  it('rejects wrong-batch order evidence and cross-company identity requests', async () => {
    const { service } = fixture();
    await expect(
      service.prepareEvidence('session', orderId, {
        operationId,
        batchId: id('unrelated'),
        claims: ['expiryDate'],
        requiredClaims: ['expiryDate'],
        reason: 'Review',
        dueAt: new Date(Date.now() + 600000),
      }),
    ).rejects.toMatchObject({ code: 'WRONG_BATCH' });
    await expect(
      service.identity('session', orderId, {
        action: 'request',
        purpose: 'Review',
        expiresAt: Math.floor(Date.now() / 1000) + 600,
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
  });
  it('reports chain preflight failures without RPC secrets or fabricated success', async () => {
    const { app, gateway } = fixture(seller, true, CompanyRole.SUPPLIER);
    gateway.prepare.mockRejectedValue(new Error('Private RPC details'));
    const response = await request(app)
      .post('/api/orders/prepare')
      .send({ action: 'close', operationId, orderId })
      .expect(409);
    expect(response.body.error.code).toBe('ORDER_TRANSITION_REJECTED');
    expect(JSON.stringify(response.body)).not.toContain('Private RPC');
  });
  it('fails closed on service outages and denies unrelated-company recall details', async () => {
    const { app, gateway } = fixture(outsider);
    await request(app).get(`/api/orders/recall/${batchId}`).expect(404);
    gateway.events.mockRejectedValue(new Error('RPC down'));
    await request(app).get('/api/orders?refresh=1').expect(503);
  });
});

// Synthetic transport latency is deliberate; no private values are logged.
describe('Orders list performance workload', () => {
  it('profiles Manufacturer catalogue enrichment with unrelated product registrations', async () => {
    const f = fixture();
    const originalRead = f.gateway.read.getMockImplementation()!;
    const originalEvents = f.gateway.events.getMockImplementation()!;
    const foreign = Array.from({ length: 20 }, (_, i) => ({
      batchId: id(`unrelated-${i}`),
      manufacturer: outsider,
    }));
    f.gateway.events.mockImplementation(async (c, event) =>
      event === 'ProductCreated' ? foreign : originalEvents(c, event),
    );
    f.gateway.read.mockImplementation(async (c, m, args) =>
      m === 'productionRecordedAt'
        ? 1
        : m === 'getProduct'
          ? {
              manufacturer: outsider,
              metadataHash: ZeroHash,
              publicCid: '',
              unit: encodeBytes32String('each'),
              status: 1,
              totalQuantity: '100',
              expiresAt: 2000000000,
            }
          : originalRead(c, m, args),
    );
    for (const phase of ['first', 'repeat']) {
      f.gateway.read.mockClear();
      f.gateway.events.mockClear();
      const start = performance.now();
      const response = await request(f.app).get('/api/orders?scope=catalogue').expect(200);
      const foreignReads = f.gateway.read.mock.calls.filter(
        ([, method, args]) =>
          ['getProduct', 'isTransferable', 'productionRecordedAt', 'productionLocation'].includes(
            method,
          ) && foreign.some((event) => event.batchId === args?.[0]),
      ).length;
      console.info('Manufacturer catalogue workload (mock gateway)', {
        phase,
        apiMs: Math.round(performance.now() - start),
        contractReads: f.gateway.read.mock.calls.length,
        eventQueries: f.gateway.events.mock.calls.length,
        foreignProductReads: foreignReads,
        timing: response.headers['server-timing'],
      });
      expect(response.body.catalogue.every((item) => Number(item.kind) !== 2)).toBe(true);
      expect(foreignReads).toBe(0);
    }
  });
  it(
    'measures cold and repeat API loads for the same account and deployment',
    async () => {
      const f = fixture();
      // Simulated per-read RPC latency; set ORDERS_BENCHMARK_LATENCY_MS=100 for Sepolia-like timing.
      const latencyMs = Number(process.env.ORDERS_BENCHMARK_LATENCY_MS ?? 2);
      const baseRead = f.gateway.read.getMockImplementation();
      const listed = Array.from({ length: 20 }, (_, i) => ({
        itemId: id('perf-item-' + i),
        batchId: id('perf-batch-' + i),
        seller,
      }));
      const requested = Array.from({ length: 40 }, (_, i) => ({
        orderId: id('perf-order-' + i),
        buyer,
        seller,
        blockNumber: i + 1,
      }));
      f.gateway.events.mockImplementation(async (_contract, event) => {
        await new Promise((resolve) => setTimeout(resolve, latencyMs));
        return event === 'ItemListed' ? listed : event === 'OrderRequested' ? requested : [];
      });
      f.gateway.read.mockImplementation(async (contract, method, args) => {
        await new Promise((resolve) => setTimeout(resolve, latencyMs));
        const value = await baseRead(contract, method);
        return method === 'getOrder'
          ? {
              ...value,
              itemId:
                listed[requested.findIndex((e) => e.orderId === args?.[0]) % listed.length].itemId,
              createdAt: 100,
            }
          : value;
      });
      for (const phase of ['cold', 'repeat', 'read-model first', 'read-model warm']) {
        if (phase === 'read-model first')
          (f.service as any).gateway = new ReadModelGateway({
            ...f.gateway,
            syncEvents: async () => {},
          } as any);
        f.gateway.read.mockClear();
        f.gateway.events.mockClear();
        f.store.decrypt.mockClear();
        const start = performance.now();
        const response = await request(f.app)
          .get(process.env.ORDERS_BENCHMARK_PATH || '/api/orders')
          .expect(200);
        expect(response.body.orders.length + response.body.catalogue.length).toBeGreaterThan(0);
        console.log(
          JSON.stringify({
            workload: '40 orders / 20 catalogue batches',
            phase,
            apiMs: Math.round(performance.now() - start),
            contractReads: f.gateway.read.mock.calls.length,
            eventQueries: f.gateway.events.mock.calls.length,
            ipfsDownloads: 0,
            localDecryptions: f.store.decrypt.mock.calls.length,
            rows: response.body.orders.length,
            catalogueRows: response.body.catalogue.length,
          }),
        );
      }
    },
    process.env.ORDERS_BENCHMARK_LATENCY_MS ? 600_000 : 20000,
  );
});

describe('Paginated order summaries', () => {
  it('filters and sorts the entire authorized set before slicing pages', async () => {
    const f = fixture();
    const read = f.gateway.read.getMockImplementation();
    const events = Array.from({ length: 45 }, (_, i) => ({
      orderId: id('page-' + i),
      buyer,
      seller,
      blockNumber: i + 1,
    }));
    f.gateway.events.mockResolvedValue(events);
    f.gateway.read.mockImplementation(async (c, m, args) => {
      const value = await read(c, m);
      if (m === 'requestDecision')
        return { ...value, status: events.findIndex((e) => e.orderId === args?.[0]) >= 30 ? 1 : 0 };
      return value;
    });
    const one = await request(f.app).get('/api/orders?scope=order-list&pageSize=10').expect(200);
    const two = await request(f.app)
      .get('/api/orders?scope=order-list&pageSize=10&page=2')
      .expect(200);
    expect(one.body.pagination).toMatchObject({
      total: 45,
      counts: { approved: 15, attention: 30 },
    });
    expect(one.body.orders[0].orderId).toBe(events[44].orderId);
    expect(new Set([...one.body.orders, ...two.body.orders].map((r) => r.orderId)).size).toBe(20);
    const approved = await request(f.app)
      .get('/api/orders?scope=order-list&status=approved&sort=oldest&pageSize=10')
      .expect(200);
    expect(approved.body.pagination.total).toBe(15);
    expect(approved.body.orders[0].orderId).toBe(events[30].orderId);
    expect(f.gateway.events).toHaveBeenCalledTimes(2);
    expect(f.store.decrypt).not.toHaveBeenCalled();
    expect(
      f.gateway.read.mock.calls.some(([, m]) =>
        ['getProduct', 'getInventory', 'getOrderEvidence', 'getIngredientLinks'].includes(m),
      ),
    ).toBe(false);
  });
  it('rechecks authorization on a cached list and bypasses snapshots on refresh', async () => {
    const f = fixture();
    await request(f.app).get('/api/orders?scope=order-list').expect(200);
    const read = f.gateway.read.getMockImplementation();
    f.gateway.read.mockImplementation(async (c, m, args) =>
      m === 'requestDecision' ? { status: 1, recordedAt: 100 } : read(c, m, args),
    );
    const cached = await request(f.app).get('/api/orders?scope=order-list').expect(200);
    expect(cached.body.orders[0].decision.status).toBe('0');
    const fresh = await request(f.app).get('/api/orders?scope=order-list&refresh=1').expect(200);
    expect(fresh.body.orders[0].decision.status).toBe(1);
    f.auth.getSession.mockResolvedValue({
      authenticated: false,
      authorizationReady: false,
      address: buyer,
      role: CompanyRole.MANUFACTURER,
    });
    await request(f.app).get('/api/orders?scope=order-list').expect(403);
    expect(f.auth.getSession).toHaveBeenCalledTimes(4);
  });
  it('isolates companies, never decrypts list documents, and denies foreign details', async () => {
    const f = fixture(outsider);
    const result = await request(f.app).get('/api/orders?scope=order-list').expect(200);
    expect(result.body.orders).toEqual([]);
    await request(f.app)
      .get('/api/orders?scope=order-detail&orderId=' + orderId)
      .expect(404);
    expect(f.store.decrypt).not.toHaveBeenCalled();
  });
  it('reads one shipment through the workspace rules and rejects a malformed id', async () => {
    const f = fixture(outsider);
    const one = (value: string) =>
      request(f.app).get(`/api/orders?scope=shipment-detail&shipmentId=${value}`);
    const read = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (c, m, args) => {
      // An unknown id reads as empty on chain.
      if (m === 'transferOrder') return ZeroHash;
      if (m === 'getRoadShipment') return { orderId: ZeroHash };
      return read(c, m, args);
    });
    await one('nope').expect(400);
    const result = await one(`0x${'9'.repeat(64)}`).expect(200);
    expect(result.body.shipments ?? []).toEqual([]);
    expect(result.body.logistics?.shipments ?? []).toEqual([]);
    // Only the order of that shipment is read, and this one has none.
    expect(f.gateway.read.mock.calls.some(([, method]) => method === 'getOrder')).toBe(false);
    expect(f.store.decrypt).not.toHaveBeenCalled();
  });
  it('expires snapshots, fails closed on RPC errors and does not poison retries', async () => {
    const f = fixture(),
      clock = vi.spyOn(Date, 'now');
    const base = Date.now();
    try {
      clock.mockReturnValue(base);
      await request(f.app).get('/api/orders?scope=order-list').expect(200);
      clock.mockReturnValue(base + 121000);
      f.gateway.events.mockRejectedValueOnce(new Error('RPC busy'));
      const failed = await request(f.app).get('/api/orders?scope=order-list').expect(503);
      expect(failed.body.orders).toBeUndefined();
      const recovered = await request(f.app).get('/api/orders?scope=order-list').expect(200);
      expect(recovered.body.orders).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });
});

// Focused screens must not rebuild the catalogue or private evidence merely to show rows.
it('quality benchmark: cold, warm, return, paging, search and explicit refresh', async () => {
  const measurements: Record<string, unknown>[] = [];
  for (const [screen, path] of [
    ['orders', '/api/orders?scope=order-list&pageSize=1'],
    ['shipments', '/api/orders?scope=shipment-workspace'],
    ['custody', '/api/orders?scope=custody-inventory'],
  ]) {
    const f = fixture();
    const baseRead = f.gateway.read.getMockImplementation()!;
    const baseEvents = f.gateway.events.getMockImplementation()!;
    const shipmentId = id('quality-shipment');
    f.gateway.read.mockImplementation(async (contract, method, args) => {
      await new Promise((resolve) => setTimeout(resolve, 2)); // Explicit mock RPC latency.
      if (method === 'requestedBatch') return batchId;
      if (method === 'getShipment')
        return {
          orderId,
          batchId,
          sender: seller,
          recipient: buyer,
          quantity: '10',
          status: 1,
          dispatchedAt: '100',
          expectedAt: '200',
          fromLocation: id('from'),
          toLocation: id('to'),
        };
      if (method === 'getReceivedStock') return { usable: '10', consumed: '0' };
      return baseRead(contract, method, args);
    });
    f.gateway.events.mockImplementation(async (contract, event) => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (event === 'ShipmentDispatched') return [{ orderId, batchId, shipmentId }];
      if (event === 'OrderRequested')
        return [orderId, id('quality-order-2'), id('quality-order-3')].map((orderId, index) => ({
          orderId,
          buyer,
          seller,
          blockNumber: index + 1,
        }));
      return baseEvents(contract, event);
    });
    const phases =
      screen === 'orders'
        ? [
            ['cold', path],
            ['warm', path],
            ['return', path],
            ['page', path + '&page=2'],
            ['search', path + '&search=Actual'],
            ['refresh', path + '&refresh=1'],
          ]
        : [
            ['cold', path],
            ['warm', path],
            ['return', path],
            ['refresh', path + '&refresh=1'],
          ];
    for (const [phase, url] of phases) {
      f.gateway.read.mockClear();
      f.gateway.events.mockClear();
      f.store.decrypt.mockClear();
      const started = performance.now();
      const response = await request(f.app).get(url).expect(200);
      measurements.push({
        screen,
        phase,
        ms: Math.round(performance.now() - started),
        mockContractReads: f.gateway.read.mock.calls.length,
        eventQueries: f.gateway.events.mock.calls.length,
        decrypts: f.store.decrypt.mock.calls.length,
        serverTiming: response.headers['server-timing'],
      });
      if (phase === 'warm' || phase === 'return' || phase === 'page')
        expect(f.gateway.read).not.toHaveBeenCalled();
      if (screen === 'orders') expect(response.body.pagination.total).toBe(3);
      if (screen === 'shipments') expect(response.body.shipments).toHaveLength(1);
    }
  }
  if (process.env.TRACECHAIN_QUALITY_BENCHMARK === '1')
    console.info('QUALITY_BENCHMARK_MOCK_ONLY', JSON.stringify(measurements));
});

describe('Focused display snapshots', () => {
  it('avoids unrelated catalogue and branding reads for shipment lists, reuses snapshots and refreshes explicitly', async () => {
    const f = fixture();
    await request(f.app).get('/api/orders?scope=shipment-workspace').expect(200);
    expect(f.gateway.read.mock.calls.some(([, method]) => method === 'getCompanyBranding')).toBe(
      false,
    );
    const calls = f.gateway.read.mock.calls.length;
    const repeat = await request(f.app).get('/api/orders?scope=shipment-workspace').expect(200);
    expect(f.gateway.read.mock.calls.length).toBe(calls);
    expect(repeat.body.readModel).toMatchObject({ stale: false, refreshing: false });
    await request(f.app).get('/api/orders?scope=shipment-workspace&refresh=1').expect(200);
    expect(f.gateway.read.mock.calls.length).toBeGreaterThan(calls);
    f.auth.getSession.mockResolvedValue({
      authenticated: true,
      authorizationReady: false,
      address: buyer,
      role: CompanyRole.MANUFACTURER,
    });
    await request(f.app).get('/api/orders?scope=shipment-workspace').expect(403);
  });

  it('skips all order reads for custody inventory and still rechecks authorization on repeat loads', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    const started = performance.now();
    await f.service.state('session');
    const fullMs = performance.now() - started;
    const fullReads = f.gateway.read.mock.calls.length;
    const fullEvents = f.gateway.events.mock.calls.length;
    f.gateway.read.mockClear();
    f.gateway.events.mockClear();
    const focusedStarted = performance.now();
    await request(f.app).get('/api/orders?scope=custody-inventory').expect(200);
    const focusedMs = performance.now() - focusedStarted;
    const focusedReads = f.gateway.read.mock.calls.length;
    const focusedEvents = f.gateway.events.mock.calls.length;
    expect(focusedReads).toBeLessThan(fullReads);
    expect(f.gateway.events.mock.calls.some(([, event]) => event === 'OrderRequested')).toBe(false);
    f.gateway.read.mockClear();
    const repeatStarted = performance.now();
    await request(f.app).get('/api/orders?scope=custody-inventory').expect(200);
    const repeatMs = performance.now() - repeatStarted;
    expect(f.gateway.read).not.toHaveBeenCalled();
    console.info('Local empty-custody display benchmark (mock gateway, not Sepolia)', {
      fullMs: Math.round(fullMs),
      focusedMs: Math.round(focusedMs),
      repeatMs: Math.round(repeatMs),
      fullReads,
      focusedReads,
      fullEvents,
      focusedEvents,
    });
    f.auth.getSession.mockResolvedValue({ authenticated: false, authorizationReady: false });
    await request(f.app).get('/api/orders?scope=custody-inventory').expect(403);
  });

  const catalogueView = (catalogue: Record<string, unknown>[]) =>
    catalogue.map(({ itemId, name, batches, imagePath, category, unit, sellerName, kind }) => ({
      itemId,
      name,
      batches,
      imagePath,
      category,
      unit,
      sellerName,
      kind,
    }));

  it('serves catalogue display rows without order, shipment, transfer or location reads', async () => {
    const f = fixture();
    const full = await f.service.state('session');
    const fullReads = f.gateway.read.mock.calls.length;
    const fullEvents = f.gateway.events.mock.calls.length;
    f.gateway.read.mockClear();
    f.gateway.events.mockClear();
    const scoped = await request(f.app).get('/api/orders?scope=catalogue').expect(200);
    expect(catalogueView(scoped.body.catalogue)).toEqual(catalogueView(full.catalogue));
    expect(scoped.body.catalogue.length).toBeGreaterThan(0);
    expect(scoped.body.orders).toEqual([]);
    const methods = f.gateway.read.mock.calls.map(([, method]) => method);
    for (const skipped of ['getOrder', 'getShipment', 'getTransfer', 'getOrderEvidence'])
      expect(methods).not.toContain(skipped);
    const events = f.gateway.events.mock.calls.map(([, event]) => event);
    for (const skipped of ['OrderRequested', 'LocationRegistered', 'ShipmentDispatched'])
      expect(events).not.toContain(skipped);
    console.info('Local catalogue-scope benchmark (mock gateway, not Sepolia)', {
      fullReads,
      catalogueReads: methods.length,
      fullEvents,
      catalogueEvents: events.length,
    });
    f.gateway.read.mockClear();
    await request(f.app).get('/api/orders?scope=catalogue').expect(200);
    expect(f.gateway.read).not.toHaveBeenCalled();
    f.auth.getSession.mockResolvedValue({ authenticated: false, authorizationReady: false });
    await request(f.app).get('/api/orders?scope=catalogue').expect(403);
  });

  it('keeps the full order-derived catalogue for Distributors', async () => {
    const f = fixture(buyer, true, CompanyRole.DISTRIBUTOR);
    const full = await f.service.state('session');
    const scoped = await request(f.app).get('/api/orders?scope=catalogue').expect(200);
    expect(catalogueView(scoped.body.catalogue)).toEqual(catalogueView(full.catalogue));
  });
});

describe('Workspace action summary authorization', () => {
  it('rechecks authorization before returning cached counts', async () => {
    const f = fixture();
    const first = await request(f.app).get('/api/orders/action-counts').expect(200);
    expect(first.body.actor).toBe(buyer);
    expect(first.body).not.toHaveProperty('catalogue');
    f.auth.getSession.mockResolvedValue({ authenticated: false, authorizationReady: false });
    await request(f.app).get('/api/orders/action-counts').expect(403);
  });

  it('lets the browser revalidate dashboard counts but never stores other reads', async () => {
    const f = fixture();
    const first = await request(f.app).get('/api/orders/action-counts').expect(200);
    expect(first.headers['cache-control']).toBe('private, no-cache');
    expect(first.headers.vary).toContain('Cookie');
    expect(first.headers.etag).toBeTruthy();
    await request(f.app)
      .get('/api/orders/action-counts')
      .set('If-None-Match', first.headers.etag)
      .expect(304);
    f.auth.getSession.mockResolvedValue({ authenticated: false, authorizationReady: false });
    await request(f.app)
      .get('/api/orders/action-counts')
      .set('If-None-Match', first.headers.etag)
      .expect(403);
    const other = await request(f.app).get('/api/orders/information-requests');
    expect(other.headers['cache-control']).toBe('no-store');
  });
});

it('does not advertise complete counts before the confirmed event watermark reaches the receipt', async () => {
  const f = fixture();
  (f.gateway as any).actionIndexBlock = () => 10;
  const pending = await request(f.app).get('/api/orders/action-counts?minimumBlock=11').expect(200);
  expect(pending.body.updating).toBe(true);
  expect(Object.values(pending.body.pages).every((value) => value === null)).toBe(true);
  (f.gateway as any).actionIndexBlock = () => 11;
  expect(
    (await request(f.app).get('/api/orders/action-counts?minimumBlock=11').expect(200)).body
      .updating,
  ).toBe(false);
});

describe('nothing private is saved before chain confirmation', () => {
  it('accepts a second confirmed listing edit', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    const read = f.gateway.read.getMockImplementation()!;
    let metadataHash = ZeroHash;
    f.gateway.read.mockImplementation(async (c, m, args?: unknown[]) =>
      m === 'getListing'
        ? { metadataHash, encryptedCid: '', archived: false }
        : (read as (...input: unknown[]) => Promise<unknown>)(c, m, args),
    );
    const edit = (name: string) =>
      f.service.prepare('session', {
        action: 'ingredient-update',
        operationId,
        batchId,
        expectedHash: metadataHash,
        name,
        category: 'Cocoa',
        description: '',
        price: '1.00',
        currency: 'MYR',
      } as never);
    await edit('First');
    metadataHash = (f.gateway.prepare.mock.calls.at(-1)![3] as string[])[2]!;
    await expect(edit('Second')).resolves.toHaveProperty('transaction');
    expect(f.repository.savePrivate).not.toHaveBeenCalled();
  });
  it('lets a cancelled decision be changed', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    const decide = (decision: 1 | 2, reason: string) =>
      f.service.prepare('session', {
        action: 'decide-request',
        operationId,
        orderId,
        decision,
        reason,
      } as never);
    await decide(2, 'Out of stock');
    await expect(decide(1, 'Restocked')).resolves.toHaveProperty('transaction');
    expect(f.repository.savePrivate).not.toHaveBeenCalled();
  });
});

describe('only chain-anchored data is shown', () => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  it('hides a cancelled company logo upload', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    await request(f.app)
      .post(`/api/orders/branding/${seller}/logo`)
      .send({ data: png, fileName: 'logo.png', mimeType: 'image/png' })
      .expect(200);
    await request(f.app).get(`/api/orders/branding/${seller}/logo`).expect(404);
    expect(f.repository.savePrivate).not.toHaveBeenCalled();
  });
  it('does not list a local proof request the chain never recorded', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    Object.assign(f.repository, {
      listEvidence: vi.fn().mockResolvedValue([
        {
          requestId: id('cancelled'),
          requester: buyer,
          supplier: seller,
          orderContext: true,
          identityProof: { purpose: 'Cancelled', expiresAt: 2000000000, status: 'REQUESTED' },
        },
      ]),
    });
    Object.assign(f.service, {
      flow: {
        companyIdentityProofOutcome: vi
          .fn()
          .mockRejectedValue(
            Object.assign(new Error(), { code: 'REQUEST_NOT_FOUND', status: 404 }),
          ),
      },
    });
    f.gateway.read.mockResolvedValue({ buyer, seller });
    expect((await f.service.informationRequests('session')).requests).toEqual([]);
  });
});

it('sends the registry proof request before the one-time delivery challenge', async () => {
  const f = fixture(seller, true, CompanyRole.SUPPLIER);
  const expiresAt = Math.floor(Date.now() / 1000) + 600;
  const reference = { chainId: 31337, to: buyer, data: '0xregistry', value: '0x0' };
  Object.assign(f.service, {
    deliveryReference: async () => ({
      contract: 'delivery',
      order: { seller: outsider, buyer, proposedBatch: batchId, expiresAt: expiresAt + 600 },
      delivery: { stage: 2, distributor: seller },
    }),
    flow: {
      startOrderIdentity: async () => ({
        challenge: 'c',
        expiresAt,
        referenceTransaction: reference,
      }),
    },
  });
  const result = await f.service.identity(
    'session',
    orderId,
    { action: 'request', purpose: 'Check', expiresAt },
    true,
  );
  expect(result).toMatchObject({
    transaction: { data: '0xregistry', nextTransactions: [{ data: '0x1234' }] },
  });
});

it('carries a Distributor VC held only on the custody offer into the onward shipment', async () => {
  const f = fixture(outsider, true, CompanyRole.DISTRIBUTOR);
  const read = f.gateway.read.getMockImplementation()!;
  const events = f.gateway.events.getMockImplementation()!;
  const offerId = id('offer-carry');
  const offerOperationId = '00000000-0000-4000-8000-000000000099';
  const shipmentId = id(
    `logistics:${f.gateway.chainId}:${f.gateway.address}:${seller.toLowerCase()}:${offerOperationId}`,
  );
  const positionId = id('warehouse-position-carry');
  const warehouseLocation = id('warehouse-loc');
  const supplierCredentialId = id('supplier-vc');
  const serializedOffer = JSON.stringify({
    offerId,
    operationId: offerOperationId,
    chainId: f.gateway.chainId,
    ordersAddress: f.gateway.address,
    sender: seller,
    distributor: outsider,
    kind: 1,
    batchId,
    metadataHash: id('meta'),
    quantity: '40',
    unit: 'g',
    fromLocation: id('supplier-loc'),
    toLocation: warehouseLocation,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'DISPATCHED',
    registrationBlockHash: id('reg-block'),
    supplierCredentialId,
    distributorCredentialId: id('distributor-vc'),
  });

  const offerHash = `0x${createHash('sha256').update(serializedOffer).digest('hex')}`;
  const intakeShipmentId = id('intake-shipment-carry');
  f.gateway.hasContract = vi.fn((name: string) => name === 'custodyOffers');
  f.store.retrieveAndDecrypt = vi.fn().mockResolvedValue(serializedOffer);
  f.gateway.events.mockImplementation(async (contract, event) =>
    event === 'RoadShipmentDispatched'
      ? [{ shipmentId }, { shipmentId: intakeShipmentId }]
      : event === 'CustodyPositionCreated'
        ? [{ positionId }]
        : events(contract, event),
  );
  f.gateway.read.mockImplementation(async (contract, method, args = []) => {
    if (contract === 'custodyOffers' && method === 'shipmentToOffer') {
      return args[0] === intakeShipmentId ? offerId : ZeroHash;
    }
    if (contract === 'custodyOffers' && method === 'getOffer') {
      return {
        offerId,
        sender: seller,
        distributor: outsider,
        detailsHash: offerHash,
        encryptedCid: 'CID_OFFER',
      };
    }
    if (method === 'ingredientDeliveryPolicy' || method === 'custodyPolicy') return 1;
    if (method === 'get') return { stage: 0 };
    if (method === 'custodyOrders') return { positionId: id('other'), quantity: '0' };
    if (method === 'attachedCredentials') return ZeroHash;
    if (contract === 'credentials' && method === 'getCredential') {
      return {
        status: 1,
        issuedAt: 1700000000,
        expiresAt: Math.floor(Date.now() / 1000) + 86400,
        issuer: seller,
      };
    }
    if (contract === 'credentials' && method === 'isCredentialValid') return true;
    if (method === 'getRoadShipment') {
      if (args[0] === intakeShipmentId) {
        return {
          shipmentId: intakeShipmentId,
          sender: seller,
          recipient: outsider,
          positionId,
          orderId: ZeroHash,
          batchId,
          fromLocation: id('supplier-loc'),
          toLocation: warehouseLocation,
          quantity: '40',
          status: 2,
          leg: 1,
        };
      }
      return {
        shipmentId,
        sender: outsider,
        recipient: buyer,
        positionId,
        orderId: id('final-order'),
        batchId,
        fromLocation: warehouseLocation,
        toLocation: id('buyer-loc'),
        quantity: '40',
        status: 1,
        leg: 2,
      };
    }
    if (method === 'getPosition') {
      return {
        position: {
          batchId,
          supplier: seller,
          distributor: outsider,
          location: warehouseLocation,
          unit: encodeBytes32String('g'),
          quantity: '40',
        },
        reserved: '0',
        available: '40',
      };
    }
    if (method === 'isAuthorized' || method === 'isValidTraceabilitySource') return true;
    return read(contract, method, args);
  });

  const result = await f.service.state('session');
  const shipment = result.logistics?.shipments.find((s: any) => s.shipmentId === shipmentId);
  expect(shipment.companyCredentials).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        wallet: outsider,
        roleLabel: 'Distributor',
        attached: true,
        credentialId: id('distributor-vc'),
      }),
    ]),
  );
});

it('carries attached custody-offer company VCs forward to RoadShipment and Position when on-chain attachedCredentials is ZeroHash', async () => {
  const f = fixture(outsider, true, CompanyRole.DISTRIBUTOR);
  const read = f.gateway.read.getMockImplementation()!;
  const events = f.gateway.events.getMockImplementation()!;
  const offerId = id('offer-carry');
  const offerOperationId = '00000000-0000-4000-8000-000000000099';
  const shipmentId = id(
    `logistics:${f.gateway.chainId}:${f.gateway.address}:${seller.toLowerCase()}:${offerOperationId}`,
  );
  const positionId = id('warehouse-position-carry');
  const warehouseLocation = id('warehouse-loc');
  const supplierCredentialId = id('supplier-vc');
  const serializedOffer = JSON.stringify({
    offerId,
    operationId: offerOperationId,
    chainId: f.gateway.chainId,
    ordersAddress: f.gateway.address,
    sender: seller,
    distributor: outsider,
    kind: 1,
    batchId,
    metadataHash: id('meta'),
    quantity: '40',
    unit: 'g',
    fromLocation: id('supplier-loc'),
    toLocation: warehouseLocation,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'DISPATCHED',
    registrationBlockHash: id('reg-block'),
    supplierCredentialId,
  });

  const offerHash = `0x${createHash('sha256').update(serializedOffer).digest('hex')}`;
  f.gateway.hasContract = vi.fn((name: string) => name === 'custodyOffers');
  f.store.retrieveAndDecrypt = vi.fn().mockResolvedValue(serializedOffer);
  f.gateway.events.mockImplementation(async (contract, event) =>
    event === 'RoadShipmentDispatched'
      ? [{ shipmentId }]
      : event === 'CustodyPositionCreated'
        ? [{ positionId }]
        : events(contract, event),
  );
  f.gateway.read.mockImplementation(async (contract, method, args = []) => {
    if (contract === 'custodyOffers' && method === 'shipmentToOffer') {
      return args[0] === shipmentId ? offerId : ZeroHash;
    }
    if (contract === 'custodyOffers' && method === 'getOffer') {
      return {
        offerId,
        sender: seller,
        distributor: outsider,
        detailsHash: offerHash,
        encryptedCid: 'CID_OFFER',
      };
    }
    if (method === 'ingredientDeliveryPolicy' || method === 'custodyPolicy') return 1;
    if (method === 'get') return { stage: 0 };
    if (method === 'custodyOrders') return { positionId: id('other'), quantity: '0' };
    if (method === 'attachedCredentials') return ZeroHash;
    if (contract === 'credentials' && method === 'getCredential') {
      return {
        status: 1,
        issuedAt: 1700000000,
        expiresAt: Math.floor(Date.now() / 1000) + 86400,
        issuer: seller,
      };
    }
    if (contract === 'credentials' && method === 'isCredentialValid') return true;
    if (method === 'getRoadShipment') {
      return {
        shipmentId,
        positionId,
        sender: seller,
        recipient: outsider,
        batchId,
        fromLocation: id('supplier-loc'),
        toLocation: warehouseLocation,
        quantity: '40',
        status: 1,
        leg: 1,
      };
    }
    if (method === 'getPosition') {
      if (args[0] !== positionId) return { position: { batchId: ZeroHash } };
      return {
        position: {
          batchId,
          supplier: seller,
          distributor: outsider,
          location: warehouseLocation,
          unit: encodeBytes32String('g'),
          quantity: '40',
        },
        reserved: '0',
        available: '40',
      };
    }
    if (method === 'isAuthorized' || method === 'isValidTraceabilitySource') return true;
    return read(contract, method, args);
  });

  const result = await f.service.state('session');
  const shipment = result.logistics?.shipments.find((s: any) => s.shipmentId === shipmentId);
  expect(shipment).toBeDefined();
  expect(shipment.companyCredentials).toEqual([
    expect.objectContaining({
      roleLabel: 'Supplier',
      credentialId: supplierCredentialId,
      attached: true,
      status: 'ACTIVE',
    }),
    expect.objectContaining({
      roleLabel: 'Distributor',
      credentialId: null,
      attached: false,
      status: null,
    }),
  ]);
  expect(shipment.credentialPanel.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        credentialKind: 'COMPANY_ROLE',
        credentialId: supplierCredentialId,
        attached: true,
      }),
      expect.objectContaining({
        credentialKind: 'COMPANY_ROLE',
        credentialId: null,
        attached: false,
      }),
    ]),
  );

  // The VP gate reads these same panels through each record's own scoped view.
  const panelFor = (resourceType: string, resourceId: string) =>
    (f.service as any).credentialPanelFor('session', { resourceType, resourceId });
  expect((await panelFor('SHIPMENT', shipmentId))?.items.length).toBeGreaterThan(0);
  expect(await panelFor('SHIPMENT', id('unknown-shipment'))).toBeUndefined();

  const panelUrl = (value: string) => `/api/orders/credential-panel/custody-position/${value}`;
  const one = await request(f.app).get(panelUrl(positionId)).expect(200);
  expect(one.body).toEqual({
    positionId,
    credentialPanel: result.logistics!.positions.find((p: any) => p.positionId === positionId)
      .credentialPanel,
  });
  // Only this position and the road shipments it arrived on are read, never the workspace.
  f.gateway.events.mockClear();
  f.gateway.read.mockClear();
  await request(f.app).get(panelUrl(positionId)).expect(200);
  const scanned = () => f.gateway.events.mock.calls.map((call: unknown[]) => call[1]);
  const methods = () => f.gateway.read.mock.calls.map((call: unknown[]) => call[1]);
  expect(scanned()).toEqual(['RoadShipmentDispatched']);
  expect(methods()).toContain('getPosition');
  expect(methods()).not.toContain('getItem');
  expect(methods()).not.toContain('getOrder');
  const viewer = await f.auth.getSession();
  const refused = async (value: string) => {
    f.gateway.events.mockClear();
    f.gateway.read.mockClear();
    const response = await request(f.app).get(panelUrl(value)).expect(404);
    expect(scanned()).toEqual([]);
    expect(methods()).toEqual(['custodyPolicy', 'getPosition']);
    return response.body;
  };
  const missing = await refused(id('unknown-position'));
  f.auth.getSession.mockResolvedValue({
    ...viewer,
    address: '0x4000000000000000000000000000000000000004',
    role: CompanyRole.SUPPLIER,
  });
  expect(await refused(positionId)).toEqual(missing);
  // Retailers have no supply positions; their product batch ids end here too.
  f.auth.getSession.mockResolvedValue({ ...viewer, role: CompanyRole.RETAILER });
  expect(await refused(positionId)).toEqual(missing);
  f.auth.getSession.mockResolvedValue(viewer);

  const position = result.logistics?.positions.find((p: any) => p.positionId === positionId);
  expect(position).toBeDefined();
  expect(position.companyCredentials).toEqual([
    expect.objectContaining({
      roleLabel: 'Supplier',
      credentialId: supplierCredentialId,
      attached: true,
      status: 'ACTIVE',
    }),
    expect.objectContaining({
      roleLabel: 'Distributor',
      credentialId: null,
      attached: false,
      status: null,
    }),
  ]);
  expect(position.credentialPanel.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        credentialKind: 'COMPANY_ROLE',
        credentialId: supplierCredentialId,
        attached: true,
      }),
      expect.objectContaining({
        credentialKind: 'COMPANY_ROLE',
        credentialId: null,
        attached: false,
      }),
    ]),
  );
});

it('enriches Manufacturer catalogue custodyPositions with credentialPanel showing Ingredient Batch VC and only attached Company Role VCs', async () => {
  const f = fixture(buyer, true, CompanyRole.MANUFACTURER);
  const read = f.gateway.read.getMockImplementation()!;
  const events = f.gateway.events.getMockImplementation()!;
  const positionId = id('mfg-catalogue-pos');
  const warehouseLocation = id('mfg-warehouse');
  const supplierCredentialId = id('mfg-supplier-vc');
  const ingredientCredentialId = id('mfg-ingredient-vc');
  const offerId = id('mfg-offer');
  const serializedOffer = JSON.stringify({
    offerId,
    operationId: '00000000-0000-4000-8000-000000000077',
    chainId: f.gateway.chainId,
    ordersAddress: f.gateway.address,
    sender: seller,
    distributor: outsider,
    kind: 1,
    batchId,
    metadataHash: id('meta'),
    quantity: '40',
    unit: 'g',
    fromLocation: id('supplier-loc'),
    toLocation: warehouseLocation,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'RECEIVED',
    registrationBlockHash: id('reg-block'),
    supplierCredentialId,
  });

  const offerHash = `0x${createHash('sha256').update(serializedOffer).digest('hex')}`;
  const intakeShipmentId = id('mfg-intake-shipment');
  Object.assign(f.service, {
    custodyCredentialVp: { listForActor: vi.fn().mockResolvedValue([]) },
  });
  f.gateway.hasContract = vi.fn((name: string) => name === 'custodyOffers');
  f.store.retrieveAndDecrypt = vi.fn().mockResolvedValue(serializedOffer);
  f.gateway.events.mockImplementation(async (contract, event) =>
    event === 'CustodyPositionCreated'
      ? [{ positionId }]
      : event === 'RoadShipmentDispatched'
        ? [{ shipmentId: intakeShipmentId }]
        : events(contract, event),
  );
  f.gateway.read.mockImplementation(async (contract, method, args = []) => {
    if (contract === 'custodyOffers' && method === 'shipmentToOffer') {
      return args[0] === intakeShipmentId ? offerId : ZeroHash;
    }
    if (contract === 'custodyOffers' && method === 'getOffer') {
      return {
        offerId,
        sender: seller,
        distributor: outsider,
        detailsHash: offerHash,
        encryptedCid: 'CID_OFFER',
      };
    }
    if (method === 'getRoadShipment') {
      return {
        shipmentId: intakeShipmentId,
        sender: seller,
        recipient: outsider,
        positionId,
        orderId: ZeroHash,
        batchId,
        fromLocation: id('supplier-loc'),
        toLocation: warehouseLocation,
        quantity: '40',
        status: 2,
        leg: 1,
      };
    }
    if (method === 'ingredientDeliveryPolicy' || method === 'custodyPolicy') return 1;
    if (method === 'get') return { stage: 0 };
    if (method === 'custodyOrders') return { positionId: id('other'), quantity: '0' };
    if (method === 'attachedCredentials') {
      return args[0] === positionId && args[1]?.toLowerCase() === seller.toLowerCase()
        ? supplierCredentialId
        : ZeroHash;
    }
    if (contract === 'ingredients' && method === 'getBatch') {
      const base = await read(contract, method, args);
      return { ...base, credentialId: ingredientCredentialId };
    }
    if (contract === 'credentials' && method === 'getCredential') {
      return {
        status: 1,
        issuedAt: 1700000000,
        expiresAt: Math.floor(Date.now() / 1000) + 86400,
        issuer: seller,
      };
    }
    if (contract === 'credentials' && method === 'isCredentialValid') return true;
    if (method === 'getPosition') {
      return {
        position: {
          batchId,
          supplier: seller,
          distributor: outsider,
          location: warehouseLocation,
          unit: encodeBytes32String('g'),
          quantity: '40',
        },
        reserved: '0',
        available: '40',
      };
    }
    if (method === 'isAuthorized' || method === 'isValidTraceabilitySource') return true;
    return read(contract, method, args);
  });

  const result = await f.service.state('session');
  const pos = result.catalogue[0]?.custodyPositions?.[0];
  expect(pos).toBeDefined();
  const one = await request(f.app)
    .get(`/api/orders/credential-panel/custody-position/${positionId}`)
    .expect(200);
  expect(one.body).toEqual({ positionId, credentialPanel: pos.credentialPanel });
  expect(pos).not.toHaveProperty('quantity');
  expect(pos).not.toHaveProperty('reserved');
  expect(pos.credentialPanel.counts.attached).toBe(2);
  expect(pos.credentialPanel.items).toHaveLength(2);
  expect(pos.credentialPanel.items.map((item: any) => item.credentialKind)).toEqual([
    'INGREDIENT_BATCH',
    'COMPANY_ROLE',
  ]);
  expect(pos.credentialPanel.items[1]).toMatchObject({
    credentialKind: 'COMPANY_ROLE',
    holderRole: 'SUPPLIER',
    attached: true,
    credentialId: supplierCredentialId,
  });
});

it('finds a product transfer panel through the real shipment view for the VP gate', async () => {
  const f = fixture(outsider, true, CompanyRole.DISTRIBUTOR);
  const read = f.gateway.read.getMockImplementation()!;
  const events = f.gateway.events.getMockImplementation()!;
  const transferId = id('product-transfer-gate');
  f.gateway.events.mockImplementation(async (contract, event) =>
    event === 'TransferCreated'
      ? [{ transferId }]
      : event === 'CustodyOrderCreated' || event === 'RoadShipmentCreated'
        ? []
        : events(contract, event),
  );
  f.gateway.read.mockImplementation(async (contract, method, args = []) => {
    if (['ingredientDeliveryPolicy', 'custodyPolicy', 'productDeliveryPolicy'].includes(method))
      return 1;
    if (method === 'get') return { mode: 0, stage: 0, distributor: ZeroAddress };
    if (method === 'custodyOrders')
      return {
        orderId: ZeroHash,
        positionId: ZeroHash,
        distributor: ZeroAddress,
        arranged: false,
        dispatched: '0',
      };
    if (method === 'getTransfer')
      return { sender: seller, recipient: outsider, productBatchId: batchId, status: 1 };
    if (method === 'productDeliveryCarrier') return ZeroAddress;
    if (
      [
        'vehicleRegistration',
        'dispatchLocation',
        'receivingLocation',
        'dispatchConfirmedBy',
        'reportedDispatchAt',
      ].includes(method)
    )
      return '';
    if (method === 'transferOrder' || method === 'attachedCredentials') return ZeroHash;
    return read(contract, method, args);
  });
  const panel = await (f.service as any).credentialPanelFor('session', {
    resourceType: 'CUSTODY_TRANSFER',
    resourceId: transferId,
  });
  expect(panel?.items.some((item: any) => item.holderWallet.toLowerCase() === seller)).toBe(true);
});

it('shows Company Role VCs attached on the delivery transfer in the order view', async () => {
  const f = fixture(buyer, true, CompanyRole.RETAILER);
  const read = f.gateway.read.getMockImplementation()!;
  const transferId = id('onward-transfer');
  const senderVc = id('onward-distributor-vc');
  const recipientVc = id('onward-retailer-vc');
  f.gateway.read.mockImplementation(async (contract, method, args = []) => {
    if (method === 'productDeliveryPolicy') return 1;
    if (contract === 'productDelivery' || method === 'get')
      return { mode: 2, stage: 4, distributor: outsider, transferId };
    if (method === 'getItem') return { ...(await read(contract, method, args)), kind: 2 };
    if (method === 'getProduct') return { manufacturer: seller, publicCid: '' };
    if (method === 'productionRecordedAt') return 1700000000;
    if (method === 'getIngredientLinks') return [];
    if (method === 'getTransfer')
      return { senderCredentialId: senderVc, recipientCredentialId: recipientVc };
    if (method === 'attachedCredentials') return ZeroHash;
    if (contract === 'credentials' && method === 'getCredential')
      return { status: 1, issuedAt: 1700000000, expiresAt: 4102444800, issuer: seller };
    if (contract === 'credentials' && method === 'isCredentialValid') return true;
    return read(contract, method, args);
  });

  const result = await f.service.state('session');
  const items = (result.orders[0] as any).credentialPanel.items;
  const company = (role: string) => items.find((item: any) => item.holderRole === role);
  expect(company('DISTRIBUTOR')).toMatchObject({ attached: true, credentialId: senderVc });
  expect(company('RETAILER')).toMatchObject({ attached: true, credentialId: recipientVc });
  expect(company('MANUFACTURER')).toMatchObject({ attached: false });
});

it('logs safe diagnostics without secrets when POST /logistics/prepare hits an unexpected 503', async () => {
  vi.stubEnv('VITE_PUBLIC_APP_URL', 'http://localhost:5173');
  const nowSec = Math.floor(Date.now() / 1000);
  const f = fixture(buyer, true, CompanyRole.RETAILER);
  const shipmentId = id('product-503-log');
  const qrPayload = encodeShipmentQr({
    shipmentId: shipmentId as `0x${string}`,
    kind: 'product',
    chainId: 31337,
    ordersAddress: f.gateway.address,
    publicAppUrl: 'http://localhost:5173',
  });
  const read = f.gateway.read.getMockImplementation()!;
  f.gateway.read.mockImplementation(async (c, m, args) => {
    if (c === 'delivery' && m === 'custodyPolicy') return 1;
    if (c === 'custody' && m === 'getTransfer') {
      throw new Error('connect ETIMEDOUT https://eth-sepolia.g.alchemy.com/v2/secret-api-key');
    }
    return read(c, m, args);
  });
  const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const response = await request(f.app)
      .post('/api/orders/logistics/prepare')
      .send({
        operationId: '11111111-1111-4111-8111-111111111111',
        action: 'shipment-receive',
        shipmentId,
        kind: 'product',
        quantity: '10',
        occurredAt: 1000,
        qrPayload,
      })
      .expect(503);
    expect(response.body.error.code).toBe('ORDER_SERVICE_UNAVAILABLE');
    expect(JSON.stringify(response.body)).not.toContain('secret-api-key');
    expect(consoleSpy).toHaveBeenCalledWith(
      '[orders-route] 503 ORDER_SERVICE_UNAVAILABLE',
      expect.objectContaining({
        method: 'POST',
        path: '/logistics/prepare',
        action: 'shipment-receive',
        kind: 'product',
        errorName: 'Error',
      }),
    );
    const loggedText = JSON.stringify(consoleSpy.mock.calls);
    expect(loggedText).not.toContain('secret-api-key');
    expect(loggedText).not.toContain('alchemy.com');
    expect(loggedText).not.toContain(qrPayload);
  } finally {
    consoleSpy.mockRestore();
  }
});

it('rejects product shipment-receive cleanly on already-received, wrong-recipient, and missing transfers without uploading private records', async () => {
  vi.stubEnv('VITE_PUBLIC_APP_URL', 'http://localhost:5173');
  const nowSec = Math.floor(Date.now() / 1000);
  const f = fixture(buyer, true, CompanyRole.RETAILER);
  const shipmentId = id('product-state-check');
  const qrPayload = encodeShipmentQr({
    shipmentId: shipmentId as `0x${string}`,
    kind: 'product',
    chainId: 31337,
    ordersAddress: f.gateway.address,
    publicAppUrl: 'http://localhost:5173',
  });
  const baseInput = {
    operationId: '22222222-2222-4222-8222-222222222222',
    action: 'shipment-receive' as const,
    shipmentId,
    kind: 'product' as const,
    quantity: '10',
    occurredAt: 1000,
    qrPayload,
  };
  const read = f.gateway.read.getMockImplementation()!;

  // 1. Already received (status 2) -> 409 SHIPMENT_ALREADY_RECEIVED
  f.gateway.read.mockImplementation(async (c, m, args) => {
    if (c === 'delivery' && m === 'custodyPolicy') return 1;
    if (c === 'custody' && m === 'getTransfer') {
      return { sender: outsider, recipient: buyer, quantity: '10', status: 2 };
    }
    return read(c, m, args);
  });
  await expect(f.service.prepareLogistics('session', baseInput)).rejects.toMatchObject({
    code: 'SHIPMENT_ALREADY_RECEIVED',
    status: 409,
  });

  // 2. Wrong recipient -> 403 RECEIPT_UNAUTHORIZED
  f.gateway.read.mockImplementation(async (c, m, args) => {
    if (c === 'delivery' && m === 'custodyPolicy') return 1;
    if (c === 'custody' && m === 'getTransfer') {
      return { sender: outsider, recipient: seller, quantity: '10', status: 1 };
    }
    return read(c, m, args);
  });
  await expect(f.service.prepareLogistics('session', baseInput)).rejects.toMatchObject({
    code: 'RECEIPT_UNAUTHORIZED',
    status: 403,
  });

  // 3. Missing transfer (CALL_EXCEPTION) -> 404 SHIPMENT_NOT_FOUND
  f.gateway.read.mockImplementation(async (c, m, args) => {
    if (c === 'delivery' && m === 'custodyPolicy') return 1;
    if (c === 'custody' && m === 'getTransfer') {
      throw Object.assign(new Error('missing transfer'), { code: 'CALL_EXCEPTION' });
    }
    return read(c, m, args);
  });
  await expect(f.service.prepareLogistics('session', baseInput)).rejects.toMatchObject({
    code: 'SHIPMENT_NOT_FOUND',
    status: 404,
  });

  expect(f.store.encryptAndStore).not.toHaveBeenCalled();
  expect(f.gateway.prepare).not.toHaveBeenCalled();
});

it('keeps Retailer post-confirmation shipment refresh working even when unrelated credential/VP enrichment fails', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const f = fixture(buyer, true, CompanyRole.RETAILER);
  const transferId = id('retailer-confirmed-product');
  const read = f.gateway.read.getMockImplementation()!;
  const events = f.gateway.events.getMockImplementation()!;
  f.gateway.events.mockImplementation(async (contract, event) =>
    event === 'TransferCreated'
      ? [{ transferId }]
      : event === 'CustodyOrderCreated' || event === 'RoadShipmentCreated'
        ? []
        : events(contract, event),
  );
  f.gateway.read.mockImplementation(async (contract, method, args = []) => {
    if (['ingredientDeliveryPolicy', 'custodyPolicy', 'productDeliveryPolicy'].includes(method))
      return 1;
    if (method === 'get') return { mode: 0, stage: 0, distributor: ZeroAddress };
    if (method === 'custodyOrders')
      return {
        orderId: ZeroHash,
        positionId: ZeroHash,
        distributor: ZeroAddress,
        arranged: false,
        dispatched: '0',
      };
    if (method === 'getTransfer')
      return {
        sender: outsider,
        recipient: buyer,
        productBatchId: batchId,
        quantity: '10',
        usable: '10',
        status: 2,
      };
    if (method === 'productDeliveryCarrier') return ZeroAddress;
    if (
      [
        'vehicleRegistration',
        'dispatchLocation',
        'receivingLocation',
        'dispatchConfirmedBy',
        'reportedDispatchAt',
      ].includes(method)
    )
      return '';
    if (method === 'transferOrder' || method === 'attachedCredentials') return ZeroHash;
    return read(contract, method, args);
  });
  (f.service as any).custodyCredentialVp = {
    listForActor: vi.fn().mockRejectedValue(new Error('VP cache unavailable')),
  };
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const state = await f.service.state('session', 'shipment-workspace');
    const confirmed = state.logistics?.shipments.find((s: any) => s.shipmentId === transferId);
    expect(confirmed).toMatchObject({
      shipmentId: transferId,
      kind: 'product',
      status: 2,
      received: '10',
    });
  } finally {
    warnSpy.mockRestore();
  }
});

it('uses stable shipmentId record binding for product shipment-receive retries so identical receipts deduplicate uploads', async () => {
  vi.stubEnv('VITE_PUBLIC_APP_URL', 'http://localhost:5173');
  const nowSec = Math.floor(Date.now() / 1000);
  const f = fixture(buyer, true, CompanyRole.RETAILER);
  const shipmentId = id('product-dedup-retry');
  const qrPayload = encodeShipmentQr({
    shipmentId: shipmentId as `0x${string}`,
    kind: 'product',
    chainId: 31337,
    ordersAddress: f.gateway.address,
    publicAppUrl: 'http://localhost:5173',
  });
  const read = f.gateway.read.getMockImplementation()!;
  f.gateway.read.mockImplementation(async (c, m, args) => {
    if (c === 'delivery' && m === 'custodyPolicy') return 1;
    if (c === 'custody' && m === 'getTransfer') {
      return { sender: outsider, recipient: buyer, quantity: '10', status: 1 };
    }
    return read(c, m, args);
  });

  await f.service.prepareLogistics('session', {
    operationId: '33333333-3333-4333-8333-333333333333',
    action: 'shipment-receive',
    shipmentId,
    kind: 'product',
    quantity: '10',
    occurredAt: 1000,
    qrPayload,
  });
  await f.service.prepareLogistics('session', {
    operationId: '44444444-4444-4444-8444-444444444444',
    action: 'shipment-receive',
    shipmentId,
    kind: 'product',
    quantity: '10',
    occurredAt: 1000,
    qrPayload,
  });

  expect(f.store.encryptAndStore).toHaveBeenCalledTimes(2);
  const [firstSerialized, firstKey] = f.store.encryptAndStore.mock.calls[0];
  const [secondSerialized, secondKey] = f.store.encryptAndStore.mock.calls[1];
  expect(firstKey).toBe(shipmentId);
  expect(secondKey).toBe(shipmentId);
  expect(secondSerialized).toBe(firstSerialized);
});

it('accepts CUSTODY_TRANSFER and PRODUCT_BATCH query filters on GET /api/orders/credential-vp', async () => {
  const f = fixture(buyer, true, CompanyRole.DISTRIBUTOR);
  const transferId = id('filter-transfer-1');
  const productBatchId = id('filter-batch-1');
  (f.service as any).custodyCredentialVp = {
    listRequests: vi.fn().mockResolvedValue({ requests: [] }),
  };
  const response = await request(f.app)
    .get(
      `/api/orders/credential-vp?resourceType=CUSTODY_TRANSFER&resourceId=${transferId}&batchId=${productBatchId}&credentialKind=PRODUCT_BATCH`,
    )
    .expect(200);
  expect(response.body).toEqual({ requests: [] });
});

it('includes item-level product credentialPanel for Retailer browse when no custody positions exist', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const f = fixture(buyer, true, CompanyRole.RETAILER);
  (f.service as any).custodyCredentialVp = {
    listForActor: vi.fn().mockResolvedValue([]),
  };
  const productBatchId = id('retailer-browse-product-batch');
  const productItemId = id('retailer-browse-product-item');
  const originalEvents = f.gateway.events.bind(f.gateway);
  f.gateway.events = vi.fn(async (contract: string, event: string, indexed?: unknown[]) => {
    if (contract === 'orders' && event === 'ItemListed') {
      return [
        {
          itemId: productItemId,
          batchId: productBatchId,
          seller,
          kind: 2,
          name: 'Artisan Dark Chocolate',
          unit: encodeBytes32String('each'),
          proposedBatch: productBatchId,
          active: true,
        },
      ];
    }
    return originalEvents(contract, event, indexed);
  });
  const originalRead = f.gateway.read.bind(f.gateway);
  f.gateway.read = vi.fn(async (contract: string, method: string, args: unknown[] = []) => {
    if (contract === 'orders' && method === 'getItem' && args[0] === productItemId) {
      return {
        itemId: productItemId,
        seller,
        kind: 2,
        name: 'Artisan Dark Chocolate',
        unit: encodeBytes32String('each'),
        proposedBatch: productBatchId,
        active: true,
      };
    }
    if (contract === 'products' && method === 'getProduct' && args[0] === productBatchId) {
      return {
        batchId: productBatchId,
        manufacturer: seller,
        totalQuantity: 310n,
        unit: encodeBytes32String('each'),
        producedAt: BigInt(nowSec - 3600),
        expiresAt: BigInt(nowSec + 86_400 * 30),
        status: 1,
        metadataHash: ZeroHash,
        publicCid: '',
      };
    }
    if (contract === 'products' && method === 'availableQuantity' && args[0] === productBatchId) {
      return 310n;
    }
    if (
      contract === 'products' &&
      method === 'productionRecordedAt' &&
      args[0] === productBatchId
    ) {
      return BigInt(nowSec - 3600);
    }
    if (contract === 'products' && method === 'productionLocation' && args[0] === productBatchId) {
      return ZeroHash;
    }
    if (contract === 'products' && method === 'getIngredientLinks' && args[0] === productBatchId) {
      return [];
    }
    if (
      contract === 'productCredentials' &&
      method === 'getByBatch' &&
      args[0] === productBatchId
    ) {
      return {
        credentialId: id('prod-cred-1'),
        issuer: seller,
        status: 1,
        issuedAt: BigInt(nowSec - 3600),
        expiresAt: BigInt(nowSec + 86_400 * 30),
      };
    }
    return originalRead(contract, method, args);
  });

  const state = (await f.service.state('valid', 'browse')) as any;
  const item = state.catalogue.find((entry: any) => entry.itemId === productItemId);
  expect(item).toBeTruthy();
  expect(item.credentialPanelResourceId).toBe(productBatchId);
  expect(item.credentialPanel?.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        credentialKind: 'PRODUCT_BATCH',
        holderRole: 'MANUFACTURER',
        holderWallet: seller,
        canRequestVp: true,
      }),
    ]),
  );
});

it('includes ingredient links for an unlisted product on Retailer browse', async () => {
  const f = fixture(buyer, true, CompanyRole.RETAILER);
  const productBatchId = id('unlisted-browse-product');
  const ingredientBatchId = id('unlisted-browse-ingredient');
  const events = f.gateway.events.bind(f.gateway);
  f.gateway.events = vi.fn(async (contract: string, event: string, indexed?: unknown[]) =>
    contract === 'products' && event === 'ProductCreated'
      ? [{ batchId: productBatchId, manufacturer: seller }]
      : events(contract, event, indexed),
  );
  const read = f.gateway.read.bind(f.gateway);
  f.gateway.read = vi.fn(async (contract: string, method: string, args: unknown[] = []) => {
    if (method === 'getProduct' && args[0] === productBatchId)
      return {
        manufacturer: seller,
        totalQuantity: 12n,
        unit: encodeBytes32String('each'),
        expiresAt: BigInt(Math.floor(Date.now() / 1000) + 86_400),
        status: 1,
        metadataHash: ZeroHash,
        publicCid: '',
      };
    if (method === 'productionRecordedAt') return 1n;
    if (method === 'productionLocation') return ZeroHash;
    if (method === 'getIngredientLinks')
      return args[0] === productBatchId ? [{ batchId: ingredientBatchId, quantity: 1n }] : [];
    if (method === 'getBatch' && args[0] === ingredientBatchId)
      return { supplier: seller, unit: encodeBytes32String('g'), status: 1, publicCid: '' };
    return read(contract, method, args);
  });

  const state = (await f.service.state('valid', 'browse')) as any;
  const item = state.catalogue.find((entry: any) => entry.batches.includes(productBatchId));
  expect(item.batchDetails[0].ingredientLinks).toEqual([
    expect.objectContaining({ batchId: ingredientBatchId, supplier: seller }),
  ]);
});

it('isolates unavailable location details in companyProfile without hiding healthy locations or ignoring integrity mismatches', async () => {
  const f = fixture(seller, true, CompanyRole.MANUFACTURER);
  const healthyLoc = id('healthy-location');
  const missingLoc = id('missing-location');
  const healthyCid = 'QmHealthyLocationCid1111111111111111111111111111';
  const missingCid = 'QmMissingLocationCid1111111111111111111111111111';
  const healthyPayload = JSON.stringify({
    label: 'Shah Alam Plant',
    address: 'Lot 10, Shah Alam',
    tracechainBinding: {
      chainId: f.gateway.chainId,
      contractAddress: f.gateway.address.toLowerCase(),
      owner: seller,
      recordId: healthyLoc.toLowerCase(),
      version: 1,
    },
  });
  const healthyHash = `0x${createHash('sha256').update(healthyPayload).digest('hex')}`;
  const missingHash = id('missing-location-hash');

  const originalEvents = f.gateway.events.bind(f.gateway);
  f.gateway.events = vi.fn(async (contract: string, event: string, indexed?: unknown[]) => {
    if (contract === 'orders' && event === 'LocationRegistered') {
      return [
        {
          location: healthyLoc,
          company: seller,
          detailsCid: healthyCid,
          detailsHash: healthyHash,
        },
        {
          location: missingLoc,
          company: seller,
          detailsCid: missingCid,
          detailsHash: missingHash,
        },
      ];
    }
    if (contract === 'orders' && event === 'OrderRequested') {
      return [{ orderId: id('unrelated-missing-order') }];
    }
    return originalEvents(contract, event, indexed);
  });
  const originalRead = f.gateway.read.bind(f.gateway);
  f.gateway.read = vi.fn(async (contract: string, method: string, args: unknown[] = []) => {
    if (contract === 'orders' && method === 'locationOwner') return seller;
    if (contract === 'orders' && method === 'locationDetailsHash')
      return args[0] === healthyLoc ? healthyHash : missingHash;
    if (contract === 'orders' && method === 'locationDetailsCid')
      return args[0] === healthyLoc ? healthyCid : missingCid;
    return originalRead(contract, method, args);
  });
  f.store.retrieveAndDecrypt = vi.fn(async (cid: string) => {
    if (cid === healthyCid) return healthyPayload;
    throw new CredentialRetrievalError(
      'IPFS_NETWORK_UNAVAILABLE',
      'The IPFS gateway is unreachable or timed out.',
    );
  });

  const profile = await f.service.companyProfile('valid');
  expect(profile.locations).toHaveLength(2);
  expect(profile.locations[0]).toMatchObject({
    location: healthyLoc,
    registeredLabel: 'Shah Alam Plant',
    label: 'Shah Alam Plant',
    address: 'Lot 10, Shah Alam',
  });
  expect(profile.locations[1]).toMatchObject({
    location: missingLoc,
    registeredLabel: 'Location details unavailable',
    label: 'Location details unavailable',
    address: undefined,
    detailsUnavailable: true,
  });

  // Integrity mismatches must still fail closed rather than being masked as unavailable.
  f.store.retrieveAndDecrypt = vi.fn(async () => JSON.stringify({ label: 'Tampered' }));
  await expect(f.service.companyProfile('valid', true)).rejects.toMatchObject({
    code: 'ENCRYPTED_RECORD_INTEGRITY_MISMATCH',
  });
});

it('filters custody offers by tab on the server, pages them, counts both tabs and hydrates only the page', async () => {
  const f = fixture();
  const offer = (n: number, status: string) => ({
    offerId: `0x${n.toString(16).padStart(64, '0')}`,
    status,
    createdAt: `2026-01-${String(n).padStart(2, '0')}T00:00:00.000Z`,
  });
  const all = [
    offer(1, 'RECEIVED'),
    offer(2, 'REQUESTED'),
    offer(3, 'ACCEPTED'),
    offer(4, 'CANCELLED'),
    offer(5, 'REQUESTED'),
  ];
  const service = f.service as unknown as {
    offers: () => unknown;
    offerView: (offer: { offerId: string }) => Promise<{ offerId: string; createdAt: string }>;
    listCustodyVpForSession: () => Promise<unknown[]>;
    listCustodyOffers: (
      sessionId: string,
      options: { page: number; pageSize: number; tab: 'current' | 'history' },
    ) => Promise<{
      offers: Array<{ offerId: string }>;
      pagination: { page: number; pageSize: number; total: number; counts: Record<string, number> };
    }>;
  };
  const list = vi.fn(async () => ({ offers: all, unavailableOffers: [] }));
  const hydrated: string[] = [];
  service.offers = () => ({ list });
  service.listCustodyVpForSession = async () => [];
  service.offerView = async (entry) => {
    hydrated.push(entry.offerId);
    return entry as { offerId: string; createdAt: string };
  };

  const first = await service.listCustodyOffers('s', { page: 1, pageSize: 2, tab: 'current' });
  expect(first.offers.map((entry) => entry.offerId)).toEqual([all[4]!.offerId, all[2]!.offerId]);
  expect(first.pagination).toEqual({
    page: 1,
    pageSize: 2,
    total: 3,
    counts: { current: 3, history: 2 },
  });
  expect(hydrated).toEqual([all[4]!.offerId, all[2]!.offerId]);

  const second = await service.listCustodyOffers('s', { page: 2, pageSize: 2, tab: 'current' });
  expect(second.offers.map((entry) => entry.offerId)).toEqual([all[1]!.offerId]);

  const history = await service.listCustodyOffers('s', { page: 9, pageSize: 2, tab: 'history' });
  expect(history.pagination.page).toBe(1);
  expect(history.offers.map((entry) => entry.offerId)).toEqual([all[3]!.offerId, all[0]!.offerId]);
  expect(list).toHaveBeenCalledWith('s', undefined);
});

describe('re-reading one batch after a confirmed write', () => {
  const unknownId = () =>
    Object.assign(new Error('InvalidInput'), { code: 'CALL_EXCEPTION', data: '0xb4fa3fb3' });

  it('returns a Supplier batch the event index does not have yet, and 404 to anyone else', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    f.gateway.events.mockResolvedValue([]);
    const url = `/api/orders/supplier-inventory/${batchId}`;
    const { body } = await request(f.app).get(url).expect(200);
    expect(body.catalogue).toHaveLength(1);
    expect(body.catalogue[0]).toMatchObject({ batches: [batchId], seller, kind: 1 });
    expect(body.supplierStock).toEqual([
      expect.objectContaining({ batchId, availableQuantity: '200000' }),
    ]);

    const foreign = await request(fixture(outsider, true, CompanyRole.SUPPLIER).app)
      .get(url)
      .expect(404);
    expect(foreign.body).not.toHaveProperty('catalogue');
    await request(fixture(seller, true, CompanyRole.MANUFACTURER).app)
      .get(url)
      .expect(404);
    f.gateway.read.mockRejectedValueOnce(unknownId());
    await request(f.app).get(url).expect(404);
    f.gateway.read.mockRejectedValueOnce(new Error('RPC unavailable'));
    await request(f.app).get(url).expect(503);
  });

  it('skips other batches custody positions and the detail reads of their orders', async () => {
    const f = fixture(seller, true, CompanyRole.SUPPLIER);
    const [own, other] = [id('own-position'), id('other-position')];
    f.gateway.events.mockImplementation(async (_contract, name) =>
      name === 'ItemListed'
        ? [
            { itemId, batchId },
            { itemId: id('other-item'), batchId: id('other-batch') },
          ]
        : name === 'OrderRequested'
          ? [{ orderId, seller }]
          : name === 'CustodyPositionCreated'
            ? ([
                { positionId: own, batchId },
                { positionId: other, batchId: id('other-batch') },
              ] as any)
            : [],
    );
    const read = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (contract, method) => {
      if (method === 'custodyPolicy') return 1;
      if (method === 'getPosition')
        return { position: { batchId, supplier: seller, distributor: buyer } } as any;
      // The supplier's only order is for another item.
      if (method === 'getOrder') return { seller, itemId: id('other-item') } as any;
      return read(contract, method);
    });
    await request(f.app).get(`/api/orders/supplier-inventory/${batchId}`).expect(200);
    const reads = f.gateway.read.mock.calls as unknown as [string, string, string[]?][];
    expect(reads.filter(([, method]) => method === 'getPosition').map((call) => call[2])).toEqual([
      [own],
    ]);
    // OrderRequested names no item, so one getOrder per order is the least that can tell them apart.
    expect(reads.filter(([, method]) => method === 'getOrder')).toHaveLength(1);
    expect(reads.map(([, method]) => method)).not.toContain('requestedBatch');
  });

  it('returns one product batch to its Manufacturer only', async () => {
    const product = (actor: string) => {
      const f = fixture(actor, true, CompanyRole.MANUFACTURER);
      const read = f.gateway.read.getMockImplementation()!;
      f.gateway.read.mockImplementation(async (contract, method) => {
        if (method === 'getProduct')
          return {
            manufacturer: seller,
            unit: encodeBytes32String('box'),
            totalQuantity: '5',
            producedAt: '1',
            expiresAt: '2',
            status: '1',
          } as any;
        if (method === 'getIngredientLinks') return [{ batchId, quantity: '3' }] as any;
        return read(contract, method);
      });
      return request(f.app).get(`/api/orders/product-batches/${batchId}`);
    };
    const { body } = await product(seller).expect(200);
    expect(body.actorWallet).toBe(seller);
    expect(body.productBatch).toMatchObject({
      batchId,
      manufacturer: seller,
      manufacturerName: 'Verified Supplier',
      producedAt: 1,
      status: 1,
      ingredients: [{ batchId, quantity: '3' }],
    });
    const foreign = await product(outsider).expect(404);
    expect(foreign.body).not.toHaveProperty('productBatch');
  });
});

describe('re-reading one company record after a confirmed write', () => {
  const location = id('private-location');

  it('returns the current label of a location to its owner only, without a transaction', async () => {
    const f = fixture(buyer, true, CompanyRole.MANUFACTURER);
    f.gateway.events.mockResolvedValue([]);
    remoteUploads(f);
    const read = f.gateway.read.getMockImplementation()!;
    let owner = buyer;
    let saved = { hash: ZeroHash, cid: '' };
    f.gateway.read.mockImplementation(async (contract, method) => {
      if (method === 'locationOwner') return owner;
      if (method === 'locationDetailsHash') return saved.hash;
      if (method === 'locationDetailsCid') return saved.cid;
      return read(contract, method);
    });
    const url = `/api/orders/profile/locations/${location}`;
    await request(f.app)
      .patch(url)
      .send({ expectedHash: ZeroHash, label: 'Loading bay' })
      .expect(200);
    const args = f.gateway.prepare.mock.calls.at(-1)![3] as string[];
    saved = { hash: args[2], cid: args[3] };
    const { body } = await request(f.app).get(url).expect(200);
    expect(body.location).toMatchObject({
      location,
      label: 'Loading bay',
      contentHash: saved.hash,
      warehouse: false,
    });
    expect(body.location).not.toHaveProperty('detailsUnavailable');
    // A hash with no content reference is the one case that yields a stand-in label.
    saved = { hash: id('unstored'), cid: '' };
    const unread = await request(f.app).get(url).expect(200);
    expect(unread.body.location.detailsUnavailable).toBe(true);
    owner = outsider;
    const foreign = await request(f.app).get(url).expect(404);
    owner = ZeroAddress;
    const missing = await request(f.app).get(url).expect(404);
    expect(foreign.body).toEqual(missing.body);
  });

  it('returns a product presentation to its Manufacturer only', async () => {
    const product = (actor: string) => {
      const f = fixture(actor, true, CompanyRole.MANUFACTURER);
      const read = f.gateway.read.getMockImplementation()!;
      f.gateway.read.mockImplementation(async (contract, method) => {
        if (method === 'getProduct') return { manufacturer: seller } as any;
        return read(contract, method);
      });
      return request(f.app).get(`/api/orders/catalogue/products/${batchId}`);
    };
    const { body } = await product(seller).expect(200);
    expect(body).toMatchObject({ batchId, presentationHash: ZeroHash });
    const foreign = await product(outsider).expect(404);
    expect(foreign.body).not.toHaveProperty('presentationHash');
  });
});
