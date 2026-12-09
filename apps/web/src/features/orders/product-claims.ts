import type { BadgeVariant } from '../workspaces/shared/ui/Badge';
import { credentialStatusBadge } from '../workspaces/shared/credential-status';

export const CREDENTIAL_STATUS: Record<string, [string, BadgeVariant]> = {
  NOT_ISSUED: ['Not issued', 'pending'],
  PENDING: ['Registration pending', 'pending'],
  REGISTERED: ['Registered', 'active'],
  REVOKED: ['Revoked', 'revoked'],
  SUSPENDED: ['Suspended', 'suspended'],
};
const unavailable = credentialStatusBadge('UNAVAILABLE');
export const statusBadge = (status: string): [string, BadgeVariant] =>
  CREDENTIAL_STATUS[status] ?? [unavailable.label, unavailable.variant];

export const credentialChecks = (signed: string) =>
  [
    ['hashMatches', 'The stored credential matches the on-chain record'],
    ['credentialValid', 'The on-chain credential is currently valid'],
    ['signedClaimsValid', signed],
    ['orderActive', 'The order is still active'],
  ] as const;

/** Selectable Product Credential fields; mirrors PRODUCT_SELECTIVE_CLAIMS in the SSI package. */
export const PRODUCT_CLAIMS = [
  ['batchReference', 'Batch reference'],
  ['productName', 'Product'],
  ['quantity', 'Quantity'],
  ['unit', 'Unit'],
  ['manufacturingDate', 'Manufactured'],
  ['expiryDate', 'Expires'],
  ['ingredientBatchIds', 'Ingredient batch IDs'],
  ['productionLocationName', 'Production location'],
  ['category', 'Category'],
  ['quality', 'Quality'],
  ['certifications', 'Certifications'],
] as const;

export const productClaimLabel = (claim: string) =>
  PRODUCT_CLAIMS.find(([key]) => key === claim)?.[1] ?? claim;

export const readable = (value: unknown): string =>
  Array.isArray(value)
    ? value.map(readable).join('; ')
    : value && typeof value === 'object'
      ? Object.entries(value)
          .map(([key, entry]) => `${key}: ${readable(entry)}`)
          .join(', ')
      : String(value);

export const productClaimValue = (claim: string, value: unknown) =>
  claim === 'manufacturingDate' || claim === 'expiryDate'
    ? new Date(String(value)).toLocaleDateString()
    : readable(value);
