type Stage = 'wallet' | 'confirming';
const pending = new Map<symbol, Stage>();
const listeners = new Set<() => void>();

export interface WorkflowContinuation {
  completed: string;
  next: string;
  reason: string;
}
let continuation: (WorkflowContinuation & { finish: (proceed: boolean) => void }) | undefined;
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
  return new Promise((resolve) => {
    continuation = {
      ...input,
      finish: (proceed) => {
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
  return pending.size ? 'confirming' : undefined;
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
