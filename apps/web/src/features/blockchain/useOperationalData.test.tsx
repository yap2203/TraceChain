// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getOperationalData: vi.fn(), writes: 0 }));
vi.mock('./transaction-progress', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./transaction-progress')>()),
  confirmedWrites: () => mocks.writes,
}));
vi.mock('./blockchain.api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./blockchain.api')>()),
  getOperationalData: mocks.getOperationalData,
}));

import {
  clearOperationalDataCache,
  OperationalDataScopeProvider,
  useOperationalData,
} from './useOperationalData';

afterEach(cleanup);

const walletA = '0x1000000000000000000000000000000000000001';
const walletB = '0x2000000000000000000000000000000000000002';

function data(wallet: string, count = 1) {
  return {
    actorWallet: wallet,
    evidenceRequests: [],
    ingredientBatches: Array.from({ length: count }, (_, batchId) => ({ batchId })),
    productBatches: [],
    transfers: [],
  };
}

function Consumer({ name }: { name: string }) {
  const query = useOperationalData();
  return (
    <div>
      <span data-testid={`${name}-state`}>
        {query.loading ? 'loading' : `${query.data.ingredientBatches.length}`}
      </span>
      <span data-testid={name + '-refresh'}>{query.refreshing ? 'refreshing' : 'idle'}</span>
      <span data-testid={name + '-error'}>{query.error}</span>
      <button onClick={() => void query.reload().catch(() => undefined)}>{`reload-${name}`}</button>
    </div>
  );
}

describe('shared operational query cache', () => {
  beforeEach(() => {
    mocks.writes = 0;
    clearOperationalDataCache();
    mocks.getOperationalData.mockReset();
  });

  it('coalesces duplicate consumers and broadcasts a forced refresh', async () => {
    mocks.getOperationalData
      .mockResolvedValueOnce(data(walletA))
      .mockResolvedValueOnce(data(walletA, 2));
    render(
      <OperationalDataScopeProvider walletAddress={walletA}>
        <Consumer name="first" />
        <Consumer name="second" />
      </OperationalDataScopeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('first-state').textContent).toBe('1'));
    expect(screen.getByTestId('second-state').textContent).toBe('1');
    expect(mocks.getOperationalData).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'reload-first' }));
    await waitFor(() => expect(screen.getByTestId('second-state').textContent).toBe('2'));
    expect(mocks.getOperationalData).toHaveBeenCalledTimes(2);
  });

  it('isolates cached data by wallet and rejects a mismatched actor response', async () => {
    mocks.getOperationalData
      .mockResolvedValueOnce(data(walletA))
      .mockResolvedValueOnce(data(walletB, 2));
    const view = render(
      <OperationalDataScopeProvider walletAddress={walletA}>
        <Consumer name="result" />
      </OperationalDataScopeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('result-state').textContent).toBe('1'));
    view.rerender(
      <OperationalDataScopeProvider walletAddress={walletB}>
        <Consumer name="result" />
      </OperationalDataScopeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('result-state').textContent).toBe('2'));
    expect(mocks.getOperationalData).toHaveBeenCalledTimes(2);

    view.unmount();
    clearOperationalDataCache();
    mocks.getOperationalData.mockResolvedValueOnce(data(walletA));
    render(
      <OperationalDataScopeProvider walletAddress={walletB}>
        <Consumer name="result" />
      </OperationalDataScopeProvider>,
    );
    await act(async () => undefined);
    await waitFor(() => expect(mocks.getOperationalData).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.getByTestId('result-state').textContent).toBe('0'));
  });
});

