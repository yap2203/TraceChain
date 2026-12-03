import { afterEach, expect, it, vi } from 'vitest';
import { getOrders, getConfirmedCompanyLocation, invalidateLocationCaches } from './orders.api';
import { beginTransaction, dismissTransactionResult } from '../blockchain/transaction-progress';

afterEach(() => {
  dismissTransactionResult();
  vi.unstubAllGlobals();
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
  expect(urls().map((url) => url.includes('refresh=1'))).toEqual([
    false,
    true,
    false,
    true,
    true,
    false,
  ]);
});
