import type { BadgeVariant } from './ui/Badge';

export interface StatusBadgeSpec {
  label: string;
  variant: BadgeVariant;
}

const spec = (label: string, variant: BadgeVariant): StatusBadgeSpec => ({ label, variant });

/**
 * The one credential / evidence / lifecycle status → label and badge colour mapping
 * (enforce-ui-consistency, section 3). Keys are normalised (upper case, `_` for spaces).
 * Red = failed, expired or revoked; amber = waiting or suspended; grey = void or unavailable.
 * `'expired'` is the GREY badge variant (void), so Expired uses `'rejected'` (red).
 * Evidence request statuses (Accepted / Declined) stay in `proofStatusLabel`; acceptance is
 * never relabelled as verification.
 */
const STATUS: Record<string, StatusBadgeSpec> = {
  ACTIVE: spec('Active', 'active'),
  VERIFIED: spec('Verified', 'verified'),
  APPROVED: spec('Approved', 'verified'),
  PENDING: spec('Pending', 'pending'),
  REQUESTED: spec('Requested', 'pending'),
  REQUEST_PENDING: spec('Request pending', 'pending'),
  ADDITIONAL_EVIDENCE_REQUIRED: spec('Additional evidence required', 'pending'),
  NOT_REGISTERED: spec('Not registered', 'pending'),
  NOT_VERIFIED: spec('Not verified', 'pending'),
  SUBMITTED: spec('Submitted', 'shared'),
  SUSPENDED: spec('Suspended', 'suspended'),
  REVOKED: spec('Revoked', 'revoked'),
  RECALLED: spec('Recalled', 'revoked'),
  EXPIRED: spec('Expired', 'rejected'),
  REJECTED: spec('Rejected', 'rejected'),
  INVALID: spec('Invalid', 'invalid'),
  FAILED: spec('Failed', 'invalid'),
  VERIFICATION_FAILED: spec('Verification failed', 'invalid'),
  NOT_DISCLOSED: spec('Not disclosed', 'default'),
  NOT_REQUESTED: spec('Not disclosed', 'default'),
  UNAVAILABLE: spec('Unavailable', 'expired'),
  WITHDRAWN: spec('Withdrawn', 'expired'),
  // Custody events: same colours as `shipmentStatusVariant`.
  RECORDED: spec('Recorded', 'default'),
  AWAITING_RECEIPT: spec('Awaiting receipt', 'shared'),
  RECEIVED: spec('Received', 'verified'),
  DISCREPANCY: spec('Discrepancy', 'rejected'),
  DISCREPANCY_REPORTED: spec('Discrepancy', 'rejected'),
  CANCELLED: spec('Cancelled', 'expired'),
};

/** Unknown values keep a readable sentence-case label and a neutral badge; empty is Unavailable. */
export function credentialStatusBadge(status?: string | null): StatusBadgeSpec {
  const key = status
    ?.trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  if (!key) return STATUS.UNAVAILABLE;
  return (
    STATUS[key] ?? spec(key.charAt(0) + key.slice(1).toLowerCase().replaceAll('_', ' '), 'default')
  );
}
