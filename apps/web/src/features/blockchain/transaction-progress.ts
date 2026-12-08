import {
  claimPendingVisibilityTrace,
  withHttpCaptureBucket,
} from './transaction-timing';

type Stage = 'preparing' | 'wallet' | 'confirming';
const pending = new Map<symbol, Stage>();
const listeners = new Set<() => void>();
let flow: { token: symbol; steps: string[]; completed: number; preparingLabel: string } | undefined;
export const workflowProgress = () => flow;
export type TransactionResult =
  { status: 'success'; txHash?: string } | { status: 'failed'; reason: string };
let result: TransactionResult | undefined;
let resultTimer: ReturnType<typeof setTimeout> | undefined;
/** Transactions confirmed since the last result, counting steps a resumed workflow had done. */
let confirmed = 0;
let lastTxHash: string | undefined;
export const transactionResult = () => result;
const publish = () => listeners.forEach((listener) => listener());
/** Count of confirmed transactions; data read before the latest one is out of date. */
let writes = 0;
export const confirmedWrites = () => writes;
/** Set between the confirmation and the page showing it; keeps the finished step names. */
let update: { steps: string[]; txHash?: string } | undefined;
export const pageUpdate = () => update;
let refreshes = 0;
let graceTimer: ReturnType<typeof setTimeout> | undefined;
let limitTimer: ReturnType<typeof setTimeout> | undefined;
/** Time for the page to start reloading, and the longest the dialog waits for it. */
export const UPDATE_GRACE_MS = 500;
export const UPDATE_LIMIT_MS = 20_000;
function clearResult() {
  clearTimeout(resultTimer);
  clearTimeout(graceTimer);
  clearTimeout(limitTimer);
  result = undefined;
  update = undefined;
}
function showSuccess() {
  const txHash = update?.txHash ?? lastTxHash;
  clearResult();
  result = { status: 'success', ...(txHash ? { txHash } : {}) };
  lastTxHash = undefined;
  resultTimer = setTimeout(dismissTransactionResult, SUCCESS_MS);
  publish();
}
/** A reload of page data that follows a confirmed transaction. */
export function trackPageRefresh(request: Promise<unknown>) {
  refreshes += 1;
  const claimedTrace = claimPendingVisibilityTrace();
  const wrapped = claimedTrace
    ? withHttpCaptureBucket(claimedTrace.getRefreshBucket(), () => request)
    : request;
  void wrapped
    .then(
      () => {
        if (claimedTrace) {
          claimedTrace.markVisibleNow();
          claimedTrace.finish('complete');
        }
      },
      () => {
        if (claimedTrace) {
          claimedTrace.markPendingVisibility('refresh_failed');
          claimedTrace.finish('failed');
        }
      },
    )
    .then(() => {
      refreshes -= 1;
      if (!refreshes && update) showSuccess();
    });
}
export function dismissTransactionResult() {
  clearResult();
  publish();
}
/** Only when nothing is left to sign: wait for the page to reload, then tick briefly. */
function showSuccessWhenIdle(steps: string[] = []) {
  if (!confirmed || pending.size || flow || result) return;
  confirmed = 0;
  update = { steps, ...(lastTxHash ? { txHash: lastTxHash } : {}) };
  graceTimer = setTimeout(() => {
    if (!refreshes) showSuccess();
  }, UPDATE_GRACE_MS);
  limitTimer = setTimeout(showSuccess, UPDATE_LIMIT_MS);
}
export const SUCCESS_MS = 1500;
/**
 * Keeps the loading dialog open from the first wallet transaction of a workflow to the last.
 * A call made while a workflow is already shown joins it; only the owner can close it.
 */
export function beginWorkflowProgress(
  steps: string[],
  completed = 0,
  preparingLabel = 'Preparing transaction',
) {
  const notify = () => listeners.forEach((listener) => listener());
  if (flow) {
    if (completed > flow.completed) {
      flow = { ...flow, completed };
      notify();
    }
    return { advance: (_label?: string) => undefined, finish: () => undefined };
  }
  const token = Symbol();
  flow = { token, steps, completed, preparingLabel };
  clearResult();
  confirmed = completed;
  notify();
  return {
    advance: (label?: string) => {
      if (flow?.token !== token) return;
      flow = {
        ...flow,
        completed: flow.completed + 1,
        preparingLabel: label ?? flow.preparingLabel,
      };
      notify();
    },
    finish: () => {
      if (flow?.token !== token) return;
      // A workflow that stopped early did not succeed, even though its last transaction did.
      if (Math.max(confirmed, flow.completed) < flow.steps.length) confirmed = 0;
      const { steps } = flow;
      flow = undefined;
      showSuccessWhenIdle(steps);
      notify();
    },
  };
}

export function transactionProgress() {
  if ([...pending.values()].includes('wallet')) return 'wallet';
  return pending.size ? 'confirming' : flow ? 'preparing' : undefined;
}

export function subscribeTransactionProgress(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function beginTransaction() {
  const key = Symbol();
  let done = false;
  /** Runs once: a second wait() on the same transaction changes nothing. */
  const settle = (outcome: () => void) => {
    if (done) return;
    done = true;
    pending.delete(key);
    outcome();
    publish();
  };
  clearResult();
  if (!flow) confirmed = 0;
  pending.set(key, 'wallet');
  publish();
  return {
    confirming: () => {
      if (done) return;
      pending.set(key, 'confirming');
      publish();
    },
    succeed: (txHash?: string) =>
      settle(() => {
        confirmed += 1;
        writes += 1;
        if (txHash) lastTxHash = txHash;
        showSuccessWhenIdle();
      }),
    fail: (reason: string) =>
      settle(() => {
        confirmed = 0;
        result = { status: 'failed', reason };
      }),
    /** Closes without claiming either outcome, for example when confirmation is unknown. */
    finish: () => settle(() => undefined),
  };
}
