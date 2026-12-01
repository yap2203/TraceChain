type Stage = 'preparing' | 'wallet' | 'confirming';
const pending = new Map<symbol, Stage>();
const listeners = new Set<() => void>();
let flow: { token: symbol; steps: string[]; completed: number; preparingLabel: string } | undefined;
export const workflowProgress = () => flow;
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
      flow = undefined;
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
