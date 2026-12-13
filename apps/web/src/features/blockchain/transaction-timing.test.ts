// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chainConfig } from '../../config/network';

const mocks = vi.hoisted(() => ({
  getSigner: vi.fn(),
  getNetwork: vi.fn(),
  sendPreparedTransaction: vi.fn(),
}));

vi.mock('ethers', async (importOriginal) => {
  const original = await importOriginal<typeof import('ethers')>();
  return {
    ...original,
    BrowserProvider: class {
      getNetwork = mocks.getNetwork;
      getSigner = mocks.getSigner;
    },
  };
});

vi.mock('./blockchain.api', async (importOriginal) => {
  const original = await importOriginal<typeof import('./blockchain.api')>();
  return { ...original, sendPreparedTransaction: mocks.sendPreparedTransaction };
});

import type { PreparedTransaction } from './blockchain.api';
import { getOrders } from '../orders/orders.api';
import { reconcileRecord } from './reconcile-record';
import {
  completePreparedWorkflow,
  submitProductionTransaction,
} from '../production-flow/production-flow.transaction';
import {
  beginTransactionTrace,
  isTransactionTimingEnabled,
  resetTransactionTimingForTests,
  type TransactionTimingSummary,
} from './transaction-timing';

const ACTOR = '0x3000000000000000000000000000000000000003';
const TX: PreparedTransaction = {
  chainId: chainConfig.chainId,
  to: '0x2000000000000000000000000000000000000002',
  data: '0x12345678',
  value: '0x0',
};

