/** CredentialRegistry.CredentialStatus. */
export const CredentialStatusCode = { NONE: 0, ACTIVE: 1, SUSPENDED: 2, REVOKED: 3 } as const;

/** CredentialRegistry.CredentialType. */
export const CredentialTypeCode = {
  NONE: 0,
  COMPANY_ROLE: 1,
  INGREDIENT: 2,
  EVIDENCE_PRESENTATION: 3,
  PRODUCT: 4,
} as const;

export type CredentialLifecycle =
  'MISSING' | 'ACTIVE' | 'SUSPENDED' | 'REVOKED' | 'EXPIRED' | 'UNKNOWN';

type LifecycleRecord = { status: number; expiresAt: number };

/** Suspension and revocation outrank expiry. Times are in seconds. */
export function credentialLifecycle(
  record: LifecycleRecord | null | undefined,
  nowSeconds: number,
): CredentialLifecycle {
  if (!record?.status) return 'MISSING';
  if (record.status === CredentialStatusCode.SUSPENDED) return 'SUSPENDED';
  if (record.status === CredentialStatusCode.REVOKED) return 'REVOKED';
  if (!(record.expiresAt > nowSeconds)) return 'EXPIRED';
  return record.status === CredentialStatusCode.ACTIVE ? 'ACTIVE' : 'UNKNOWN';
}

/** Lifecycle and type only: callers still check hash, subject, issuer and reference bindings. */
export function isActiveCredential<T extends LifecycleRecord & { credentialType: number }>(
  record: T | null | undefined,
  credentialType: number,
  nowSeconds: number,
): record is T {
  return (
    credentialLifecycle(record, nowSeconds) === 'ACTIVE' &&
    record?.credentialType === credentialType
  );
}
