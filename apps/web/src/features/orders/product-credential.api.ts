import type { WalletProofContext } from '@tracechain/shared';
import { readableError } from '../../components/ui/feedback';
import type { PreparedTransaction } from '../blockchain/blockchain.api';
import {
  apiBase as base,
  failRequest as fail,
  orderCredentialApi,
  type OrderCredentialDetail,
} from './order-credential.api';

export type ProductCredentialDetail = OrderCredentialDetail;

export const {
  get: getProductCredential,
  register: registerProductCredential,
  revoke: revokeProductCredential,
  awaitingConfirmation,
} = orderCredentialApi('product-credentials', 'Product Credential');

export interface ProductPresentationRequest {
  requestId: string;
  status: 'REQUESTED' | 'PRESENTED' | 'VERIFIED' | 'DECLINED' | 'REJECTED' | 'EXPIRED';
  productBatchId: string;
  retailerWallet: string;
  requesterWallet: string;
  purpose: string;
  requiredClaims: string[];
  optionalClaims: string[];
  expiresAt: number;
}
export interface ProductPresentationCredential {
  model?: 'batch-v1';
  orderId: string;
  credentialId: string;
  sdJwt: string;
  claims: Record<string, unknown>;
  walletContext: WalletProofContext;
}
export interface ProductPresentationVerification extends ProductPresentationRequest {
  model?: 'batch-v1' | 'legacy-order';
  verified: boolean;
  checks: Record<string, boolean>;
  productStatus?: ProductCredentialDetail['productStatus'];
  productTransferable?: boolean;
  /** Absent unless verified, and never after rejection or the deadline. */
  claims?: Record<string, unknown>;
  transaction?: PreparedTransaction;
}

async function presentation<T>(path: string, method = 'POST', body: object = {}): Promise<T> {
  const response = await fetch(`${base}/api/product-credentials/presentation-requests${path}`, {
    method,
    credentials: 'include',
    ...(method === 'POST'
      ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  });
  if (!response.ok) await fail(response, 'The product field request service is unavailable.');
  return response.json();
}
const one = (requestId: string, action = '') => `/${encodeURIComponent(requestId)}${action}`;

export const createProductPresentationRequest = (input: {
  retailerWallet: string;
  productBatchId: string;
  requiredClaims: string[];
  optionalClaims: string[];
  purpose?: string;
  expiresAt?: number;
}) =>
  presentation<{ requestId: string; expiresAt: number; transaction: PreparedTransaction }>(
    '',
    'POST',
    input,
  );
export const getProductPresentationRequest = (requestId: string) =>
  presentation<ProductPresentationRequest>(one(requestId), 'GET');
export const getProductPresentationMaterial = (requestId: string) =>
  presentation<
    ProductPresentationRequest & {
      credentials: ProductPresentationCredential[];
      /** Credentials the server could not read. */
      skippedCredentials?: Array<{ orderId: string; credentialId: string }>;
    }
  >(one(requestId, '/material'), 'GET');
export const presentProductFields = (requestId: string, signed: string) =>
  presentation<{ state: 'TRANSACTION_REQUIRED' | 'COMPLETE'; transaction?: PreparedTransaction }>(
    one(requestId, '/present'),
    'POST',
    { presentation: signed },
  );
export const verifyProductPresentation = (requestId: string) =>
  presentation<ProductPresentationVerification>(one(requestId, '/verify'));
export const declineProductPresentation = (requestId: string) =>
  presentation<{ transaction: PreparedTransaction }>(one(requestId, '/decline'));
export const rejectProductPresentation = (requestId: string, reason: string) =>
  presentation<{ transaction: PreparedTransaction }>(one(requestId, '/reject'), 'POST', { reason });

export interface ProductAccessGrantState {
  model?: 'batch-v1';
  available: boolean;
  assignedDistributorWallet?: string | null;
  grant: null | {
    grantId: string;
    distributorWallet: string;
    claims: string[];
    active: boolean;
    revokedAt: number | null;
    credentialExpired?: boolean;
    accessUntil?: number | null;
  };
}
export interface SharedProductCredential {
  model?: 'batch-v1';
  orderedQuantity?: string;
  orderId: string;
  productBatchId: string;
  status: string;
  expired?: boolean;
  validUntil?: number;
  productStatus?: ProductCredentialDetail['productStatus'];
  productTransferable?: boolean;
  verification: NonNullable<ProductCredentialDetail['verification']>;
  claims?: Record<string, unknown>;
}

/** null means the API has no such route (older server), so the screen hides the feature. */
async function accessRequest<T>(orderId: string, path: string, body?: object): Promise<T | null> {
  const response = await fetch(
    `${base}/api/product-credentials/${encodeURIComponent(orderId)}${path}`,
    {
      method: body ? 'POST' : 'GET',
      credentials: 'include',
      ...(body
        ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : {}),
    },
  );
  if (response.ok) return response.json();
  const error = (await response.json().catch(() => ({}))).error;
  if (response.status === 404 && !error?.code) return null;
  // Not thrown through failRequest: these states are shown in place and must not toast.
  throw Object.assign(
    new Error(readableError(error?.message, 'Carrier access is unavailable right now.')),
    { code: error?.code as string | undefined },
  );
}
export const getProductAccessGrant = (orderId: string) =>
  accessRequest<ProductAccessGrantState>(orderId, '/access-grant');
export const saveProductAccessGrant = (orderId: string, claims: string[]) =>
  accessRequest<ProductAccessGrantState>(orderId, '/access-grant', { claims });
export const revokeProductAccessGrant = (orderId: string) =>
  accessRequest<ProductAccessGrantState>(orderId, '/access-grant/revoke', {});
export async function getSharedProductCredential(
  orderId: string,
): Promise<SharedProductCredential | null> {
  const result = await accessRequest<
    Omit<SharedProductCredential, 'claims'> & { credential?: { claims: Record<string, unknown> } }
  >(orderId, '/shared');
  if (!result) return null;
  // The SD-JWT is dropped here so it never reaches component state.
  const { credential, ...shared } = result;
  return { ...shared, claims: credential?.claims };
}
