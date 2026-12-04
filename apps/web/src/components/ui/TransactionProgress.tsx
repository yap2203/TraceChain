import { CircleAlert, CircleCheck, Circle } from 'lucide-react';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { Button } from './Button';
import {
  dismissTransactionResult,
  pageUpdate,
  subscribeTransactionProgress,
  transactionProgress,
  transactionResult,
  workflowProgress,
} from '../../features/blockchain/transaction-progress';
import { shortTxHash, transactionExplorerUrl } from '../../features/blockchain/tx-explorer';
import './transaction-progress.css';

const STAGES = {
  wallet: ['Confirm in MetaMask', 'Review and approve the transaction in your wallet.'],
  confirming: [
    'Waiting for blockchain confirmation',
    'Your transaction has been submitted and is waiting to be included in a block.',
  ],
} as const;

interface Row {
  state: 'done' | 'active' | 'pending' | 'failed';
  title: string;
  detail?: string;
}

export function TransactionProgress() {
  const stage = useSyncExternalStore(subscribeTransactionProgress, transactionProgress);
  const flow = useSyncExternalStore(subscribeTransactionProgress, workflowProgress);
  const result = useSyncExternalStore(subscribeTransactionProgress, transactionResult);
  const update = useSyncExternalStore(subscribeTransactionProgress, pageUpdate);
  const failed = result?.status === 'failed';
  const active = Boolean(stage || result || update);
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
  if (!active) return null;
  const rows = progressRows(stage, flow, result, update);
  return (
    <dialog
      ref={dialog}
      className="transaction-progress"
      aria-label={failed ? 'Transaction failed' : 'Transaction in progress'}
      aria-busy={Boolean(stage || update) && !failed}
      onCancel={(event) => {
        event.preventDefault();
        if (failed || (update && !stage && !result)) dismissTransactionResult();
      }}
    >
      <div role={failed ? 'alert' : 'status'} aria-live="polite">
        <ol className="transaction-progress__steps" aria-label="Transaction steps">
          {rows.map((row, index) => (
            <li
              key={index}
              data-state={row.state}
              aria-current={row.state === 'active' ? 'step' : undefined}
            >
              <span className="transaction-progress__icon" aria-hidden="true">
                {row.state === 'active' ? (
                  <span className="loading-indicator__spinner" />
                ) : row.state === 'done' ? (
                  <CircleCheck />
                ) : row.state === 'failed' ? (
                  <CircleAlert />
                ) : (
                  <Circle />
                )}
              </span>
              <span>
                <strong>{row.title}</strong>
                {row.state === 'done' && <span className="sr-only"> — Complete</span>}
                {row.detail && <small>{row.detail}</small>}
              </span>
            </li>
          ))}
        </ol>
      </div>
      {update && !stage && !result && (
        <div className="action-row">
          {(() => {
            const url = transactionExplorerUrl(update.txHash);
            const label = shortTxHash(update.txHash);
            return url ? (
              <a href={url} target="_blank" rel="noopener noreferrer">
                View transaction ({label})
              </a>
            ) : label ? (
              <small>Tx: {label}</small>
            ) : null;
          })()}
          <Button variant="secondary" onClick={dismissTransactionResult}>
            Continue in background
          </Button>
        </div>
      )}
      {failed && (
        <div className="action-row">
          <Button autoFocus onClick={dismissTransactionResult}>
            Close
          </Button>
        </div>
      )}
    </dialog>
  );
}

/** A failure or success replaces the steps; otherwise the live step carries the status. */
function progressRows(
  stage: ReturnType<typeof transactionProgress>,
  flow: ReturnType<typeof workflowProgress>,
  result: ReturnType<typeof transactionResult>,
  update: ReturnType<typeof pageUpdate>,
): Row[] {
  if (update && !stage && !result)
    return [
      ...update.steps.map((title): Row => ({ state: 'done', title })),
      {
        state: 'active',
        title: 'Updating the page',
        detail:
          'Transaction confirmed — updating records. New records can take about half a minute to appear.',
      },
    ];
  if (result?.status === 'failed')
    return [{ state: 'failed', title: 'Transaction was not completed', detail: result.reason }];
  if (result)
    return [
      {
        state: 'done',
        title: 'Transaction confirmed',
        detail: 'The blockchain transaction succeeded.',
      },
    ];
  const [title, detail] =
    stage === 'wallet' || stage === 'confirming'
      ? STAGES[stage]
      : [flow?.preparingLabel ?? 'Preparing transaction', 'Keep this page open.'];
  if (flow?.steps.length) {
    const current = Math.min(flow.completed, flow.steps.length - 1);
    return flow.steps.map((step, index) =>
      index < current || index < flow.completed
        ? { state: 'done', title: step }
        : index === current
          ? { state: 'active', title, detail: `${step}. ${detail}` }
          : { state: 'pending', title: step },
    );
  }
  if (stage === 'wallet')
    return [
      { state: 'active', title, detail },
      { state: 'pending', title: STAGES.confirming[0] },
    ];
  if (stage === 'confirming')
    return [
      { state: 'done', title: 'Confirmed in MetaMask' },
      { state: 'active', title, detail },
    ];
  return [{ state: 'active', title, detail }];
}
