import { useEffect, useRef, useSyncExternalStore } from 'react';
import { LoadingIndicator } from './LoadingIndicator';
import {
  subscribeTransactionProgress,
  transactionProgress,
  subscribeWorkflowContinuation,
  workflowContinuation,
} from '../../features/blockchain/transaction-progress';
import './transaction-progress.css';

export function TransactionProgress() {
  const stage = useSyncExternalStore(subscribeTransactionProgress, transactionProgress);
  const next = useSyncExternalStore(subscribeWorkflowContinuation, workflowContinuation);
  const active = Boolean(stage || next);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(
    () => () => {
      workflowContinuation()?.finish(false);
    },
    [],
  );
  useEffect(() => {
    if (!active || !dialog.current) return;
    const element = dialog.current;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    if (typeof element.showModal === 'function') element.showModal();
    else element.setAttribute('open', '');
    return () => {
      if (typeof element.close === 'function') element.close();
      else element.removeAttribute('open');
      document.body.style.overflow = overflow;
    };
  }, [active]);
  if (!stage && !next) return null;
  const label = stage === 'wallet' ? 'Confirm in MetaMask' : 'Confirming transaction';
  return (
    <dialog
      ref={dialog}
      className="transaction-progress"
      aria-label={stage ? 'Transaction in progress' : 'Continue wallet workflow'}
      aria-busy={!!stage}
      onCancel={(event) => {
        event.preventDefault();
        if (!stage) next?.finish(false);
      }}
    >
      <div className="transaction-progress__content" role="status" aria-live="polite">
        {!stage && next ? (
          <>
            <strong>{next.completed}</strong>
            <p>Next: {next.next}</p>
            <p>{next.reason}</p>
            <div className="action-row">
              <button
                type="button"
                className="ui-button ui-button--secondary ui-button--medium"
                onClick={() => next.finish(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="ui-button ui-button--primary ui-button--medium"
                onClick={() => next.finish(true)}
              >
                Continue
              </button>
            </div>
          </>
        ) : (
          <>
            <LoadingIndicator label={label} />
            <strong>{label}</strong>
            <p>
              {stage === 'wallet'
                ? 'Review the transaction in your wallet.'
                : 'Waiting for blockchain confirmation.'}
            </p>
          </>
        )}
      </div>
    </dialog>
  );
}
