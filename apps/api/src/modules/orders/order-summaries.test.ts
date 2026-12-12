import { afterEach, expect, it, vi } from 'vitest';
import { encodeBytes32String, id } from 'ethers';
import { OrderSummaryReader, type OrderListQuery } from './order-summaries.js';
import { ReadModelGateway, clearReadModel } from './read-model.js';

const actor = '0x1000000000000000000000000000000000000001';
const buyer = '0x2000000000000000000000000000000000000002';
const orderId = id('benchmark-order'),
  itemId = id('benchmark-item');
const query: OrderListQuery = {
  page: 1,
  pageSize: 10,
  direction: 'received',
  search: '',
  status: 'all',
  sort: 'newest',
};
afterEach(() => clearReadModel());

function fixture(cached: boolean) {
  let status = 1;
  const read = vi.fn(async (_contract: string, method: string) => {
    if (method === 'getOrder')
      return { buyer, seller: actor, itemId, status, expiresAt: 2_000_000_000 };
    if (method === 'getItem')
      return { name: 'Ingredient', kind: 1, unit: encodeBytes32String('kg') };
    if (method === 'requestDecision') return { status: 0 };
    return 0;
  });
  const inner = {
    chainId: 11155111,
    address: actor,
    read,
    events: vi.fn(async (_contract: string, event: string) =>
      event === 'OrderRequested' ? [{ orderId, buyer, seller: actor, blockNumber: 1 }] : [],
    ),
    prepare: vi.fn(),
    encode: vi.fn(),
    syncEvents: vi.fn(async () => {}),
  };
  const gateway = cached ? new ReadModelGateway(inner) : inner;
  const reader = new OrderSummaryReader(gateway);
  return {
    reader,
    read,
    gateway,
    inner,
    setStatus: (value: number) => {
      status = value;
    },
  };
}

it.each(['SUPPLIER', 'MANUFACTURER', 'RETAILER', 'DISTRIBUTOR'])(
  'reconciles only the exact authorized confirmed order for %s without a history rebuild',
  async (role) => {
    const f = fixture(false);
    const result = await f.reader.confirmed(role === 'SUPPLIER' ? actor : buyer, role, orderId);
    expect(result?.orderId).toBe(orderId);
    expect(f.inner.events).toHaveBeenCalledExactlyOnceWith('orders', 'OrderRequested', [orderId]);
    expect(f.inner.prepare).not.toHaveBeenCalled();
  },
);

it('does not expose a foreign order or skip a failed targeted event read', async () => {
  const f = fixture(false);
  expect(
    await f.reader.confirmed('0x3000000000000000000000000000000000000003', 'RETAILER', orderId),
  ).toBeUndefined();
  f.inner.events.mockRejectedValueOnce(new Error('RPC unavailable'));
  await expect(f.reader.confirmed(buyer, 'MANUFACTURER', orderId)).rejects.toThrow(
    'RPC unavailable',
  );
});

it('waits for the matching confirmed event and transaction without returning private fields', async () => {
  const f = fixture(false);
  expect(await f.reader.confirmed(buyer, 'MANUFACTURER', orderId, id('tx'))).toBeUndefined();
  f.inner.events.mockResolvedValueOnce([
    { orderId, buyer, seller: actor, blockNumber: 2, transactionHash: id('tx') },
  ] as any);
  const row = await f.reader.confirmed(buyer, 'MANUFACTURER', orderId, id('tx'));
  expect(row?.transactionHash).toBe(id('tx'));
  expect(row).not.toHaveProperty('encryptedCid');
  expect(row).not.toHaveProperty('details');
});

it('reduces repeat summary builds from 12 contract reads to 6 with the existing display cache', async () => {
  const uncached = fixture(false);
  await uncached.reader.list(actor, 'SUPPLIER', query);
  uncached.reader.invalidate();
  await uncached.reader.list(actor, 'SUPPLIER', query);
  expect(uncached.read).toHaveBeenCalledTimes(12);
  const cached = fixture(true);
  await cached.reader.list(actor, 'SUPPLIER', query);
  cached.reader.invalidate();
  await cached.reader.list(actor, 'SUPPLIER', query);
  expect(cached.read).toHaveBeenCalledTimes(6);
  cached.setStatus(2);
  await cached.gateway.read('orders', 'getOrder', [orderId]);
  expect(cached.read).toHaveBeenCalledTimes(7); // Actions still read live.
  const refreshed = await cached.reader.list(actor, 'SUPPLIER', { ...query, refresh: true });
  expect(refreshed.orders[0].status).toBe(2);
  expect(cached.read).toHaveBeenCalledTimes(13);
});

it('re-reads from the read model, not the chain, on refresh=sync', async () => {
  const f = fixture(true);
  await f.reader.list(actor, 'SUPPLIER', query);
  const reads = f.read.mock.calls.length;
  await f.reader.list(actor, 'SUPPLIER', { ...query, refresh: 'sync' });
  expect(f.read.mock.calls.length).toBe(reads);
});

it('does not turn event-sync failure into cache success or hide live RPC failures', async () => {
  const f = fixture(true);
  await f.reader.list(actor, 'SUPPLIER', query);
  f.inner.syncEvents.mockRejectedValue(new Error('sync failed'));
  // Force the existing sync freshness interval to elapse without real waits.
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6_000);
  f.read.mockRejectedValue(new Error('RPC unavailable'));
  try {
    await expect(f.reader.list(actor, 'SUPPLIER', { ...query, refresh: true })).rejects.toThrow(
      'RPC unavailable',
    );
  } finally {
    vi.restoreAllMocks();
  }
});

it('does not start another event scan while the last one failed recently, and recovers after', async () => {
  const f = fixture(true);
  const gateway = f.gateway as ReadModelGateway;
  f.inner.syncEvents.mockRejectedValue(new Error('429'));
  await expect(gateway.syncEvents()).rejects.toThrow('429');
  const scans = f.inner.syncEvents.mock.calls.length;
  for (let call = 0; call < 5; call += 1) await expect(gateway.syncEvents()).rejects.toThrow('429');
  expect(f.inner.syncEvents).toHaveBeenCalledTimes(scans); // gate retries add no provider load
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 3_000);
  f.inner.syncEvents.mockResolvedValue(undefined);
  try {
    await expect(gateway.syncEvents()).resolves.toBeUndefined();
    expect(f.inner.syncEvents).toHaveBeenCalledTimes(scans + 1);
  } finally {
    vi.restoreAllMocks();
  }
});

it('reuses the workspace action snapshot when opening an order list without another history read', async () => {
  const f = fixture(false);
  const actions = await f.reader.actions(actor, 'SUPPLIER');
  expect(actions.value).toHaveLength(1);
  const reads = f.read.mock.calls.length;
  const scans = f.inner.events.mock.calls.length;
  const list = await f.reader.list(actor, 'SUPPLIER', query);
  expect(list.orders[0].orderId).toBe(orderId);
  expect(list.pagination.counts.attention).toBe(1);
  expect(f.read).toHaveBeenCalledTimes(reads);
  expect(f.inner.events).toHaveBeenCalledTimes(scans);
});
