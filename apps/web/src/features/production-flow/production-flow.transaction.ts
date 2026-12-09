import { getConnectedWalletProvider } from '../auth/metamask-connection';
import { invalidateNavigationActions } from '../workspaces/action-counts';
import { BrowserProvider, getAddress, Interface, type TransactionReceipt } from 'ethers';
import { BlockchainTimeWaitError, waitForMinedBlockTime } from '@tracechain/shared';
import { notify } from '../../components/ui/feedback';
import { beginWorkflowProgress } from '../blockchain/transaction-progress';
import { reconcileRecord } from '../blockchain/reconcile-record';
import {
  beginTransactionTrace,
  setPendingVisibilityTrace,
  type TransactionTrace,
} from '../blockchain/transaction-timing';
import { authRequestScope } from '../auth/auth-request-scope';
import { recordConfirmedBlock } from '../blockchain/min-block';
import { getAuthSession } from '../auth/auth.api';

const confirmedWorkflowSteps = new Set<string>();
export class WorkflowContinuationError extends Error {
  readonly code = 'WORKFLOW_STEP_PENDING';
  readonly confirmationSucceeded = true;
  constructor(
    message = 'Step 1 is confirmed. Resume the remaining step; do not repeat the first transaction.',
  ) {
    super(message);
  }
}

import { chainConfig } from '../../config/network';
import { sendPreparedTransaction, type PreparedTransaction } from '../blockchain/blockchain.api';

export class ProductionTransactionError extends Error {
  constructor(
    readonly code:
      | 'METAMASK_UNAVAILABLE'
      | 'REJECTED'
      | 'REVERTED'
      | 'RPC_ERROR'
      | 'WRONG_NETWORK'
      | 'WRONG_WALLET',
    message: string,
    readonly phase?: 'simulation' | 'mined' | 'submission',
  ) {
    super(message);
  }
}

export class WorkflowRefreshPendingError<TPrepared = unknown> extends Error {
  readonly code = 'CONFIRMATION_REFRESH_PENDING';
  readonly confirmationSucceeded = true;

  constructor(readonly prepared?: TPrepared) {
    super(
      'The blockchain transaction was confirmed, but TraceChain could not refresh the authoritative record. Use Refresh records; do not submit the transaction again.',
    );
  }
}

