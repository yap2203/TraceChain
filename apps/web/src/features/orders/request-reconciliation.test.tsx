// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('./orders.api', () => ({ getConfirmedOrder: api.read }));
import { resetAuthRequestScope } from '../auth/auth-request-scope';
import {
  forgetRequest,
  pendingRequestFor,
  reconcileRequest,
  resetRequestTrackingForTests,
  trackRequest,
  useRequestReconciliation,
  type PendingRequest,
} from './request-reconciliation';
const pending: PendingRequest = {
  wallet: `0x${'1'.repeat(40)}`,
  chainId: 11155111,
  contractAddress: `0x${'2'.repeat(40)}`,
  requestId: `0x${'3'.repeat(64)}`,
  itemId: `0x${'4'.repeat(64)}`,
  transactionHash: `0x${'5'.repeat(64)}`,
  stage: 'confirmed',
};
const record = {
  actor: pending.wallet,
  chainId: pending.chainId,
  ordersAddress: pending.contractAddress,
  order: { orderId: pending.requestId, transactionHash: pending.transactionHash },
};
beforeEach(() => {
  resetRequestTrackingForTests();
  resetAuthRequestScope();
  api.read.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('deduplicates targeted retries after delayed indexing without repeated full-list reads', async () => {
  vi.useFakeTimers();
  api.read
    .mockRejectedValueOnce({ status: 409, code: 'ORDER_INDEX_PENDING' })
    .mockResolvedValue(record);
  const signal = new AbortController().signal;
  const first = reconcileRequest(pending, signal, [0, 100]);
  expect(reconcileRequest(pending, signal, [0, 100])).toBe(first);
  await vi.advanceTimersByTimeAsync(100);
  expect(await first).toEqual(record);
  expect(api.read).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(api.read).toHaveBeenCalledTimes(2);
});

it('retains confirmation on timeout and permits a read-only retry', async () => {
  vi.useFakeTimers();
  trackRequest(pending);
  api.read.mockRejectedValue({ status: 503 });
  const result = reconcileRequest(pending, new AbortController().signal, [0, 100]).catch(
    (error) => error,
  );
  await vi.advanceTimersByTimeAsync(100);
  expect((await result).message).toContain('confirmed on the blockchain');
  expect(pendingRequestFor(pending)?.transactionHash).toBe(pending.transactionHash);
  api.read.mockResolvedValue(record);
  expect(await reconcileRequest(pending, new AbortController().signal, [0])).toEqual(record);
});

it('never describes uncertain submission as confirmed and isolates recovery by wallet, chain and deployment', async () => {
  const uncertain = { ...pending, stage: 'submitted' as const };
  trackRequest(uncertain);
  expect(JSON.parse(sessionStorage.getItem('tracechain:pending-orders:v1')!)[0]).toEqual(uncertain);
  expect(pendingRequestFor({ ...pending, wallet: `0x${'6'.repeat(40)}` })).toBeUndefined();
  expect(pendingRequestFor({ ...pending, chainId: 31337 })).toBeUndefined();
  expect(pendingRequestFor({ ...pending, contractAddress: `0x${'7'.repeat(40)}` })).toBeUndefined();
  api.read.mockRejectedValue({ status: 503 });
  await expect(reconcileRequest(uncertain, new AbortController().signal, [0])).rejects.toThrow(
    'still waiting for the blockchain',
  );
  forgetRequest(uncertain);
  expect(pendingRequestFor(pending)).toBeUndefined();
});

it('rejects mismatched authoritative records and ignores a late response after wallet switching', async () => {
  api.read.mockResolvedValueOnce({ ...record, actor: `0x${'6'.repeat(40)}` });
  await expect(reconcileRequest(pending, new AbortController().signal, [0])).rejects.toMatchObject({
    status: 403,
  });
  let resolve!: (value: unknown) => void;
  api.read.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const request = reconcileRequest(pending, new AbortController().signal, [0]).catch(
    (error) => error,
  );
  resetAuthRequestScope();
  resolve(record);
  expect((await request).message).toBeTruthy();
});

it('refreshes the selected list only after the exact record and keeps recovery if that refresh fails', async () => {
  trackRequest(pending);
  let finish!: (value: unknown) => void;
  api.read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const refresh = vi
    .fn()
    .mockRejectedValueOnce(new Error('RPC unavailable'))
    .mockResolvedValue(undefined);
  const view = renderHook(() => useRequestReconciliation(pending, true, refresh));
  expect(refresh).not.toHaveBeenCalled();
  await act(async () => finish(record));
  await waitFor(() => expect(view.result.current.error).toContain('confirmed on the blockchain'));
  expect(pendingRequestFor(pending)).toBeTruthy();
  api.read.mockResolvedValue(record);
  act(() => view.result.current.retry());
  await waitFor(() => expect(view.result.current.pending).toBeUndefined());
  expect(refresh).toHaveBeenCalledTimes(2);
});

it('aborts on unmount without clearing the saved recovery reference', async () => {
  trackRequest(pending);
  let signal!: AbortSignal;
  api.read.mockImplementation((_id, _tx, value) => {
    signal = value;
    return new Promise(() => {});
  });
  const refresh = vi.fn();
  const view = renderHook(() => useRequestReconciliation(pending, true, refresh));
  view.unmount();
  expect(signal.aborted).toBe(true);
  expect(refresh).not.toHaveBeenCalled();
  expect(pendingRequestFor(pending)).toBeTruthy();
});

it('recovers only public tracking references on reload, never a wallet prompt or transaction submission', async () => {
  trackRequest({ ...pending, stage: 'awaiting-wallet' });
  vi.resetModules();
  const reloaded = await import('./request-reconciliation');
  expect(reloaded.pendingRequestFor(pending)).toEqual({ ...pending, stage: 'submitted' });
  expect(api.read).not.toHaveBeenCalled();
  expect(
    Object.keys(JSON.parse(sessionStorage.getItem('tracechain:pending-orders:v1')!)[0]).sort(),
  ).toEqual(
    [
      'wallet',
      'chainId',
      'contractAddress',
      'requestId',
      'itemId',
      'transactionHash',
      'stage',
    ].sort(),
  );
});
