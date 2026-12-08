import { reconcileRecord } from '../blockchain/reconcile-record';
import { getConfirmedCompanyLocation } from './orders.api';

export interface PendingLocation {
  location: string;
  transactionHash?: string;
  warehouseTransaction?: string;
  wallet: string;
  chainId: number;
  contractAddress: string;
  confirmed: boolean;
}
export function reconcileLocation(
  pending: PendingLocation,
  signal: AbortSignal,
  delays?: number[],
) {
  return reconcileRecord(
    `location:${JSON.stringify(pending)}`,
    async (attemptSignal) => {
      const result = await getConfirmedCompanyLocation(
        pending.location,
        pending.transactionHash,
        pending.warehouseTransaction,
        attemptSignal,
      );
      if (
        result.wallet.toLowerCase() !== pending.wallet.toLowerCase() ||
        result.chainId !== pending.chainId ||
        result.contractAddress.toLowerCase() !== pending.contractAddress.toLowerCase() ||
        result.location.location.toLowerCase() !== pending.location.toLowerCase() ||
        (pending.warehouseTransaction && !result.location.warehouse)
      )
        throw Object.assign(
          new Error('The location response does not match this wallet and deployment.'),
          { status: 403 },
        );
      return result;
    },
    signal,
    {
      pendingCode: 'LOCATION_INDEX_PENDING',
      delays,
      message: pending.confirmed
        ? 'Your action is confirmed on the blockchain. Your records are still updating, so check again in a moment. You do not need to do it again.'
        : 'We are still waiting for the blockchain to confirm your action. Check MetaMask activity, then check again.',
    },
  );
}
export function readPendingLocation(): PendingLocation | undefined {
  try {
    const raw = new URL(window.location.href).searchParams.get('locationUpdate');
    if (!raw) return;
    const value = JSON.parse(raw) as PendingLocation;
    if (
      /^0x[\da-f]{64}$/i.test(value.location) &&
      (value.transactionHash || value.warehouseTransaction) &&
      (!value.transactionHash || /^0x[\da-f]{64}$/i.test(value.transactionHash)) &&
      (!value.warehouseTransaction || /^0x[\da-f]{64}$/i.test(value.warehouseTransaction)) &&
      /^0x[\da-f]{40}$/i.test(value.wallet) &&
      /^0x[\da-f]{40}$/i.test(value.contractAddress) &&
      Number.isSafeInteger(value.chainId) &&
      typeof value.confirmed === 'boolean'
    )
      return value;
  } catch {
    /* An invalid recovery link never creates or confirms a record. */
  }
}
export function rememberPendingLocation(pending?: PendingLocation) {
  const url = new URL(window.location.href);
  if (pending) url.searchParams.set('locationUpdate', JSON.stringify(pending));
  else url.searchParams.delete('locationUpdate');
  window.history.replaceState(window.history.state, '', url);
}
