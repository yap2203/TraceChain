import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('./orders.api', () => ({ getConfirmedCompanyLocation: api.read }));
import { reconcileLocation, type PendingLocation } from './location-reconciliation';
import { resetAuthRequestScope } from '../auth/auth-request-scope';
const pending: PendingLocation = {
  location: 'site',
  transactionHash: 'tx',
  wallet: 'company',
  chainId: 31337,
  contractAddress: 'orders',
  confirmed: true,
};
const result = {
  wallet: 'company',
  chainId: 31337,
  contractAddress: 'orders',
  location: { location: 'site', label: 'Verified site', warehouse: false },
};
beforeEach(() => {
  api.read.mockReset();
  vi.useFakeTimers();
  resetAuthRequestScope();
});
afterEach(() => vi.useRealTimers());
it('deduplicates bounded post-write retries and returns only the exact authoritative row', async () => {
  const unavailable = { status: 409, code: 'LOCATION_INDEX_PENDING' };
  api.read
    .mockRejectedValueOnce(unavailable)
    .mockRejectedValueOnce(unavailable)
    .mockResolvedValue(result);
  const controller = new AbortController();
  const first = reconcileLocation(pending, controller.signal, [0, 10, 20]);
  expect(reconcileLocation(pending, controller.signal, [0, 10, 20])).toBe(first);
  await vi.advanceTimersByTimeAsync(30);
  expect(await first).toEqual(result);
  expect(api.read).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(200_000);
  expect(api.read).toHaveBeenCalledTimes(3); // No permanent background polling.
});
it('stops after bounded RPC failures and supports a read-only retry', async () => {
  api.read.mockRejectedValue({ status: 503 });
  const first = reconcileLocation(pending, new AbortController().signal, [0, 10]).catch(
    (cause) => cause,
  );
  await vi.advanceTimersByTimeAsync(10);
  expect((await first).message).toContain('confirmed on the blockchain');
  expect(api.read).toHaveBeenCalledTimes(2);
  api.read.mockResolvedValue(result);
  expect(await reconcileLocation(pending, new AbortController().signal, [0])).toEqual(result);
});
it('cancels timers and ignores an old session without further requests', async () => {
  api.read.mockRejectedValue({ status: 503 });
  const controller = new AbortController();
  const first = reconcileLocation(pending, controller.signal, [0, 1000]).catch((cause) => cause);
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await first;
  await vi.advanceTimersByTimeAsync(5000);
  expect(api.read).toHaveBeenCalledTimes(1);
  api.read.mockResolvedValue(result);
  resetAuthRequestScope();
  expect(await reconcileLocation(pending, new AbortController().signal, [0])).toEqual(result);
});
it('rejects a wrong deployment or wallet without retrying or inventing a record', async () => {
  api.read.mockResolvedValue({ ...result, wallet: 'someone-else' });
  await expect(
    reconcileLocation(pending, new AbortController().signal, [0, 10]),
  ).rejects.toMatchObject({ status: 403 });
  expect(api.read).toHaveBeenCalledTimes(1);
});
