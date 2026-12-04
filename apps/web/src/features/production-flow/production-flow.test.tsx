// @vitest-environment jsdom

import { metaMaskConnection } from '../auth/metamask-connection';
import { transactionProgress } from '../blockchain/transaction-progress';
import { getAuthSession } from '../auth/auth.api';
vi.mock('../auth/auth.api', () => ({
  getAuthSession: vi.fn().mockResolvedValue({
    authenticated: true,
    authorizationReady: true,
    address: '0x3000000000000000000000000000000000000003',
  }),
}));
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSigner: vi.fn(),
  getNetwork: vi.fn(),
  listDistributors: vi.fn(),
  prepareTransfer: vi.fn(),
  sendPreparedTransaction: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock('ethers', async (importOriginal) => {
  const original = await importOriginal<typeof import('ethers')>();
  return {
    ...original,
    BrowserProvider: class {
      send = mocks.rpc;
      getNetwork = mocks.getNetwork;
      getSigner = mocks.getSigner;
    },
  };
});
vi.mock('../blockchain/blockchain.api', async (importOriginal) => {
  const original = await importOriginal<typeof import('../blockchain/blockchain.api')>();
  return { ...original, sendPreparedTransaction: mocks.sendPreparedTransaction };
});
vi.mock('../blockchain/useOperationalData', () => ({
  useOperationalData: () => ({
    data: {
      evidenceRequests: [],
      ingredientBatches: [],
      productBatches: [
        {
          batchId: `0x${'22'.repeat(32)}`,
          expiresAt: 1_900_000_000,
          ingredients: [],
          manufacturer: '0x3000000000000000000000000000000000000003',
          metadataHash: `0x${'33'.repeat(32)}`,
          producedAt: 1_790_000_000,
          publicCid: 'bafy-product',
          status: 1,
          totalQuantity: '500',
          unit: `0x${'00'.repeat(32)}`,
        },
      ],
      transfers: [],
    },
    error: '',
    loading: false,
    reload: vi.fn(),
  }),
}));
vi.mock('../custody-transfers', () => ({
  TransferQrDisplay: ({ transferId }: { transferId: string }) => (
    <div data-testid="qr-transfer-id">{transferId}</div>
  ),
}));
vi.mock('./production-flow.api', async (importOriginal) => {
  const original = await importOriginal<typeof import('./production-flow.api')>();
  return {
    ...original,
    listDistributors: mocks.listDistributors,
    prepareTransfer: mocks.prepareTransfer,
  };
});

import type { PreparedTransaction } from '../blockchain/blockchain.api';
import { TransferToDistributor } from '../workspaces/manufacturer/transfers/TransferToDistributorPage';
import {
  completePreparedWorkflow,
  submitProductionTransaction,
} from './production-flow.transaction';

const MANUFACTURER = '0x3000000000000000000000000000000000000003';
const DISTRIBUTOR = '0x4000000000000000000000000000000000000004';
const TRANSFER_ID = `0x${'44'.repeat(32)}`;
const TRANSACTION: PreparedTransaction = {
  chainId: 31_337,
  data: '0x12345678',
  to: '0x9000000000000000000000000000000000000009',
  value: '0x0',
};

