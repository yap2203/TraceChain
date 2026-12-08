import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { authRequestScope, subscribeAuthRequestScope } from '../auth/auth-request-scope';
import { reconcileRecord } from '../blockchain/reconcile-record';
import { getConfirmedOrder, type ConfirmedOrder } from './orders.api';

export interface PendingRequest {
  requestId: string;
  itemId: string;
  wallet: string;
  chainId: number;
  contractAddress: string;
  transactionHash?: string;
  stage: 'awaiting-wallet' | 'submitted' | 'confirmed';
}
export interface RequestBinding {
  wallet: string;
  chainId: number;
  contractAddress: string;
}
const storageKey = 'tracechain:pending-orders:v1';
const listeners = new Set<() => void>();
const hash = (value: unknown) => typeof value === 'string' && /^0x[\da-f]{64}$/i.test(value);
const address = (value: unknown) => typeof value === 'string' && /^0x[\da-f]{40}$/i.test(value);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
function recover(): PendingRequest[] {
  try {
    const values: unknown = JSON.parse(sessionStorage.getItem(storageKey) ?? '[]');
    if (!Array.isArray(values)) return [];
    return values
      .filter(
        (v): v is PendingRequest =>
          v &&
          hash(v.requestId) &&
          hash(v.itemId) &&
          address(v.wallet) &&
          address(v.contractAddress) &&
          Number.isSafeInteger(v.chainId) &&
          (!v.transactionHash || hash(v.transactionHash)) &&
          ['awaiting-wallet', 'submitted', 'confirmed'].includes(v.stage),
      )
      .map((v) => ({
        requestId: v.requestId,
        itemId: v.itemId,
        wallet: v.wallet,
        chainId: v.chainId,
        contractAddress: v.contractAddress,
        transactionHash: v.transactionHash,
        // A saved wallet prompt cannot be restarted. Only read its outcome after reload.
        stage: v.stage === 'awaiting-wallet' ? 'submitted' : v.stage,
      }));
  } catch {
    return [];
  }
}
let tracked = recover();
function publish() {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(tracked));
  } catch {
    /* In-memory tracking still works; storage is not an authorization source. */
  }
  listeners.forEach((listener) => listener());
}
function matches(value: PendingRequest, binding: RequestBinding) {
  return (
    same(value.wallet, binding.wallet) &&
    value.chainId === binding.chainId &&
    same(value.contractAddress, binding.contractAddress)
  );
}
export function pendingRequestFor(binding: RequestBinding) {
  return tracked.find((value) => matches(value, binding));
}
export function trackRequest(value: PendingRequest) {
  tracked = [...tracked.filter((row) => !matches(row, value)), value];
  publish();
}
export function forgetRequest(value: PendingRequest) {
  tracked = tracked.filter((row) => !(matches(row, value) && same(row.requestId, value.requestId)));
  publish();
}
export function resetRequestTrackingForTests() {
  tracked = [];
  publish();
}

export function reconcileRequest(value: PendingRequest, signal: AbortSignal, delays?: number[]) {
  return reconcileRecord(
    `order:${JSON.stringify(value)}`,
    async (attemptSignal) => {
      const result = await getConfirmedOrder(value.requestId, value.transactionHash, attemptSignal);
      if (
        !same(result.actor, value.wallet) ||
        result.chainId !== value.chainId ||
        !same(result.ordersAddress, value.contractAddress) ||
        !same(result.order.orderId, value.requestId)
      )
        throw Object.assign(new Error('The request does not match this wallet and deployment.'), {
          status: 403,
        });
      return result;
    },
    signal,
    {
      pendingCode: 'ORDER_INDEX_PENDING',
      delays,
      message:
        value.stage === 'confirmed'
          ? 'Your action is confirmed on the blockchain. Your records are still updating, so check again in a moment. You do not need to do it again.'
          : 'We are still waiting for the blockchain to confirm your action. Check MetaMask activity, then check again.',
    },
  );
}

export function useRequestReconciliation(
  binding: RequestBinding | undefined,
  enabled: boolean,
  onAvailable: (value: ConfirmedOrder) => Promise<void>,
) {
  const values = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => tracked,
    () => tracked,
  );
  const scope = useSyncExternalStore(subscribeAuthRequestScope, authRequestScope, authRequestScope);
  const pending = binding ? values.find((value) => matches(value, binding)) : undefined;
  const callback = useRef(onAvailable);
  callback.current = onAvailable;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ key?: string; loading: boolean; error?: string }>({
    loading: false,
  });
  const key = pending
    ? `${pending.wallet}:${pending.chainId}:${pending.contractAddress}:${pending.requestId}`
    : '';
  const canRead = Boolean(pending && pending.stage !== 'awaiting-wallet');
  useEffect(() => {
    if (!pending || !enabled || pending.stage === 'awaiting-wallet') return;
    const controller = new AbortController(),
      ownerScope = authRequestScope();
    let confirmed = pending.stage === 'confirmed';
    setState({ key, loading: true });
    void reconcileRequest(pending, controller.signal)
      .then(async (result) => {
        if (controller.signal.aborted || ownerScope !== authRequestScope()) return;
        confirmed = true;
        if (pending.stage !== 'confirmed')
          trackRequest({
            ...pending,
            stage: 'confirmed',
            transactionHash: result.order.transactionHash ?? pending.transactionHash,
          });
        await callback.current(result); // One list refresh after the targeted record becomes available.
        if (!controller.signal.aborted && ownerScope === authRequestScope()) forgetRequest(pending);
      })
      .catch(() => {
        if (!controller.signal.aborted && ownerScope === authRequestScope())
          setState({
            key,
            loading: false,
            error: confirmed
              ? 'Your action is confirmed on the blockchain. Your records are still updating, so check again in a moment. You do not need to do it again.'
              : 'We are still waiting for the blockchain to confirm your action. Check MetaMask activity, then check again.',
          });
      });
    return () => controller.abort();
  }, [key, canRead, enabled, scope, attempt]);
  return {
    pending,
    loading: state.key === key && state.loading,
    error: state.key === key ? state.error : undefined,
    retry: () => setAttempt((value) => value + 1),
  };
}