export async function submitProductionTransaction(
  transaction: PreparedTransaction,
  actorWallet: string,
  options: {
    signal?: AbortSignal;
    onPhase?: (phase: 'waiting' | 'simulating' | 'submitting') => void;
    onSubmitted?: (hash: string) => void;
    trace?: TransactionTrace;
  } = {},
) {
  const trace = options.trace ?? beginTransactionTrace('submitProductionTransaction');
  const walletProvider = getConnectedWalletProvider();
  if (!walletProvider)
    throw new ProductionTransactionError(
      'METAMASK_UNAVAILABLE',
      'MetaMask is not available in this browser.',
    );
  if (transaction.chainId !== chainConfig.chainId)
    throw new ProductionTransactionError(
      'WRONG_NETWORK',
      `This transaction requires ${chainConfig.name}.`,
    );
  let submissionStarted = false;
  let confirmedReceipt: TransactionReceipt | undefined;
  const workflowKey = transaction.nextTransactions?.length
    ? `${authRequestScope()}:${actorWallet.toLowerCase()}:${transaction.chainId}:${transaction.to.toLowerCase()}:${transaction.data}:${transaction.value}`
    : undefined;
  const progress = workflowKey
    ? beginWorkflowProgress(
        ['Record evidence action', 'Publish evidence reference'],
        confirmedWorkflowSteps.has(workflowKey) ? 1 : 0,
      )
    : undefined;
  try {
    const provider = new BrowserProvider(walletProvider!);
    if ((await provider.getNetwork()).chainId !== BigInt(transaction.chainId))
      throw new ProductionTransactionError(
        'WRONG_NETWORK',
        `Switch MetaMask to ${chainConfig.name}.`,
      );
    let signer = await provider.getSigner();
    if (getAddress(await signer.getAddress()) !== getAddress(actorWallet))
      throw new ProductionTransactionError(
        'WRONG_WALLET',
        'Select the wallet used for the authenticated TraceChain session.',
      );
    if (!workflowKey || !confirmedWorkflowSteps.has(workflowKey)) {
      if (transaction.notBeforeTimestamp !== undefined) {
        const block = await waitForMinedBlockTime(
          async () => {
            const header = await provider.send('eth_getBlockByNumber', ['latest', false]);
            return {
              number: Number(BigInt(header.number)),
              timestamp: Number(BigInt(header.timestamp)),
            };
          },
          transaction.notBeforeTimestamp,
          { signal: options.signal, onWaiting: () => options.onPhase?.('waiting') },
        );
        options.signal?.throwIfAborted();
        options.onPhase?.('simulating');
        if ((await provider.getNetwork()).chainId !== BigInt(transaction.chainId))
          throw new ProductionTransactionError(
            'WRONG_NETWORK',
            `Switch MetaMask to ${chainConfig.name}.`,
          );
        signer = await provider.getSigner();
        if (getAddress(await signer.getAddress()) !== getAddress(actorWallet))
          throw new ProductionTransactionError(
            'WRONG_WALLET',
            'Select the wallet used for the authenticated TraceChain session.',
          );
        try {
          await provider.send('eth_call', [
            {
              from: actorWallet,
              to: transaction.to,
              data: transaction.data,
              value: transaction.value,
            },
            `0x${block.number.toString(16)}`,
          ]);
        } catch (error) {
          const failure = error as { data?: string; info?: { error?: { data?: string } } };
          let name: string | undefined;
          try {
            name = new Interface(transaction.simulationErrors ?? []).parseError(
              failure.data ?? failure.info?.error?.data ?? '0x',
            )?.name;
          } catch {
            /* No known ABI error: preserve RPC/revert classification below. */
          }
          const reasons: Record<string, string> = {
            InvalidInput:
              'Check product validity, production/arrival times, locations and whether this transfer already exists.',
            InvalidState: 'Refresh the product and pickup location state.',
            InsufficientInventory: 'Refresh available stock at the pickup location.',
            Unauthorized: 'Check current sender/recipient roles, credentials and permissions.',
          };
          if (name && reasons[name])
            throw new ProductionTransactionError(
              'REVERTED',
              `Handoff simulation rejected (${name}). ${reasons[name]} No transaction was submitted.`,
              'simulation',
            );
          throw error;
        }
      }
      options.signal?.throwIfAborted();
      options.onPhase?.('submitting');
      submissionStarted = true;
      const walletStarted = trace ? performance.now() : 0;
      const pending = await sendPreparedTransaction(signer, transaction);
      if (trace) trace.recordWalletApprovalAndBroadcast(performance.now() - walletStarted);
      options.onSubmitted?.(pending.hash);
      const receiptStarted = trace ? performance.now() : 0;
      const receipt = await pending.wait();
      if (!receipt)
        throw new ProductionTransactionError(
          'RPC_ERROR',
          'The transaction was sent, but its confirmation is unavailable. Check MetaMask activity and refresh records before submitting again.',
          'submission',
        );
      if (receipt.status !== 1)
        throw new ProductionTransactionError(
          'REVERTED',
          'The mined blockchain transaction failed. Refresh the record before deciding whether to retry.',
          'mined',
        );
      if (trace) trace.recordMinedReceipt(performance.now() - receiptStarted, receipt.blockNumber);
      confirmedReceipt = receipt;
      recordConfirmedBlock(receipt.blockNumber);
      invalidateNavigationActions(undefined, receipt.blockNumber);
      notify('Blockchain transaction confirmed.', 'success');
      if (workflowKey) {
        confirmedWorkflowSteps.add(workflowKey);
        if (confirmedWorkflowSteps.size > 128)
          confirmedWorkflowSteps.delete(confirmedWorkflowSteps.values().next().value!);
      }
    }
    if (workflowKey) progress?.advance();
    for (const next of transaction.nextTransactions ?? []) {
      let session;
      try {
        session = await getAuthSession();
      } catch {
        throw new WorkflowContinuationError(
          'Step 1 is confirmed. Authorization could not be checked. Retry to resume publication.',
        );
      }
      if (
        !session.authenticated ||
        !session.authorizationReady ||
        !session.address ||
        getAddress(session.address) !== getAddress(actorWallet)
      )
        throw new WorkflowContinuationError(
          'Step 1 is confirmed. Sign in with the authorized company wallet before resuming publication.',
        );
      try {
        await submitProductionTransaction(next, actorWallet);
      } catch (error) {
        throw new WorkflowContinuationError(
          `Step 1 is confirmed. ${error instanceof ProductionTransactionError ? error.message : 'The publication step did not complete.'} Retry to resume publication.`,
        );
      }
    }
    if (trace && !trace.managed) {
      setPendingVisibilityTrace(trace);
    }
    return confirmedReceipt;
  } catch (error) {
    if (trace && !trace.managed) {
      trace.finish('failed');
    }
    if (error instanceof WorkflowContinuationError) throw error;
    if (options.signal?.aborted && !submissionStarted)
      throw new BlockchainTimeWaitError('HANDOFF_CANCELLED');
    if (error instanceof BlockchainTimeWaitError) throw error;
    if (error instanceof ProductionTransactionError) throw error;
    const candidate = error as {
      code?: number | string;
      info?: { error?: { code?: number } };
      message?: string;
      shortMessage?: string;
      action?: string;
      receipt?: { status?: number };
    };
    if (
      candidate.code === 4001 ||
      candidate.code === 'ACTION_REJECTED' ||
      candidate.info?.error?.code === 4001
    )
      throw new ProductionTransactionError(
        'REJECTED',
        'The MetaMask request was cancelled. No later workflow step was submitted.',
      );
    if (candidate.code === 'CALL_EXCEPTION') {
      const phase =
        candidate.receipt?.status === 0
          ? 'mined'
          : candidate.action === 'estimateGas' || candidate.action === 'call'
            ? 'simulation'
            : 'submission';
      throw new ProductionTransactionError(
        'REVERTED',
        phase === 'mined'
          ? 'The mined blockchain transaction failed. Refresh the record before deciding whether to retry.'
          : phase === 'simulation'
            ? 'Transaction simulation failed before submission. Refresh the record and check its stock, times, locations and permissions. No transaction was submitted.'
            : 'The blockchain rejected the transaction request. Check MetaMask activity and refresh the record before retrying.',
        phase,
      );
    }
    throw new ProductionTransactionError(
      'RPC_ERROR',
      'MetaMask or the blockchain RPC could not complete the transaction.',
    );
  } finally {
    progress?.finish();
  }
}

