import { id, ZeroAddress, ZeroHash } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { CompanyRole } from '@tracechain/shared';
import { OrdersService } from './orders.service.js';
import { readBusinessTraceability } from './business-traceability.js';

const maker = '0x1000000000000000000000000000000000000001',
  buyer = '0x2000000000000000000000000000000000000002',
  carrier = '0x3000000000000000000000000000000000000003',
  supplier = '0x4000000000000000000000000000000000000004';
const productId = id('product'),
  ingredientId = id('ingredient'),
  reference = id('request'),
  location = id('site');
function fixture(actor = carrier, role = CompanyRole.DISTRIBUTOR) {
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const auth = {
    getSession: vi.fn(async () => ({
      authenticated: true,
      authorizationReady: true,
      address: actor,
      role,
    })),
  };
  const records = new Map<string, any>();
  const repo = {
    findPrivate: vi.fn(async (_kind: string, key: string) => records.get(key)),
    savePrivate: vi.fn(async (_kind: string, record: any) => {
      records.set(record.id, record);
    }),
  };
  const pins = new Map<string, string>();
  const store = {
    retrieveAndDecrypt: vi.fn(async (cid: string) => {
      const value = pins.get(cid);
      if (value === undefined) throw new Error('Pin unavailable');
      return value;
    }),
    encryptAndStore: vi.fn(async (text: string) => {
      const cid = `encrypted-${pins.size}`;
      pins.set(cid, text);
      return { cid, payload: { ciphertext: text } };
    }),
    decrypt: vi.fn(async (payload: any) => payload.ciphertext),
  };
  let locationReference = { contentHash: ZeroHash, encryptedCid: '' };
  let delivery = { mode: 1, stage: 3, distributor: carrier, batchId: productId };
  const gateway = {
    chainId: 31337,
    address: maker,
    events: vi.fn(async (_contract: string, event: string) =>
      event === 'LocationRegistered'
        ? [{ location, company: carrier, detailsHash: id('unknown-label') }]
        : [],
    ),
    read: vi.fn(async (contract: string, method: string) => {
      if (method === 'getOrder')
        return { seller: maker, buyer, expiresAt, proposedBatch: productId };
      if (method === 'productDeliveryPolicy') return 1;
      if (contract === 'productDelivery' && method === 'get') return delivery;
      if (method === 'locationOwner') return carrier;
      if (method === 'locationDetailsHash') return locationReference.contentHash;
      if (method === 'locationDetailsCid') return locationReference.encryptedCid;
      if (method === 'custodyPolicy') return 1;
      if (method === 'warehouses') return { distributor: carrier };
      return 0;
    }),
    prepare: vi.fn(async () => ({ chainId: 31337, to: maker, data: '0x01', value: '0x0' })),
  };
  const service = new OrdersService(auth as any, gateway, store as any, repo as any);
  return {
    service,
    auth,
    gateway,
    store,
    records,
    reference: () => locationReference,
    mineLocation: () => {
      const args = (
        gateway.prepare.mock.calls.at(-1) as unknown as [string, string, string, string[]]
      )[3];
      locationReference = { contentHash: args[2], encryptedCid: args[3] };
    },
    delivery,
    setDelivery: (value: typeof delivery) => {
      delivery = value;
    },
  };
}
describe('company-owned location profile', () => {
  it.each([CompanyRole.SUPPLIER, CompanyRole.MANUFACTURER, CompanyRole.RETAILER])(
    'reconciles an exact confirmed location for %s after delayed indexing',
    async (role) => {
      const f = fixture(carrier, role);
      await f.service.updateLocationLabel('s', location, 'New site', '10 Site Road', ZeroHash);
      f.mineLocation();
      const transactionHash = id('location-transaction');
      f.gateway.events.mockResolvedValueOnce([]);
      await expect(
        f.service.confirmedCompanyLocation('s', location, transactionHash),
      ).rejects.toMatchObject({ code: 'LOCATION_INDEX_PENDING' });
      f.gateway.events.mockResolvedValueOnce([
        { location, company: carrier, detailsHash: id('unknown-label'), transactionHash },
      ] as any);
      const result = await f.service.confirmedCompanyLocation('s', location, transactionHash);
      expect(result.location).toMatchObject({
        location,
        label: 'New site',
        address: '10 Site Road',
        warehouse: false,
      });
      expect(f.gateway.events).toHaveBeenLastCalledWith('orders', 'LocationRegistered', [
        location,
        carrier,
      ]);
      expect(f.gateway.prepare).toHaveBeenCalledTimes(1);
    },
  );
  it('waits for the warehouse registration event as well as the location, without weakening confirmation policy', async () => {
    const f = fixture();
    const transactionHash = id('location-transaction'),
      warehouseTransaction = id('warehouse-transaction');
    f.gateway.events.mockImplementation(async (_contract, name) =>
      name === 'LocationRegistered'
        ? ([
            { location, company: carrier, detailsHash: id('unknown-label'), transactionHash },
          ] as any)
        : [],
    );
    await expect(
      f.service.confirmedCompanyLocation('s', location, transactionHash, warehouseTransaction),
    ).rejects.toMatchObject({ code: 'LOCATION_INDEX_PENDING' });
    f.gateway.events.mockImplementation(async (_contract, name) =>
      name === 'LocationRegistered'
        ? ([
            { location, company: carrier, detailsHash: id('unknown-label'), transactionHash },
          ] as any)
        : ([{ location, distributor: carrier, transactionHash: warehouseTransaction }] as any),
    );
    expect(
      (
        await f.service.confirmedCompanyLocation(
          's',
          location,
          transactionHash,
          warehouseTransaction,
        )
      ).location.warehouse,
    ).toBe(true);
  });
  it('never converts RPC failures, wrong transaction references or another company into a verified location', async () => {
    const f = fixture(),
      transactionHash = id('location-transaction');
    f.gateway.events.mockRejectedValueOnce(new Error('RPC unavailable'));
    await expect(
      f.service.confirmedCompanyLocation('s', location, transactionHash),
    ).rejects.toThrow('RPC unavailable');
    await expect(
      f.service.confirmedCompanyLocation('s', location, transactionHash),
    ).rejects.toMatchObject({ code: 'LOCATION_INDEX_PENDING' });
    f.gateway.events.mockResolvedValueOnce([{ location, company: buyer, transactionHash }] as any);
    await expect(
      f.service.confirmedCompanyLocation('s', location, transactionHash),
    ).rejects.toMatchObject({ code: 'LOCATION_INDEX_PENDING' });
    expect(f.gateway.prepare).not.toHaveBeenCalled();
  });
  it('stores the address in encrypted metadata, preserves it on label-only edits and keeps it out of another company profile', async () => {
    const f = fixture();
    await f.service.updateLocationLabel(
      's',
      location,
      'Warehouse North',
      '10 Warehouse Road\nKuala Lumpur',
      ZeroHash,
    );
    expect((await f.service.companyProfile('s')).locations[0].address).toBeUndefined();
    f.mineLocation();
    expect(f.store.encryptAndStore).toHaveBeenCalledWith(
      expect.stringContaining('10 Warehouse Road'),
      expect.any(String),
    );
    expect((await f.service.companyProfile('s')).locations[0]).toMatchObject({
      address: '10 Warehouse Road\nKuala Lumpur',
      label: 'Warehouse North',
    });
    await f.service.updateLocationLabel(
      's',
      location,
      'Warehouse East',
      undefined,
      f.reference().contentHash,
    );
    f.mineLocation();
    expect((await f.service.companyProfile('s')).locations[0]).toMatchObject({
      address: '10 Warehouse Road\nKuala Lumpur',
      label: 'Warehouse East',
    });
    f.auth.getSession.mockResolvedValue({
      authenticated: true,
      authorizationReady: true,
      address: buyer,
      role: CompanyRole.RETAILER,
    });
    expect((await f.service.companyProfile('s')).locations).toEqual([]);
    await expect(
      f.service.updateLocationLabel('s', location, 'Foreign', 'Private road', ZeroHash),
    ).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
  });
  it('edits the owner’s display label without changing the chain location or making a transaction', async () => {
    const f = fixture();
    await f.service.updateLocationLabel('s', location, 'Warehouse North', undefined, ZeroHash);
    f.mineLocation();
    const profile = await f.service.companyProfile('s');
    expect(profile.locations[0]).toMatchObject({
      location,
      label: 'Warehouse North',
      warehouse: true,
    });
    expect(f.gateway.prepare).toHaveBeenCalledTimes(1);
  });
  it('rejects another company’s location before persisting anything', async () => {
    const f = fixture(buyer, CompanyRole.RETAILER);
    await expect(
      f.service.updateLocationLabel('s', location, 'Foreign', undefined, ZeroHash),
    ).rejects.toMatchObject({
      code: 'RESOURCE_NOT_FOUND',
    });
    expect(f.store.encryptAndStore).not.toHaveBeenCalled();
  });
});
describe('public-fact traceability projection', () => {
  function graph(role = 'SUPPLIER', actor = supplier) {
    const state = {
      actor,
      role,
      warehouseSupported: true,
      productDeliverySupported: true,
      orders: [],
      shipments: [],
      companies: [{ wallet: buyer, role: 'RETAILER' }],
      catalogue: [
        {
          itemId: id('ingredient-item'),
          seller: supplier,
          kind: 1,
          name: 'Registered flour',
          unit: 'kg',
          batchReference: 'FLOUR-1',
          batches: [ingredientId],
        },
        {
          itemId: id('product-item'),
          seller: maker,
          kind: 2,
          name: 'Registered bread',
          unit: 'each',
          batchReference: 'BREAD-1',
          batches: [productId],
        },
      ],
    };
    const gateway = {
      chainId: 31337,
      address: maker,
      prepare: vi.fn(async () => ({ chainId: 31337, to: maker, data: '0x01', value: '0x0' })),
      events: vi.fn(async (_contract: string, event: string) =>
        event === 'TransferCreated' ? [{ transferId: reference, productBatchId: productId }] : [],
      ),
      read: vi.fn(async (_contract: string, method: string) => {
        if (method === 'getIngredientLinks') return [{ batchId: ingredientId, quantity: '10' }];
        if (method === 'getProduct')
          return {
            manufacturer: maker,
            totalQuantity: '20',
            producedAt: 100,
            status: 1,
            encryptedCid: 'SECRET',
          };
        if (method === 'getBatch')
          return {
            supplier,
            producedAt: 90,
            expiresAt: 2_000_000_000,
            status: 1,
            encryptedCid: 'SECRET',
            exactSourceFacility: 'CONFIDENTIAL',
          };
        if (method === 'getTransfer')
          return {
            productBatchId: productId,
            sender: maker,
            recipient: buyer,
            quantity: '20',
            usable: '20',
            status: 2,
            dispatchedAt: 200,
            shipmentCid: 'SECRET',
          };
        if (method === 'productDeliveryCarrier') return carrier;
        return ZeroAddress;
      }),
    };
    return { state, gateway };
  }
  const names = async () =>
    new Map([
      [supplier.toLowerCase(), 'Supplier'],
      [maker.toLowerCase(), 'Manufacturer'],
      [buyer.toLowerCase(), 'Retailer'],
      [carrier.toLowerCase(), 'Distributor'],
    ]);
  it('uses the exact batch metadata when catalogue entries aggregate multiple batches', async () => {
    const f = graph();
    (f.state.catalogue[0] as any).batchSummaries = {
      [ingredientId]: { name: 'Exact flour batch', batchReference: 'EXACT-FLOUR' },
    };
    (f.state.catalogue[1] as any).batchSummaries = {
      [productId]: { name: 'Exact bread batch', batchReference: 'EXACT-BREAD' },
    };
    const result = await readBusinessTraceability(f.gateway, f.state, {}, names);
    expect(result.routes[0].ingredients[0]).toMatchObject({
      name: 'Exact flour batch',
      reference: 'EXACT-FLOUR',
    });
    expect(result.routes[0].name).toBe('Exact bread batch');
    expect(
      result.routes[0].stages.find((stage) => stage.id === 'production')?.records[0],
    ).toMatchObject({ product: 'Exact bread batch', reference: 'EXACT-BREAD' });
  });
  it('follows a Supplier ingredient into a product and actual Retailer receipt without private fields', async () => {
    const f = graph();
    const result = await readBusinessTraceability(f.gateway, f.state, {}, names);
    expect(result.routes[0].stages.map((stage) => stage.state)).toEqual([
      'recorded',
      'not-recorded',
      'recorded',
      'recorded',
      'recorded',
    ]);
    expect(result.routes[0].ingredients[0].quantityUsed).toBe('10');
    expect(JSON.stringify(result)).not.toMatch(
      /SECRET|CONFIDENTIAL|encryptedCid|shipmentCid|exactSourceFacility/,
    );
  });
  it('keeps a missing downstream journey unrecorded rather than inventing completed stages', async () => {
    const f = graph();
    f.gateway.read.mockImplementation(async (_contract, method) =>
      method === 'getIngredientLinks'
        ? []
        : method === 'getBatch'
          ? { supplier, producedAt: 90, expiresAt: 2_000_000_000, status: 1 }
          : ({} as any),
    );
    const result = await readBusinessTraceability(f.gateway, f.state, {}, names);
    expect(result.routes[0].productBatchId).toBeNull();
    expect(result.routes[0].stages.slice(1).every((stage) => stage.state === 'not-recorded')).toBe(
      true,
    );
  });
  it('does not offer another Supplier’s ingredient or an unrelated Retailer product as a root', async () => {
    const foreign = graph('SUPPLIER', carrier);
    expect(
      (await readBusinessTraceability(foreign.gateway, foreign.state, {}, names)).roots,
    ).toEqual([]);
    const retailer = graph('RETAILER', buyer);
    expect(
      (await readBusinessTraceability(retailer.gateway, retailer.state, {}, names)).roots,
    ).toEqual([]);
  });
});

