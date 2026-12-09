import { BrowserProvider, type TransactionResponse } from 'ethers';
import { getConnectedWalletProvider } from '../../../auth/metamask-connection';
import { targetChainId } from '../../../../config/chain';
import {
  sendPreparedTransaction,
  type PreparedTransaction,
} from '../../../blockchain/blockchain.api';
import { reconcileRecord } from '../../../blockchain/reconcile-record';
import { authRequestScope } from '../../../auth/auth-request-scope';

export interface PermissionUpdate {
  transaction?: TransactionResponse;
  confirmed?: boolean;
  failed?: boolean;
}
/** A retry resumes the submitted transaction/readback; it never submits that operation again. */
export async function updatePermission<T>(options: {
  operation: PermissionUpdate;
  prepare: () => Promise<PreparedTransaction>;
  read: (signal: AbortSignal) => Promise<T>;
  matches: (value: T) => boolean;
  signal: AbortSignal;
  progress: (message: string) => void;
}) {
  const { operation, signal, progress } = options;
  const owner = authRequestScope();
  const assertCurrent = () => {
    signal.throwIfAborted();
    if (owner !== authRequestScope())
      throw new Error('The wallet session changed. Reload permissions.');
  };
  assertCurrent();
  if (!operation.transaction) {
    progress('Preparing permission change…');
    const prepared = await options.prepare();
    if (BigInt(prepared.chainId) !== targetChainId)
      throw new Error('The API transaction targets a different chain.');
    const provider = getConnectedWalletProvider();
    if (!provider)
      throw new Error(
        'Connect the System Admin wallet, then try again. Mobile MetaMask is supported.',
      );
    assertCurrent();
    progress('Confirm the permission change in MetaMask…');
    const signer = await new BrowserProvider(provider).getSigner();
    assertCurrent();
    operation.transaction = await sendPreparedTransaction(signer, prepared);
  }
  if (!operation.confirmed) {
    progress('Transaction submitted. Waiting for confirmation…');
    try {
      const receipt = await operation.transaction.wait();
      if (!receipt || receipt.status !== 1) {
        if (receipt?.status === 0) operation.failed = true;
        throw new Error('The transaction did not confirm successfully.');
      }
      operation.confirmed = true;
    } catch (error) {
      const failure = error as { code?: string; cancelled?: boolean; receipt?: { status: number } };
      if (failure.receipt?.status === 0 || failure.code === 'CALL_EXCEPTION' || failure.cancelled)
        operation.failed = true;
      throw error;
    }
  }
  assertCurrent();
  progress('Transaction confirmed. Updating permissions…');
  return reconcileRecord(
    `permission:${operation.transaction.hash}`,
    async (readSignal) => {
      const value = await options.read(readSignal);
      if (!options.matches(value))
        throw Object.assign(new Error('Permission readback pending'), {
          status: 409,
          code: 'PERMISSION_READ_PENDING',
        });
      return value;
    },
    signal,
    {
      pendingCode: 'PERMISSION_READ_PENDING',
      message:
        'Your action is confirmed on the blockchain. Your records are still updating, so check again in a moment. You do not need to do it again.',
    },
  );
}