beforeEach(() => {
  vi.stubGlobal('ethereum', {});
  Object.defineProperty(window, 'ethereum', { configurable: true, value: {} });
  mocks.getNetwork.mockResolvedValue({ chainId: 31_337n });
  mocks.getSigner.mockResolvedValue({ getAddress: vi.fn().mockResolvedValue(MANUFACTURER) });
  mocks.sendPreparedTransaction.mockResolvedValue({
    wait: vi.fn().mockResolvedValue({ status: 1 }),
  });
  mocks.listDistributors.mockResolvedValue({
    distributors: [
      {
        active: true,
        companyName: 'Swift Distribution Sdn. Bhd.',
        role: 'DISTRIBUTOR',
        walletAddress: DISTRIBUTOR,
      },
    ],
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('production transaction workflow', () => {
  it('preserves step one when authorization revalidation is unavailable before step two', async () => {
    vi.mocked(getAuthSession).mockRejectedValueOnce(new Error('API unavailable'));
    const chained = {
      ...TRANSACTION,
      data: '0xcafeba',
      nextTransactions: [{ ...TRANSACTION, data: '0xab02' }],
    };
    const result = submitProductionTransaction(chained, MANUFACTURER).catch((cause) => cause);
    expect(await result).toMatchObject({
      confirmationSucceeded: true,
      message:
        'Step 1 is confirmed. Authorization could not be checked. Retry to resume publication.',
    });
    expect(mocks.sendPreparedTransaction).toHaveBeenCalledOnce();
  });
  it('publishes straight after step one and resumes a rejected publication without repeating it', async () => {
    const chained = {
      ...TRANSACTION,
      data: '0x1234ab',
      nextTransactions: [{ ...TRANSACTION, data: '0xabcd' }],
    };
    const loading: unknown[] = [];
    mocks.sendPreparedTransaction
      .mockImplementationOnce(async () => ({ wait: async () => ({ status: 1 }) }))
      .mockImplementationOnce(async () => {
        loading.push(transactionProgress());
        throw { code: 4001 };
      });

    await expect(submitProductionTransaction(chained, MANUFACTURER)).rejects.toMatchObject({
      code: 'WORKFLOW_STEP_PENDING',
      confirmationSucceeded: true,
    });
    expect(loading).toEqual(['preparing']);
    expect(transactionProgress()).toBeUndefined();

    await submitProductionTransaction(chained, MANUFACTURER);
    expect(mocks.sendPreparedTransaction).toHaveBeenCalledTimes(3);
    expect(mocks.sendPreparedTransaction.mock.calls[2][1].data).toBe('0xabcd');
  });
  it('uses the already connected Mobile provider without a desktop injected wallet', async () => {
    Object.defineProperty(window, 'ethereum', { configurable: true, value: undefined });
    vi.spyOn(metaMaskConnection, 'getConnectedProvider').mockReturnValue({ request: vi.fn() });
    await submitProductionTransaction(TRANSACTION, MANUFACTURER);
    expect(mocks.getNetwork).toHaveBeenCalled();
    expect(mocks.sendPreparedTransaction).toHaveBeenCalledWith(expect.anything(), TRANSACTION);
  });
  it('reports submission separately and returns the authoritative receipt only after confirmation', async () => {
    let confirm!: (value: { status: number; hash: string }) => void;
    const receipt = { status: 1, hash: 'confirmed-transaction' };
    mocks.sendPreparedTransaction.mockResolvedValueOnce({
      hash: receipt.hash,
      wait: () =>
        new Promise((resolve) => {
          confirm = resolve;
        }),
    });
    const submitted = vi.fn();
    let finished = false;
    const result = submitProductionTransaction(TRANSACTION, MANUFACTURER, {
      onSubmitted: submitted,
    }).then((value) => {
      finished = true;
      return value;
    });
    await waitFor(() => expect(submitted).toHaveBeenCalledWith(receipt.hash));
    expect(finished).toBe(false);
    confirm(receipt);
    expect(await result).toBe(receipt);
  });
  it('still rejects a wrong Mobile account before any transaction is submitted', async () => {
    Object.defineProperty(window, 'ethereum', { configurable: true, value: undefined });
    vi.spyOn(metaMaskConnection, 'getConnectedProvider').mockReturnValue({ request: vi.fn() });
    mocks.getSigner.mockResolvedValueOnce({ getAddress: vi.fn().mockResolvedValue(DISTRIBUTOR) });
    await expect(submitProductionTransaction(TRANSACTION, MANUFACTURER)).rejects.toMatchObject({
      code: 'WRONG_WALLET',
    });
    expect(mocks.sendPreparedTransaction).not.toHaveBeenCalled();
  });
  it('does not mislabel a mined failure as cancellation after submission has started', async () => {
    const controller = new AbortController();
    mocks.sendPreparedTransaction.mockResolvedValueOnce({
      wait: vi.fn(async () => {
        controller.abort();
        throw { code: 'CALL_EXCEPTION', receipt: { status: 0 } };
      }),
    });
    await expect(
      submitProductionTransaction(TRANSACTION, MANUFACTURER, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'REVERTED', phase: 'mined' });
  });
  const timed = {
    ...TRANSACTION,
    notBeforeTimestamp: 1795860419,
    simulationErrors: ['error InvalidInput()'],
  };
  it('waits for mined time and simulates with the sender before requesting a wallet transaction', async () => {
    vi.useFakeTimers();
    const started = Date.now(),
      phase = vi.fn();
    mocks.rpc.mockImplementation(async (method: string) =>
      method === 'eth_call'
        ? '0x'
        : {
            number: '0x65',
            timestamp:
              '0x' +
              (timed.notBeforeTimestamp - 11 + Math.floor((Date.now() - started) / 1000)).toString(
                16,
              ),
          },
    );
    const pending = submitProductionTransaction(timed, MANUFACTURER, { onPhase: phase });
    await vi.advanceTimersByTimeAsync(11_000);
    expect(mocks.sendPreparedTransaction).not.toHaveBeenCalled();
    expect(phase).toHaveBeenCalledWith('waiting');
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(mocks.rpc).toHaveBeenCalledWith('eth_call', [
      expect.objectContaining({ from: MANUFACTURER, data: TRANSACTION.data }),
      '0x65',
    ]);
    expect(mocks.sendPreparedTransaction).toHaveBeenCalledTimes(1);
  });
  it('never submits after a clock timeout or cancellation', async () => {
    vi.useFakeTimers();
    mocks.rpc.mockResolvedValue({
      number: '0x64',
      timestamp: '0x' + (timed.notBeforeTimestamp - 11).toString(16),
    });
    const timeout = submitProductionTransaction(timed, MANUFACTURER).catch((error) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await timeout).toMatchObject({ code: 'BLOCKCHAIN_TIME_TIMEOUT' });
    const controller = new AbortController();
    const cancelled = submitProductionTransaction(timed, MANUFACTURER, {
      signal: controller.signal,
    }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    expect(await cancelled).toMatchObject({ code: 'HANDOFF_CANCELLED' });
    expect(mocks.sendPreparedTransaction).not.toHaveBeenCalled();
  });
  it('decodes a different mined-state contract failure without requesting wallet submission', async () => {
    mocks.rpc.mockImplementation(async (method: string) => {
      if (method === 'eth_call') throw { code: 'CALL_EXCEPTION', data: '0xb4fa3fb3' };
      return { number: '0x65', timestamp: '0x' + timed.notBeforeTimestamp.toString(16) };
    });
    await expect(submitProductionTransaction(timed, MANUFACTURER)).rejects.toMatchObject({
      code: 'REVERTED',
      phase: 'simulation',
      message: expect.stringContaining('Handoff simulation rejected (InvalidInput)'),
    });
    expect(mocks.sendPreparedTransaction).not.toHaveBeenCalled();
  });
  it('does not describe a missing receipt as a mined revert', async () => {
    mocks.sendPreparedTransaction.mockResolvedValueOnce({ wait: vi.fn().mockResolvedValue(null) });
    await expect(submitProductionTransaction(TRANSACTION, MANUFACTURER)).rejects.toMatchObject({
      code: 'RPC_ERROR',
      phase: 'submission',
    });
  });
  it.each([
    [{ code: 'CALL_EXCEPTION', action: 'estimateGas' }, 'REVERTED', 'simulation'],
    [{ code: 'CALL_EXCEPTION', receipt: { status: 0 } }, 'REVERTED', 'mined'],
    [
      { code: 'NETWORK_ERROR', message: 'RPC failed while inspecting a revert' },
      'RPC_ERROR',
      undefined,
    ],
  ])(
    'distinguishes simulation reverts, mined failures and RPC outages: %j',
    async (error, code, phase) => {
      mocks.sendPreparedTransaction.mockRejectedValueOnce(error);
      await expect(submitProductionTransaction(TRANSACTION, MANUFACTURER)).rejects.toMatchObject({
        code,
        ...(phase ? { phase } : {}),
      });
    },
  );
  it('submits one prepared transaction and verifies the authoritative record afterwards', async () => {
    const prepare = vi
      .fn()
      .mockResolvedValueOnce({
        actorWallet: MANUFACTURER,
        state: 'TRANSACTION_REQUIRED',
        transaction: TRANSACTION,
      })
      .mockResolvedValueOnce({
        actorWallet: MANUFACTURER,
        state: 'COMPLETE',
        transferId: TRANSFER_ID,
      });
    const result = await completePreparedWorkflow(prepare);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(mocks.sendPreparedTransaction).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ state: 'COMPLETE', transferId: TRANSFER_ID });
  });

  it.each([
    [{ code: 4001 }, 'REJECTED'],
    [{ code: 'CALL_EXCEPTION', shortMessage: 'execution reverted' }, 'REVERTED'],
  ])(
    'reports a MetaMask rejection or revert without running the confirmation read',
    async (failure, code) => {
      mocks.sendPreparedTransaction.mockRejectedValue(failure);
      const prepare = vi.fn().mockResolvedValue({
        actorWallet: MANUFACTURER,
        state: 'TRANSACTION_REQUIRED',
        transaction: TRANSACTION,
      });
      await expect(completePreparedWorkflow(prepare)).rejects.toMatchObject({ code });
      expect(prepare).toHaveBeenCalledOnce();
    },
  );

  it('reports a mined transaction as confirmed when the authoritative refresh is unavailable', async () => {
    const prepare = vi
      .fn()
      .mockResolvedValueOnce({
        actorWallet: MANUFACTURER,
        state: 'TRANSACTION_REQUIRED',
        transaction: TRANSACTION,
      })
      .mockRejectedValueOnce(Object.assign(new Error('raw provider internals'), { status: 400 }));

    await expect(completePreparedWorkflow(prepare)).rejects.toMatchObject({
      code: 'CONFIRMATION_REFRESH_PENDING',
      confirmationSucceeded: true,
      message: expect.stringContaining('blockchain transaction was confirmed'),
      prepared: expect.objectContaining({ state: 'TRANSACTION_REQUIRED' }),
    });
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it('passes the real confirmed transfer ID to the existing QR display and blocks duplicate submits', async () => {
    mocks.prepareTransfer
      .mockResolvedValueOnce({
        actorWallet: MANUFACTURER,
        state: 'TRANSACTION_REQUIRED',
        transaction: TRANSACTION,
        transferId: TRANSFER_ID,
      })
      .mockResolvedValueOnce({
        actorWallet: MANUFACTURER,
        state: 'COMPLETE',
        status: 1,
        transferId: TRANSFER_ID,
      });
    render(<TransferToDistributor onBack={vi.fn()} />);
    await waitFor(() => expect(mocks.listDistributors).toHaveBeenCalledOnce());
    expect(
      (
        await screen.findByRole('option', { name: 'Swift Distribution Sdn. Bhd. — Distributor' })
      ).getAttribute('value'),
    ).toBe(DISTRIBUTOR);
    const [product, distributor] = screen.getAllByRole('combobox');
    fireEvent.change(product, { target: { value: `0x${'22'.repeat(32)}` } });
    fireEvent.change(distributor, { target: { value: DISTRIBUTOR } });
    fireEvent.change(screen.getByLabelText(/Transfer quantity/), { target: { value: '25' } });
    fireEvent.change(screen.getByLabelText(/Expected arrival/), {
      target: { value: new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10) },
    });
    fireEvent.change(screen.getByLabelText(/Shipment reference/), {
      target: { value: 'SHIP-001' },
    });
    const submit = screen.getByRole('button', { name: 'Create transfer with MetaMask' });
    fireEvent.click(submit);
    fireEvent.click(submit);

    expect((await screen.findByTestId('qr-transfer-id')).textContent).toBe(TRANSFER_ID);
    expect(mocks.prepareTransfer).toHaveBeenCalledTimes(2);
    expect(mocks.prepareTransfer).toHaveBeenCalledWith(
      expect.objectContaining({ recipient: DISTRIBUTOR }),
    );
    expect(mocks.sendPreparedTransaction).toHaveBeenCalledOnce();
    expect(JSON.stringify(mocks.prepareTransfer.mock.calls)).not.toContain('confirmReceipt');
  });
});
