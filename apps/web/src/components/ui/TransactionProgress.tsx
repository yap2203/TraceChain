import { useEffect, useRef, useSyncExternalStore } from 'react';
import { LoadingIndicator } from './LoadingIndicator';
import {
  subscribeTransactionProgress,
  transactionProgress,
  workflowProgress,
} from '../../features/blockchain/transaction-progress';
import './transaction-progress.css';

export function TransactionProgress() {
  const stage = useSyncExternalStore(subscribeTransactionProgress, transactionProgress);
  const flow = useSyncExternalStore(subscribeTransactionProgress, workflowProgress);
  const active = Boolean(stage);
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
      // A dialog that had already locked scrolling unlocks it itself.
      if (overflow !== 'hidden') document.body.style.overflow = overflow;
      previousFocus?.focus();
    };
  }, [active]);
  if (!stage) return null;
  const label =
    stage === 'wallet'
      ? 'Confirm in MetaMask'
      : stage === 'preparing'
        ? (flow?.preparingLabel ?? 'Preparing transaction')
        : 'Waiting for confirmation';
  const steps = flow?.steps ?? [];
  const completed = flow?.completed ?? 0;
  return (
    <dialog
      ref={dialog}
      className="transaction-progress"
      aria-label="Transaction in progress"
      aria-busy
      onCancel={(event) => event.preventDefault()}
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
        <LoadingIndicator label={label} />
        <strong>{label}</strong>
        <p>
          {stage === 'wallet'
            ? 'Review the transaction in your wallet.'
            : stage === 'preparing'
              ? 'Preparing the next step. Keep this page open.'
              : 'Waiting for blockchain confirmation.'}
        </p>
      </div>
    </dialog>
  );
}
