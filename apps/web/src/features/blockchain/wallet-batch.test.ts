import { afterEach, expect, it, vi } from 'vitest';
import { targetChainId } from '../../config/chain';
import {
  CAPABILITY_TIMEOUT_MS,
  CONFIRM_TIMEOUT_MS,
  canSendBatch,
  sendPreparedBatch,
} from './wallet-batch';
import { dismissTransactionResult, transactionProgress } from './transaction-progress';

const from = '0x2000000000000000000000000000000000000002';
const chainId = Number(targetChainId);
const call = (data: string) => ({ chainId, to: from, data, value: '0x0' as const });
const calls = [call('0x01'), call('0x02')];
function wallet(handlers: Record<string, () => unknown> = {}) {
  const defaults: Record<string, () => unknown> = {
    eth_chainId: () => `0x${chainId.toString(16)}`,
    eth_accounts: () => [from],
    wallet_sendCalls: () => ({ id: 'batch' }),
    wallet_getCallsStatus: () => ({ status: 200, receipts: [{ status: '0x1' }] }),
  };
  return {
    request: vi.fn(async ({ method }: { method: string; params?: unknown }) =>
      ({ ...defaults, ...handlers })[method]!(),
    ),
  };
}
const refused = (code: number) => () => {
  throw Object.assign(new Error('refused'), { code });
};
const sent = (provider: ReturnType<typeof wallet>) =>
  provider.request.mock.calls.filter(([input]) => input.method === 'wallet_sendCalls');

afterEach(() => {
  vi.useRealTimers();
  dismissTransactionResult();
});

it.each([
  ['supported', true],
  ['ready', true],
  ['unsupported', false],
])('reads an atomic status of %s', async (status, expected) => {
  const provider = wallet({
    wallet_getCapabilities: () => ({ [`0x${chainId.toString(16)}`]: { atomic: { status } } }),
  });
  expect(await canSendBatch(provider, from)).toBe(expected);
});

it('treats a missing method or an unanswered request as unsupported', async () => {
  expect(await canSendBatch(wallet({ wallet_getCapabilities: refused(-32601) }), from)).toBe(false);
  vi.useFakeTimers();
  const silent = canSendBatch(
    wallet({ wallet_getCapabilities: () => new Promise(() => undefined) }),
    from,
  );
  await vi.advanceTimersByTimeAsync(CAPABILITY_TIMEOUT_MS);
  expect(await silent).toBe(false);
});

it('sends both calls once, atomically and in order', async () => {
  const provider = wallet();
  await expect(sendPreparedBatch(provider, from, calls, vi.fn())).resolves.toBe('confirmed');
  expect(sent(provider)).toHaveLength(1);
  expect(sent(provider)[0]![0].params).toMatchObject([
    { atomicRequired: true, from, calls: [{ data: '0x01' }, { data: '0x02' }] },
  ]);
  expect(transactionProgress()).toBeUndefined();
});

it('reports a declined account upgrade as unsupported', async () => {
  const provider = wallet({ wallet_sendCalls: refused(5750) });
  await expect(sendPreparedBatch(provider, from, calls, vi.fn())).resolves.toBe('unsupported');
});

it('stops when the user cancels, without calling it unsupported', async () => {
  const provider = wallet({ wallet_sendCalls: refused(4001) });
  await expect(sendPreparedBatch(provider, from, calls, vi.fn())).rejects.toMatchObject({
    code: 4001,
  });
});

it('fails when the batch reverted', async () => {
  const provider = wallet({ wallet_getCallsStatus: () => ({ status: 500 }) });
  await expect(sendPreparedBatch(provider, from, calls, vi.fn())).rejects.toThrow(
    'nothing was approved or released',
  );
});

it('reads the chain when the wallet cannot report the batch status', async () => {
  const confirmed = vi.fn(async () => true);
  const provider = wallet({ wallet_getCallsStatus: refused(5730) });
  await expect(sendPreparedBatch(provider, from, calls, confirmed)).resolves.toBe('confirmed');
  expect(confirmed).toHaveBeenCalled();
});

it('says the outcome is unknown after a timeout and never resends', async () => {
  vi.useFakeTimers();
  const provider = wallet({ wallet_getCallsStatus: () => ({ status: 100 }) });
  const outcome = expect(sendPreparedBatch(provider, from, calls, vi.fn())).rejects.toThrow(
    'confirmation is unknown',
  );
  await vi.advanceTimersByTimeAsync(CONFIRM_TIMEOUT_MS + 5_000);
  await outcome;
  expect(sent(provider)).toHaveLength(1);
});

it('sends nothing from another account', async () => {
  const provider = wallet({ eth_accounts: () => ['0x' + '3'.repeat(40)] });
  await expect(sendPreparedBatch(provider, from, calls, vi.fn())).rejects.toThrow(
    'authenticated TraceChain session',
  );
  expect(sent(provider)).toHaveLength(0);
});
