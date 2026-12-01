type Stage = 'preparing' | 'wallet' | 'confirming';
const pending = new Map<symbol, Stage>();
const listeners = new Set<() => void>();
let flow: { token: symbol; steps: string[]; completed: number; preparingLabel: string } | undefined;
export const workflowProgress = () => flow;
export type TransactionResult = { status: 'success' } | { status: 'failed'; reason: string };
let result: TransactionResult | undefined;
let resultTimer: ReturnType<typeof setTimeout> | undefined;
/** Transactions confirmed since the last result, counting steps a resumed workflow had done. */
let confirmed = 0;
export const transactionResult = () => result;
const publish = () => listeners.forEach((listener) => listener());
function clearResult() {
  clearTimeout(resultTimer);
  result = undefined;
}
export function dismissTransactionResult() {
  clearResult();
  publish();
}
/** The success tick is shown briefly, and only when nothing is left to do. */
function showSuccessWhenIdle() {
  if (!confirmed || pending.size || flow || result) return;
  confirmed = 0;
  result = { status: 'success' };
  resultTimer = setTimeout(dismissTransactionResult, SUCCESS_MS);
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
      flow = undefined;
      showSuccessWhenIdle();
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
    succeed: () =>
      settle(() => {
        confirmed += 1;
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
