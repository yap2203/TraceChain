import { Alert, Btn, TechnicalDetails } from '../workspaces/shared/ui';
import { transactionExplorerUrl } from '../blockchain/tx-explorer';

export interface TransactionSyncBannerProps {
  status: 'syncing' | 'timeout';
  syncingMessage?: string;
  timeoutMessage?: string;
  txHash?: string;
  onRetry?: () => void;
  busy?: boolean;
  announce?: boolean;
}

/** Shared status banner for confirmed transactions whose indexed view is still catching up. */
export function TransactionSyncBanner({
  status,
  syncingMessage = 'Confirmed. Updating your order…',
  timeoutMessage = 'Your transaction is confirmed. The latest details are taking longer to appear.',
  txHash,
  onRetry,
  busy = false,
  announce = true,
}: TransactionSyncBannerProps) {
  const explorerUrl = transactionExplorerUrl(txHash);
  return (
    <div
      role={announce ? 'status' : undefined}
      aria-live={announce ? undefined : 'polite'}
      className="grid gap-2"
    >
      <Alert
        type={status === 'timeout' ? 'warning' : 'info'}
        message={status === 'timeout' ? timeoutMessage : syncingMessage}
      />
      {(explorerUrl || (status === 'timeout' && onRetry)) && (
        <div className="flex flex-wrap items-center gap-3">
          {status === 'timeout' && onRetry && (
            <Btn variant="outline" disabled={busy} onClick={onRetry}>
              Check for updates
            </Btn>
          )}
          {explorerUrl && (
            <a
              href={explorerUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-[13px] font-medium text-[var(--c-accent)] hover:underline"
            >
              View transaction
            </a>
          )}
        </div>
      )}
      {!explorerUrl && txHash && (
        <TechnicalDetails fields={[{ label: 'Transaction hash', value: txHash }]} />
      )}
    </div>
  );
}