export async function completePreparedWorkflow<
  T extends { actorWallet: string; state: string; transaction?: PreparedTransaction },
>(
  prepare: () => Promise<T>,
  onStage?: (stage: 'wallet' | 'confirming' | 'syncing', txHash?: string) => void,
): Promise<T> {
  const trace = beginTransactionTrace('completePreparedWorkflow', { managed: true });
  const first = trace ? await trace.capturePrepare(prepare) : await prepare();
  if (first.state === 'COMPLETE') {
    trace?.finish('complete');
    return first;
  }
  if (!first.transaction) {
    trace?.finish('failed');
    throw new Error('The API did not return the required transaction.');
  }
  onStage?.('wallet');
  let receipt: TransactionReceipt | undefined;
  try {
    receipt = await submitProductionTransaction(first.transaction, first.actorWallet, {
      onSubmitted: (hash) => onStage?.('confirming', hash),
      trace,
    });
  } catch (error) {
    trace?.finish('failed');
    throw error;
  }
  onStage?.('syncing', receipt?.hash);
  const controller = new AbortController();
  try {
    const completed = await reconcileRecord(
      `workflow:${first.actorWallet.toLowerCase()}:${receipt?.hash ?? first.transaction.data.slice(0, 18)}`,
      async () => {
        const next = await prepare();
        if (next.state !== 'COMPLETE') {
          throw Object.assign(new Error('Workflow state still updating'), {
            status: 409,
            code: 'WORKFLOW_INDEX_PENDING',
          });
        }
        return next;
      },
      controller.signal,
      {
        pendingCode: 'WORKFLOW_INDEX_PENDING',
        delays: [0, 1500, 3000, 5000],
        message: 'Confirmed, but records are still updating.',
        trace,
      },
    );
    trace?.markVisibleNow();
    trace?.finish('complete');
    return completed;
  } catch {
    trace?.markPendingVisibility('reconcile_timed_out_or_failed');
    trace?.finish('pending_visibility');
    throw new WorkflowRefreshPendingError(first);
  } finally {
    controller.abort();
  }
}
