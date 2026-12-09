import { useSyncExternalStore } from 'react';
import './notifications.css';
import { hasProvisionalRecords, subscribeProvisional } from '../../features/blockchain/min-block';

/** Shown while a record comes from the user's own confirmed transaction but is not yet confirmed-indexed. */
export function ProvisionalNotice() {
  const provisional = useSyncExternalStore(subscribeProvisional, () => hasProvisionalRecords());
  if (!provisional) return null;
  return (
    <p role="status" className="app-provisional">
      Confirming your latest change…
    </p>
  );
}
