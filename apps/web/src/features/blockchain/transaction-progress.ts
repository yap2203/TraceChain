type Stage = 'preparing' | 'wallet' | 'confirming';
const pending = new Map<symbol, Stage>();
const listeners = new Set<() => void>();
let flow: { token: symbol; steps: string[]; completed: number; preparingLabel: string } | undefined;
export const workflowProgress = () => flow;
export function beginWorkflowProgress(
  steps: string[],
  completed = 0,
  preparingLabel = 'Preparing transaction',
) {
  const token = Symbol();
  flow = { token, steps, completed, preparingLabel };
  listeners.forEach((listener) => listener());
  return {
    finish: () => {
      if (flow?.token === token) {
        flow = undefined;
        listeners.forEach((listener) => listener());
      }
    },
  };
}

export interface WorkflowContinuation {
  completed: string;
  next: string;
  reason: string;
  continueLabel?: string;
  deferLabel?: string;
}
let continuation: (WorkflowContinuation & { finish: (proceed: boolean) => void }) | undefined;
let continuationToken: symbol | undefined;
const continuationListeners = new Set<() => void>();
export const workflowContinuation = () => continuation;
export const subscribeWorkflowContinuation = (listener: () => void) => {
  continuationListeners.add(listener);
  return () => {
    continuationListeners.delete(listener);
  };
};
/** Confirmation only: never signs, sends, or replays a transaction. */
export function continueWorkflow(input: WorkflowContinuation): Promise<boolean> {
  if (continuation)
    return Promise.reject(new Error('Complete or cancel the current wallet workflow first.'));
  const token = Symbol();
  continuationToken = token;
  return new Promise((resolve) => {
    continuation = {
      ...input,
      finish: (proceed) => {
        if (continuationToken !== token) return;
        continuationToken = undefined;
        continuation = undefined;
        continuationListeners.forEach((listener) => listener());
        resolve(proceed);
      },
    };
    continuationListeners.forEach((listener) => listener());
  });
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
  const update = (stage?: Stage) => {
    if (stage) pending.set(key, stage);
    else pending.delete(key);
    listeners.forEach((listener) => listener());
  };
  update('wallet');
  return {
    confirming: () => update('confirming'),
    finish: () => update(),
  };
}