describe('transaction timing diagnostics', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetTransactionTimingForTests();
    localStorage.clear();
    vi.stubGlobal('ethereum', {});
    Object.defineProperty(window, 'ethereum', { configurable: true, value: {} });
    mocks.getNetwork.mockResolvedValue({ chainId: BigInt(chainConfig.chainId) });
    mocks.getSigner.mockResolvedValue({ getAddress: async () => ACTOR });
    mocks.sendPreparedTransaction.mockResolvedValue({
      hash: `0x${'ab'.repeat(32)}`,
      wait: async () => ({
        hash: `0x${'ab'.repeat(32)}`,
        blockNumber: 12282500,
        status: 1,
      }),
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    localStorage.clear();
    resetTransactionTimingForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('is disabled by default and emits no logs', async () => {
    expect(isTransactionTimingEnabled()).toBe(false);
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          actor: ACTOR,
          role: 'MANUFACTURER',
          catalogue: [],
          orders: [],
          shipments: [],
          locations: [],
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Server-Timing': 'orders;dur=12.3, block;desc="12282498"',
          },
        },
      ),
    );

    await completePreparedWorkflow(async () => {
      await getOrders('order-list', { page: 1, search: 'secret-token' });
      return { actorWallet: ACTOR, state: 'COMPLETE' };
    });

    expect(infoSpy).not.toHaveBeenCalled();
    expect(
      (globalThis as { __TRACECHAIN_TX_TIMING_LOGS__?: unknown }).__TRACECHAIN_TX_TIMING_LOGS__,
    ).toBeUndefined();
  });

  it('captures full completePreparedWorkflow timing with one correlationId and Server-Timing', async () => {
    localStorage.setItem('tracechain:tx-timing', '1');
    expect(isTransactionTimingEnabled()).toBe(true);
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    let call = 0;
    globalThis.fetch = vi.fn().mockImplementation(async () => {
      call += 1;
      const serverTiming =
        call === 1
          ? 'orders;dur=41.2, rpc;desc="3 transports";dur=30.0, block;desc="12282499"'
          : call === 2
            ? 'orders;dur=18.5, rpc;desc="1 transports";dur=12.0, block;desc="12282499"'
            : 'orders;dur=24.1, rpc;desc="2 transports";dur=15.0, block;desc="12282500"';
      return new Response(
        JSON.stringify({
          actor: ACTOR,
          role: 'MANUFACTURER',
          catalogue: [],
          orders: [],
          shipments: [],
          locations: [],
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Server-Timing': serverTiming },
        },
      );
    });

    let prepareCount = 0;
    await completePreparedWorkflow(async () => {
      prepareCount += 1;
      await getOrders('order-list', { page: 1, search: 'private-query-token', refresh: true });
      if (prepareCount === 1) {
        return { actorWallet: ACTOR, state: 'APPROVAL_REQUIRED', transaction: TX };
      }
      return {
        actorWallet: ACTOR,
        state: prepareCount >= 3 ? 'COMPLETE' : 'APPROVAL_REQUIRED',
      };
    });

    expect(infoSpy).toHaveBeenCalledTimes(1);
    const [prefix, summary] = infoSpy.mock.calls[0] as [string, TransactionTimingSummary];
    expect(prefix).toBe('[TraceChain tx-timing]');
    expect(summary.correlationId).toMatch(/^tx-/);
    expect(summary.outcome).toBe('complete');
    expect(typeof summary.prepareMs).toBe('number');
    expect(summary.walletApprovalMs).toEqual({
      available: false,
      reason: 'EIP-1193 wallet API does not separate user approval from wallet broadcast',
    });
    expect(typeof summary.walletApprovalAndBroadcastMs).toBe('number');
    expect(typeof summary.submissionToMinedReceiptMs).toBe('number');
    expect(typeof summary.receiptToVisibleMs).toBe('number');
    expect(summary.receiptBlock).toBe(12282500);
    expect(summary.indexedReadBlock).toBe(12282500);
    expect(summary.prepareRequests).toHaveLength(1);
    expect(summary.prepareRequests[0].path).toBe('/api/orders');
    expect(summary.reconcileAttempts).toHaveLength(2);
    expect(summary.reconcileAttempts[0].outcome).toBe('pending');
    expect(summary.reconcileAttempts[0].requests[0].readBlock).toBe(12282499);
    expect(summary.reconcileAttempts[1].outcome).toBe('visible');
    expect(summary.reconcileAttempts[1].requests[0].readBlock).toBe(12282500);

    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('private-query-token');
    expect(serialized).not.toContain('http://');
    expect(serialized).not.toContain('https://');
  });

  it('honestly marks Server-Timing and readBlock unavailable when CORS does not expose the header', async () => {
    localStorage.setItem('tracechain:tx-timing', '1');
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    globalThis.fetch = vi.fn().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            actor: ACTOR,
            role: 'MANUFACTURER',
            catalogue: [],
            orders: [],
            shipments: [],
            locations: [],
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
    );

    let step = 0;
    await completePreparedWorkflow(async () => {
      step += 1;
      await getOrders('order-list', { page: 1 });
      return step === 1
        ? { actorWallet: ACTOR, state: 'APPROVAL_REQUIRED', transaction: TX }
        : { actorWallet: ACTOR, state: 'COMPLETE' };
    });

    const summary = infoSpy.mock.calls[0]?.[1] as TransactionTimingSummary;
    expect(summary.indexedReadBlock).toEqual({
      available: false,
      reason: 'not_in_server_timing',
    });
    expect(summary.reconcileAttempts[0].requests[0].serverTiming).toEqual({
      available: false,
      reason: 'header_not_present_or_not_exposed_by_cors',
    });
  });

  it('correlates standalone submitProductionTransaction with subsequent reconcileRecord', async () => {
    localStorage.setItem('tracechain:tx-timing', '1');
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          actor: ACTOR,
          role: 'MANUFACTURER',
          catalogue: [],
          orders: [],
          shipments: [],
          locations: [],
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Server-Timing': 'orders;dur=15.0, block;desc="12282500"',
          },
        },
      ),
    );

    await submitProductionTransaction(TX, ACTOR);
    const controller = new AbortController();
    await reconcileRecord(
      'standalone-test',
      async () => getOrders('order-list', { page: 1 }),
      controller.signal,
      { pendingCode: 'PENDING', message: 'Still pending', delays: [0] },
    );

    expect(infoSpy).toHaveBeenCalledTimes(1);
    const summary = infoSpy.mock.calls[0]?.[1] as TransactionTimingSummary;
    expect(summary.workflow).toBe('submitProductionTransaction');
    expect(summary.prepareMs).toEqual({
      available: false,
      reason: 'not_measured_in_this_caller',
    });
    expect(summary.receiptBlock).toBe(12282500);
    expect(summary.indexedReadBlock).toBe(12282500);
    expect(typeof summary.receiptToVisibleMs).toBe('number');
  });

  it('outputs the page reloads made after the change', () => {
    localStorage.setItem('tracechain:tx-timing', '1');
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const trace = beginTransactionTrace('refresh-output')!;
    trace.getRefreshBucket().push({
      method: 'GET',
      path: '/api/orders',
      status: 200,
      durationMs: 12,
      serverTiming: '',
      readBlock: 5,
      readSource: 'tip',
    });
    expect(trace.finish('complete')!.refreshRequests).toEqual([
      expect.objectContaining({ path: '/api/orders', readSource: 'tip', durationMs: 12 }),
    ]);
  });
});
