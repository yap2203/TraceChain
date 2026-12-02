import { afterEach, expect, it, vi } from 'vitest';
import { getOrders } from './orders.api';
import { beginTransaction, dismissTransactionResult } from '../blockchain/transaction-progress';

afterEach(() => {
  dismissTransactionResult();
  vi.unstubAllGlobals();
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
