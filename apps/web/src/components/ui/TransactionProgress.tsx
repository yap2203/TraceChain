import { useEffect, useRef, useSyncExternalStore } from 'react';
import { LoadingIndicator } from './LoadingIndicator';
import {
  subscribeTransactionProgress,
  transactionProgress,
  subscribeWorkflowContinuation,
  workflowContinuation,
  workflowProgress,
} from '../../features/blockchain/transaction-progress';
import './transaction-progress.css';

export function TransactionProgress() {
  const stage = useSyncExternalStore(subscribeTransactionProgress, transactionProgress);
  const next = useSyncExternalStore(subscribeWorkflowContinuation, workflowContinuation);
  const flow = useSyncExternalStore(subscribeTransactionProgress, workflowProgress);
  const active = Boolean(stage || next);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!active || !dialog.current) return;
    const element = dialog.current;
    const overflow = document.body.style.overflow;
    const previousFocus = document.activeElement as HTMLElement | null;
    document.body.style.overflow = 'hidden';
    if (typeof element.showModal === 'function') element.showModal();
    else element.setAttribute('open', '');
    return () => {
      if (typeof element.close === 'function') element.close();
      else element.removeAttribute('open');
      document.body.style.overflow = overflow;
      previousFocus?.focus();
    };
  }, [active]);
  if (!stage && !next) return null;
  const waitingForUser = Boolean(next && (!stage || stage === 'preparing'));
  const label =
    stage === 'wallet'
      ? 'Confirm in MetaMask'
      : stage === 'preparing'
        ? (flow?.preparingLabel ?? 'Preparing transaction')
        : 'Waiting for confirmation';
  const steps = flow?.steps ?? (next ? [next.completed, next.next] : []);
  const completed = flow?.completed ?? 1;
  return (
    <dialog
      ref={dialog}
      className="transaction-progress"
      aria-label={waitingForUser ? 'Continue wallet workflow' : 'Transaction in progress'}
      aria-busy={!!stage && !waitingForUser}
      onCancel={(event) => {
        event.preventDefault();
        if (waitingForUser) next?.finish(false);
      }}
    >
      <div className="transaction-progress__content" role="status" aria-live="polite">
        {!!steps.length && (
          <ol className="transaction-progress__steps" aria-label="Workflow steps">
            {steps.map((step, index) => (
              <li
                key={index}
                data-complete={index < completed}
                aria-current={index === completed ? 'step' : undefined}
              >
                <span aria-hidden="true">{index < completed ? '✓' : index + 1}</span>
                {step}
                {index < completed && <span className="sr-only"> — Complete</span>}
              </li>
            ))}
          </ol>
        )}
        {waitingForUser && next ? (
          <>
            <strong>{next.completed}</strong>
            <p>{next.reason}</p>
            <div className="action-row">
              <button
                type="button"
                className="ui-button ui-button--secondary ui-button--medium"
                onClick={() => next.finish(false)}
              >
                {next.deferLabel ?? 'Cancel'}
              </button>
              <button
                type="button"
                className="ui-button ui-button--primary ui-button--medium"
                onClick={() => next.finish(true)}
              >
                {next.continueLabel ?? 'Continue'}
              </button>
            </div>
          </>
        ) : (
          <>
            <LoadingIndicator label={label} />
            <strong>{label}</strong>
            <p>
              {flow?.completed
                ? 'The first step is confirmed. Complete only the remaining step.'
                : stage === 'preparing'
                  ? 'Preparing the next step.'
                  : stage === 'wallet'
                    ? 'Review the transaction in your wallet.'
                    : 'Waiting for blockchain confirmation.'}
            </p>
          </>
        )}
      </div>
    </dialog>
  );
}
