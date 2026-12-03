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