it('recovers confirmed location metadata with a missing/corrupt business journal and refuses stale edits before upload', async () => {
  const f = fixture();
  const prepared = await f.service.updateLocationLabel(
    's',
    location,
    'Private warehouse',
    'Private road',
    ZeroHash,
  );
  expect(prepared.state).toBe('TRANSACTION_REQUIRED');
  expect(f.records.size).toBe(0);
  f.mineLocation();
  const retired = {
    findPrivate: vi.fn().mockRejectedValue(new Error('Corrupt business journal')),
    savePrivate: vi.fn(),
  };
  const restarted = new OrdersService(
    f.auth as never,
    f.gateway as never,
    f.store as never,
    retired as never,
  );
  expect((await restarted.companyProfile('s')).locations[0]).toMatchObject({
    label: 'Private warehouse',
    address: 'Private road',
    contentHash: f.reference().contentHash,
  });
  expect(retired.findPrivate).not.toHaveBeenCalled();
  const uploads = f.store.encryptAndStore.mock.calls.length;
  expect(
    (
      await restarted.updateLocationLabel(
        's',
        location,
        'Private warehouse',
        'Private road',
        ZeroHash,
      )
    ).state,
  ).toBe('COMPLETE');
  await expect(
    restarted.updateLocationLabel('s', location, 'Stale overwrite', 'Private road', ZeroHash),
  ).rejects.toMatchObject({ code: 'LOCATION_DETAILS_CHANGED' });
  expect(f.store.encryptAndStore).toHaveBeenCalledTimes(uploads);
  f.store.retrieveAndDecrypt.mockRejectedValueOnce(new Error('Missing location pin'));
  await expect(restarted.companyProfile('s')).rejects.toMatchObject({
    code: 'ENCRYPTED_RECORD_UNAVAILABLE',
  });
  expect(retired.savePrivate).not.toHaveBeenCalled();
});
it('loads the initial location from the configured signed-manifest source without application JSON', async () => {
  const f = fixture();
  const initialLocation = vi.fn(async () => ({
    name: 'Registered site',
    address: 'Registered private road',
  }));
  const retired = {
    findPrivate: vi.fn().mockRejectedValue(new Error('Corrupt local application')),
  };
  const service = new OrdersService(
    f.auth as never,
    f.gateway as never,
    f.store as never,
    retired as never,
    undefined,
    undefined,
    undefined,
    initialLocation,
  );
  const profile = await service.companyProfile('s');
  expect(profile.initialLocationName).toBe('Registered site');
  expect(profile.initialLocationAddress).toBe('Registered private road');
  expect(initialLocation).toHaveBeenCalledExactlyOnceWith(carrier);
  expect(retired.findPrivate).not.toHaveBeenCalled();
});