it.each(['late-success', 'late-error', 'older-finishes-first'] as const)(
  'keeps the post-confirmation response authoritative: %s',
  async (completion) => {
    clearOperationalDataCache();
    mocks.writes = 0;
    mocks.getOperationalData.mockReset();
    let resolveOld!: (value: ReturnType<typeof data>) => void;
    let rejectOld!: (error: Error) => void;
    let resolveNew!: (value: ReturnType<typeof data>) => void;
    mocks.getOperationalData
      .mockImplementationOnce(
        () =>
          new Promise((yes, no) => {
            resolveOld = yes;
            rejectOld = no;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((yes) => {
            resolveNew = yes;
          }),
      );
    render(
      <OperationalDataScopeProvider walletAddress={walletA}>
        <Consumer name="race" />
      </OperationalDataScopeProvider>,
    );
    await waitFor(() => expect(mocks.getOperationalData).toHaveBeenCalledTimes(1));
    mocks.writes = 1; // A confirmed transaction requires a new read, not the pre-write request.
    fireEvent.click(screen.getByRole('button', { name: 'reload-race' }));
    await waitFor(() => expect(mocks.getOperationalData).toHaveBeenCalledTimes(2));
    if (completion === 'older-finishes-first') {
      await act(async () => resolveOld(data(walletA, 1)));
      expect(screen.getByTestId('race-state').textContent).toBe('loading');
      await act(async () => resolveNew(data(walletA, 3)));
    } else {
      await act(async () => resolveNew(data(walletA, 3)));
      await act(async () =>
        completion === 'late-error'
          ? rejectOld(new Error('obsolete error'))
          : resolveOld(data(walletA, 1)),
      );
    }
    expect(screen.getByTestId('race-state').textContent).toBe('3');
    expect(screen.getByTestId('race-error').textContent).toBe('');
    expect(mocks.getOperationalData).toHaveBeenCalledTimes(2);
  },
);

it('propagates a replacement refresh failure to callers waiting on the superseded request', async () => {
  clearOperationalDataCache();
  mocks.writes = 0;
  mocks.getOperationalData.mockReset().mockResolvedValueOnce(data(walletA, 4));
  let reload!: () => Promise<unknown>;
  function Probe() {
    const query = useOperationalData();
    reload = query.reload;
    return <span>{query.loading ? 'loading' : query.data.ingredientBatches.length}</span>;
  }
  render(
    <OperationalDataScopeProvider walletAddress={walletA}>
      <Probe />
    </OperationalDataScopeProvider>,
  );
  await screen.findByText('4');
  let resolveOld!: (value: ReturnType<typeof data>) => void;
  let rejectNew!: (cause: Error) => void;
  mocks.getOperationalData
    .mockImplementationOnce(
      () =>
        new Promise((yes) => {
          resolveOld = yes;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((_yes, no) => {
          rejectNew = no;
        }),
    );
  let oldResult!: Promise<unknown>, newResult!: Promise<unknown>;
  await act(async () => {
    oldResult = reload().catch((cause) => cause);
  });
  mocks.writes = 1;
  await act(async () => {
    newResult = reload().catch((cause) => cause);
  });
  await act(async () => {
    resolveOld(data(walletA, 1));
  });
  const failure = new Error('Current RPC request failed');
  await act(async () => {
    rejectNew(failure);
  });
  expect(await newResult).toBe(failure);
  expect(await oldResult).toBe(failure);
  expect(screen.getByText('4')).toBeTruthy();
});

it('retains validated rows while refreshing and reports a failed refresh without false empty data', async () => {
  clearOperationalDataCache();
  mocks.getOperationalData.mockReset();
  mocks.getOperationalData.mockResolvedValueOnce(data(walletA, 4));
  let reject!: (error: Error) => void;
  mocks.getOperationalData.mockImplementationOnce(
    () =>
      new Promise((_resolve, no) => {
        reject = no;
      }),
  );
  render(
    <OperationalDataScopeProvider walletAddress={walletA}>
      <Consumer name="retained" />
    </OperationalDataScopeProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('retained-state').textContent).toBe('4'));
  fireEvent.click(screen.getByRole('button', { name: 'reload-retained' }));
  await waitFor(() =>
    expect(screen.getByTestId('retained-refresh').textContent).toBe('refreshing'),
  );
  expect(screen.getByTestId('retained-state').textContent).toBe('4');
  await act(async () => reject(new Error('RPC temporarily unavailable')));
  await waitFor(() =>
    expect(screen.getByTestId('retained-error').textContent).toBe('RPC temporarily unavailable'),
  );
  expect(screen.getByTestId('retained-state').textContent).toBe('4');
  expect(screen.getByTestId('retained-refresh').textContent).toBe('idle');
  expect(mocks.getOperationalData).toHaveBeenCalledTimes(2);
});
