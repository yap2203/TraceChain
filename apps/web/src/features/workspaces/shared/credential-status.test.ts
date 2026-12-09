import { describe, expect, it } from 'vitest';
import { BADGE } from './ui/Badge';
import { credentialStatusBadge } from './credential-status';
import { shipmentStatusVariant } from './shipment-status';

const RED = BADGE.rejected.color;
const AMBER = BADGE.pending.color;
const GREEN = BADGE.verified.color;
const GREY = BADGE.expired.color;

describe('credentialStatusBadge', () => {
  it.each([
    ['ACTIVE', 'Active', GREEN],
    ['VERIFIED', 'Verified', GREEN],
    ['approved', 'Approved', GREEN],
    ['PENDING', 'Pending', AMBER],
    ['additional evidence required', 'Additional evidence required', AMBER],
    ['SUSPENDED', 'Suspended', AMBER],
    ['REVOKED', 'Revoked', RED],
    ['RECALLED', 'Recalled', RED],
    ['EXPIRED', 'Expired', RED],
    ['REJECTED', 'Rejected', RED],
    ['INVALID', 'Invalid', RED],
    ['VERIFICATION_FAILED', 'Verification failed', RED],
    ['UNAVAILABLE', 'Unavailable', GREY],
    ['withdrawn', 'Withdrawn', GREY],
    ['CANCELLED', 'Cancelled', GREY],
    ['RECEIVED', 'Received', GREEN],
    ['DISCREPANCY_REPORTED', 'Discrepancy', RED],
    ['DISCREPANCY', 'Discrepancy', RED],
    ['REQUESTED', 'Requested', AMBER],
    ['REQUEST_PENDING', 'Request pending', AMBER],
    ['NOT_REGISTERED', 'Not registered', AMBER],
    ['NOT_VERIFIED', 'Not verified', AMBER],
    ['FAILED', 'Failed', RED],
    ['SUBMITTED', 'Submitted', BADGE.shared.color],
    ['AWAITING_RECEIPT', 'Awaiting receipt', BADGE.shared.color],
    ['NOT_DISCLOSED', 'Not disclosed', BADGE.default.color],
    ['NOT_REQUESTED', 'Not disclosed', BADGE.default.color],
    ['RECORDED', 'Recorded', BADGE.default.color],
  ])('%s is shown as "%s" in the right colour', (status, label, color) => {
    const badge = credentialStatusBadge(status);
    expect(badge.label).toBe(label);
    expect(BADGE[badge.variant].color).toBe(color);
  });

  it('keeps Expired red, never the grey void colour', () => {
    expect(BADGE[credentialStatusBadge('EXPIRED').variant].color).not.toBe(GREY);
  });

  it.each([
    'AWAITING_RECEIPT',
    'RECEIVED',
    'REJECTED',
    'CANCELLED',
    'DISCREPANCY',
    'DISCREPANCY_REPORTED',
  ])('colours custody event %s like the shipment status', (key) => {
    const badge = credentialStatusBadge(key);
    expect(BADGE[badge.variant].color).toBe(BADGE[shipmentStatusVariant(badge.label)].color);
  });

  it('shows unknown values neutral in sentence case, not as an error', () => {
    expect(credentialStatusBadge('SOME_NEW_STATE')).toEqual({
      label: 'Some new state',
      variant: 'default',
    });
  });

  it.each([undefined, null, '', '  '])('shows %j as unavailable', (status) => {
    expect(credentialStatusBadge(status)).toEqual({ label: 'Unavailable', variant: 'expired' });
  });
});
