import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetAuthRequestScope } from '../auth/auth-request-scope';
import { recordConfirmedBlock } from '../blockchain/min-block';
import { clearReadCache } from '../workspaces/shared/read-cache';
import { getOrders, invalidateOrderCaches } from './orders.api';

beforeEach(() => {
  resetAuthRequestScope();
  clearReadCache();
  invalidateOrderCaches();
});
afterEach(() => vi.unstubAllGlobals());

it('does not reuse a getOrders read started before a confirmed write', async () => {
  let release!: () => void;
  const fetch = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(new Response('{"orders":[]}', { status: 200 }));
        }),
    )
    .mockImplementation(async () => new Response('{"orders":[]}', { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  const before = getOrders('order-list');
  recordConfirmedBlock(42);
  await getOrders('order-list');
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(new Headers(fetch.mock.calls[1][1].headers).get('X-Min-Block')).toBe('42');
  release();
  await before;
});
