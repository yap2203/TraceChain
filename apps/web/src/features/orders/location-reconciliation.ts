import { authRequestScope } from '../auth/auth-request-scope';
import { getConfirmedCompanyLocation, type ConfirmedCompanyLocation } from './orders.api';

export interface PendingLocation {
  location: string;
  transactionHash?: string;
  warehouseTransaction?: string;
  wallet: string;
  chainId: number;
  contractAddress: string;
  confirmed: boolean;
}
const active = new Map<
  string,
  { promise: Promise<ConfirmedCompanyLocation>; signal: AbortSignal }
>();
export function reconcileLocation(
  pending: PendingLocation,
  signal: AbortSignal,
  delays = [0, 1500, 3000, 5000, 8000, 12000, 15000, 15000],
) {
  const scope = authRequestScope();
  const key = `${scope}:${JSON.stringify(pending)}`;
  const existing = active.get(key);
  if (existing && !existing.signal.aborted) return existing.promise;
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  const promise = (async () => {
    for (let attempt = 0; attempt < delays.length; attempt += 1) {
      bounded.throwIfAborted();
      if (delays[attempt]) await pause(delays[attempt], bounded);
      if (scope !== authRequestScope()) throw new Error('The wallet session changed.');
      try {
        const result = await getConfirmedCompanyLocation(
          pending.location,
          pending.transactionHash,
          pending.warehouseTransaction,
          AbortSignal.any([bounded, AbortSignal.timeout(10_000)]),
        );
        if (scope !== authRequestScope()) throw new Error('The wallet session changed.');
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
      } catch (cause) {
        bounded.throwIfAborted();
        const error = cause as { status?: number; code?: string };
        if (
          error.status &&
          error.status < 500 &&
          !(error.status === 409 && error.code === 'LOCATION_INDEX_PENDING')
        )
          throw cause;
      }
    }
    throw new Error(
      pending.confirmed
        ? 'The transaction confirmed, but your location list has not updated. Retry loading; do not register it again.'
        : 'The transaction outcome is not yet available. Check MetaMask activity and retry loading; do not register it again.',
    );
  })().finally(() => {
    if (active.get(key)?.promise === promise) active.delete(key);
  });
  active.set(key, { promise, signal: bounded });
  return promise;
}
function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const cancelled = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancelled);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancelled);
      resolve();
    }, ms);
    signal.addEventListener('abort', cancelled, { once: true });
    if (signal.aborted) cancelled();
  });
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
