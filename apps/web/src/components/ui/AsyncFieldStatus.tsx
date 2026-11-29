import { LoaderCircle } from 'lucide-react';

export interface AsyncFieldProps {
  loading?: boolean;
  loadError?: string;
  onRetry?: () => void;
  loadingLabel?: string;
  emptyLabel?: string;
}

export function AsyncFieldStatus({
  loading,
  loadError,
  onRetry,
  loadingLabel = 'Loading options…',
}: AsyncFieldProps) {
  if (loading)
    return (
      <span role="status" className="action-row" style={{ gap: 6, fontSize: 'var(--text-label)' }}>
        <LoaderCircle
          className="animate-spin motion-reduce:animate-none"
          size={14}
          aria-hidden="true"
        />
        {loadingLabel}
      </span>
    );
  if (!loadError) return null;
  return (
    <div role="alert" className="action-row" style={{ gap: 8, color: 'var(--color-error)' }}>
      <span>{loadError}</span>
      {onRetry && (
        <button
          type="button"
          className="ui-button ui-button--secondary ui-button--small"
          onClick={onRetry}
        >
          Retry
        </button>
      )}
    </div>
  );
}
