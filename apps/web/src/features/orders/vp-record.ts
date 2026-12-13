import { reconcileRecord } from '../blockchain/reconcile-record';
import { getCustodyCredentialVpRequest } from './orders.api';
import type { CredentialVpStatus } from '@tracechain/shared';

/** Re-reads one VP request until the server no longer reports the status it had before the action. */
export function readChangedVpRequest(
  requestId: string,
  from: CredentialVpStatus,
  signal: AbortSignal,
) {
  return reconcileRecord(
    `credential-vp:${requestId}:${from}`,
    async (attemptSignal) => {
      const next = await getCustodyCredentialVpRequest(requestId, attemptSignal);
      if (next.status === from)
        throw Object.assign(new Error('Request still updating'), {
          status: 409,
          code: 'CREDENTIAL_VP_PENDING',
        });
      return next;
    },
    signal,
    { pendingCode: 'CREDENTIAL_VP_PENDING', message: 'The request is still updating.' },
  );
}
