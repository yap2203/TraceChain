import { useCallback, useEffect, useRef, useState } from 'react';

import { authRequestScope } from '../../../auth/auth-request-scope';
import { getApplication, getApplications } from '../../../blockchain/blockchain.api';
import { reconcileRecord } from '../../../blockchain/reconcile-record';
import { invalidateReadCache } from '../../shared/read-cache';
import type { ApplicationStatus, ChainApplication } from './types';

export function useChainApplications() {
  const [applications, setApplications] = useState<ChainApplication[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const reads = useRef(0);
  // Confirmed decisions that a list answer may still trail. `before` is the update time each one
  // replaced; `updatedAt` is the new one, once the single read has seen it.
  const decisions = useRef(
    new Map<string, { status: ApplicationStatus; before: number; updatedAt?: number }>(),
  );
  const keepNewer = useCallback((row: ChainApplication) => {
    const decision = decisions.current.get(row.id);
    if (!decision) return row;
    const trails = decision.updatedAt
      ? row.updatedAt < decision.updatedAt
      : row.updatedAt <= decision.before;
    return trails
      ? { ...row, status: decision.status, updatedAt: decision.updatedAt ?? row.updatedAt }
      : row;
  }, []);

  const reload = useCallback(async () => {
    const version = ++reads.current,
      ownerScope = authRequestScope();
    const current = () => version === reads.current && ownerScope === authRequestScope();
    setLoading(true);
    setError('');
    try {
      const result = await getApplications<ChainApplication>();
      if (current()) setApplications(result.applications.map(keepNewer));
    } catch (cause) {
      if (!current()) return;
      setError(
        cause instanceof Error
          ? cause.message
          : 'Local blockchain applications could not be loaded.',
      );
    } finally {
      if (version === reads.current) setLoading(false);
    }
  }, [keepNewer]);

  /** Shows a confirmed decision at once, then reloads the list without making the caller wait. */
  const decide = useCallback(
    (application: ChainApplication, status: ApplicationStatus) => {
      const before = application.updatedAt,
        ownerScope = authRequestScope();
      decisions.current.set(application.id, { status, before });
      setApplications((rows) => rows.map(keepNewer));
      invalidateReadCache('blockchain');
      // The one decided record first, then the list; the caller waits for neither.
      // A node behind the receipt answers with the old record, so read until the decision is in it.
      void reconcileRecord(
        `application:${application.id}:${before}`,
        async () => {
          const { application: read } = await getApplication<ChainApplication>(application.id);
          if (read.updatedAt <= before)
            throw Object.assign(new Error('Not updated yet.'), { status: 409, code: 'STALE' });
          return read;
        },
        new AbortController().signal,
        { pendingCode: 'STALE', message: 'Transaction confirmed. Refresh to check it.' },
      )
        .then((read) => {
          if (ownerScope !== authRequestScope()) return;
          decisions.current.set(read.id, {
            status: read.status,
            before,
            updatedAt: read.updatedAt,
          });
          // Only the decision: the rest of this row may have come from a fuller read.
          setApplications((rows) =>
            rows.map((row) =>
              row.id === read.id ? { ...row, status: read.status, updatedAt: read.updatedAt } : row,
            ),
          );
        })
        // The receipt already confirmed the decision, which stays shown.
        .catch(() => undefined);
      void reload();
    },
    [keepNewer, reload],
  );

  useEffect(() => {
    void reload();
  }, [reload]);
  return { applications, error, loading, reload, decide };
}
