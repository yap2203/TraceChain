import { afterEach, expect, it, vi } from 'vitest';
import { resetAuthRequestScope, synchronizeAuthRequestScope } from '../auth/auth-request-scope';
import {
  getOrders,
  getCustodyOffers,
  getInformationRequests,
  getConfirmedCompanyLocation,
  invalidateLocationCaches,
  invalidateOrderCaches,
  getConfirmedOrder,
} from './orders.api';
import { beginTransaction, dismissTransactionResult } from '../blockchain/transaction-progress';

afterEach(() => {
  resetAuthRequestScope();
  dismissTransactionResult();
  vi.unstubAllGlobals();
});

it('coalesces same-session reads only while they are in flight', async () => {
  const completions: ((response: Response) => void)[] = [];
  const fetch = vi.fn(() => new Promise<Response>((resolve) => completions.push(resolve)));
  vi.stubGlobal('fetch', fetch);

  const firstOffers = getCustodyOffers();
  const duplicateOffers = getCustodyOffers();
  const firstRequests = getInformationRequests();
  const duplicateRequests = getInformationRequests();
  expect(fetch).toHaveBeenCalledTimes(2);
  completions[0](Response.json({ offers: [] }));
  completions[1](Response.json({ requests: [] }));
  await Promise.all([firstOffers, duplicateOffers, firstRequests, duplicateRequests]);

  synchronizeAuthRequestScope('0x' + '1'.repeat(40));
  const otherSessionOffers = getCustodyOffers();
  expect(fetch).toHaveBeenCalledTimes(3);
  completions[2](Response.json({ offers: [] }));
  await otherSessionOffers;

  const freshOffers = getCustodyOffers();
  expect(fetch).toHaveBeenCalledTimes(4);
  completions[3](Response.json({ offers: [] }));
  await freshOffers;

  const failedOffers = getCustodyOffers();
  const duplicateFailedOffers = getCustodyOffers();
  expect(fetch).toHaveBeenCalledTimes(5);
  completions[4](Response.json({ error: { message: 'Unavailable' } }, { status: 503 }));
  await expect(Promise.all([failedOffers, duplicateFailedOffers])).rejects.toThrow('Unavailable');
  const retryOffers = getCustodyOffers();
  expect(fetch).toHaveBeenCalledTimes(6);
  completions[5](Response.json({ offers: [] }));
  await retryOffers;
});

it('invalidates stale order-list reads after a write and reconciles via an authenticated GET', async () => {
  const completions: ((response: Response) => void)[] = [];
  const fetch = vi.fn(() => new Promise<Response>((resolve) => completions.push(resolve)));
  vi.stubGlobal('fetch', fetch);
  const old = getOrders('order-list', { page: 1 });
  invalidateOrderCaches();
  const fresh = getOrders('order-list', { page: 1, refresh: true });
  completions[0](Response.json({ orders: [] }));
  await Promise.resolve();
  await Promise.resolve();
  completions[1](Response.json({ orders: [{ orderId: 'confirmed-request' }] }));
  expect((await old).orders).toEqual([{ orderId: 'confirmed-request' }]);
  expect((await fresh).orders).toEqual([{ orderId: 'confirmed-request' }]);
  fetch.mockImplementation(async () => Response.json({ order: { orderId: 'confirmed-request' } }));
  await getConfirmedOrder('confirmed-request', 'transaction-hash');
  expect(fetch).toHaveBeenLastCalledWith(
    expect.stringContaining('/confirmed/confirmed-request?transactionHash=transaction-hash'),
    expect.objectContaining({ method: 'GET', credentials: 'include', body: undefined }),
  );
});

it('invalidates location/warehouse selectors and prevents an older scoped read from restoring an empty list', async () => {
  const completions: ((response: Response) => void)[] = [];
  const fetch = vi.fn(() => new Promise<Response>((resolve) => completions.push(resolve)));
  vi.stubGlobal('fetch', fetch);
  const old = getOrders('shipment-workspace');
  invalidateLocationCaches();
  const fresh = getOrders('shipment-workspace', { refresh: true });
  completions[0](Response.json({ locations: [] }));
  await Promise.resolve();
  await Promise.resolve();
  completions[1](Response.json({ locations: [{ location: 'confirmed-site' }] }));
  expect((await fresh).locations).toEqual([{ location: 'confirmed-site' }]);
  expect((await old).locations).toEqual([{ location: 'confirmed-site' }]);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('reconciles receipt references with authenticated read-only requests, never a registration POST', async () => {
  const fetch = vi.fn(async () => Response.json({ location: { location: 'site' } }));
  vi.stubGlobal('fetch', fetch);
  await getConfirmedCompanyLocation('site', 'location-tx', 'warehouse-tx');
  expect(fetch).toHaveBeenCalledWith(
    expect.stringContaining(
      '/profile/locations/site?transactionHash=location-tx&warehouseTransaction=warehouse-tx',
    ),
    expect.objectContaining({ method: 'GET', credentials: 'include', body: undefined }),
  );
});

it('reads each view fresh once after a confirmed transaction', async () => {
  const fetch = vi.fn(async (_input: unknown) => Response.json({ orders: [] }));
  vi.stubGlobal('fetch', fetch);
  const urls = () => fetch.mock.calls.map(([input]) => String(input));
  await getOrders('order-detail');
  beginTransaction().succeed();
  await getOrders('order-detail');
  await getOrders('order-detail');
  await getOrders('catalogue');
  await getOrders('order-list', { page: 1 });
  await getOrders('order-list', { page: 2 });
  // Views poll with "sync" (event index caught up, unchanged records served); order lists take "1".
  expect(urls().map((url) => new URL(url).searchParams.get('refresh'))).toEqual([
    null,
    'sync',
    null,
    'sync',
    '1',
    null,
  ]);
});
