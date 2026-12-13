import { authRequestScope } from '../../../auth/auth-request-scope';
import { reconcileRecord } from '../../../blockchain/reconcile-record';
import {
  getEvidenceDetails,
  type ProductionEvidenceRequest,
} from '../../../production-flow/production-flow.api';

export const EVIDENCE_PENDING_MESSAGE =
  'Confirmed on chain, but the latest status is not available yet. Check again shortly; do not submit it again.';

// EvidenceRegistry statuses only move forward: 1 awaiting, 2 received, 3 to 6 closed.
const rank = (status: number) => Math.min(status, 3);

// Rows each wallet session saw change, so an older list answer never moves one back.
type Changed = { row: ProductionEvidenceRequest; created: boolean };
const changed = new Map<string, Map<string, Changed>>();

/**
 * `withCreated` also adds requests this session created that the list does not show yet. Only the
 * list they were created on may ask: the other lists of the same wallet hold different requests.
 */
export function withChangedEvidence(rows: ProductionEvidenceRequest[], withCreated = false) {
  const known = changed.get(authRequestScope());
  if (!known?.size) return rows;
  const listed = new Set<string>();
  const merged = rows.map((row) => {
    const key = row.requestId.toLowerCase();
    listed.add(key);
    const entry = known.get(key);
    if (!entry || rank(entry.row.status) <= rank(row.status)) return row;
    return {
      ...row,
      status: entry.row.status,
      presentationExpiresAt: entry.row.presentationExpiresAt,
      updatedAt: entry.row.updatedAt,
    };
  });
  if (!withCreated) return merged;
  const unlisted = [...known]
    .filter(([key, entry]) => entry.created && !listed.has(key))
    .map(([, entry]) => entry.row);
  return [...unlisted, ...merged];
}

/**
 * After a confirmed transaction, reads only that request until its status leaves the one in `row`
 * (0 for a new request) and remembers it. False when the change has not appeared yet.
 */
export async function readChangedEvidence(row: ProductionEvidenceRequest) {
  const scope = authRequestScope();
  const pending = () =>
    Object.assign(new Error('Evidence request still updating'), {
      status: 409,
      code: 'EVIDENCE_REQUEST_PENDING',
    });
  try {
    const next = await reconcileRecord(
      `evidence-request:${row.requestId}`,
      async () => {
        const details = await getEvidenceDetails(row.requestId).catch((cause) => {
          if ((cause as { status?: number }).status === 404) throw pending();
          throw cause;
        });
        if (details.status === row.status) throw pending();
        return details;
      },
      new AbortController().signal,
      { pendingCode: 'EVIDENCE_REQUEST_PENDING', message: EVIDENCE_PENDING_MESSAGE },
    );
    if (scope !== authRequestScope()) return false;
    const rows = changed.get(scope) ?? new Map<string, Changed>();
    const key = row.requestId.toLowerCase();
    changed.set(
      scope,
      rows.set(key, {
        created: row.status === 0 || !!rows.get(key)?.created,
        row: {
          ...row,
          status: next.status,
          dueAt: next.dueAt,
          presentationExpiresAt: next.presentationExpiresAt,
          updatedAt: Math.floor(Date.now() / 1000),
        },
      }),
    );
    return true;
  } catch {
    // The transaction is already confirmed: callers show the pending message, not a failure.
    return false;
  }
}
