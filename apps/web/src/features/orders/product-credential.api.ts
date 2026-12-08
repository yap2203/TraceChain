import type { WalletProofContext } from '@tracechain/shared';
import { authRequestScope } from '../auth/auth-request-scope';
import type { PreparedTransaction } from '../blockchain/blockchain.api';
import { deduplicatedRead, invalidateReadCache } from '../workspaces/shared/read-cache';
import {
  apiBase as base,
  failRequest as fail,
  orderCredentialApi,
  type OrderCredentialDetail,
} from './order-credential.api';

export type ProductCredentialDetail = OrderCredentialDetail;

export const { get: getProductCredential } = orderCredentialApi(
  'product-credentials',
  'Product Credential',
);

export interface ProductPresentationRequest {
  requestId: string;
  status: 'REQUESTED' | 'PRESENTED' | 'VERIFIED' | 'DECLINED' | 'REJECTED' | 'EXPIRED';
  productBatchId: string;
  presenterWallet: string;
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
  model?: 'batch-v1';
  verified: boolean;
  checks: Record<string, boolean>;
  productStatus?: ProductCredentialDetail['productStatus'];
  productTransferable?: boolean;
  /** Absent unless verified, and never after rejection or the deadline. */
  claims?: Record<string, unknown>;
  transaction?: PreparedTransaction;
}

async function presentation<T>(path: string, method = 'POST', body: object = {}): Promise<T> {
  if (method === 'GET') {
    return deduplicatedRead('product-presentation', `${authRequestScope()}:${path}`, async () => {
      const response = await fetch(`${base}/api/product-credentials/presentation-requests${path}`, {
        method,
        credentials: 'include',
      });
      if (!response.ok) await fail(response, 'The product field request service is unavailable.');
      return response.json() as Promise<T>;
    });
  }
  const response = await fetch(`${base}/api/product-credentials/presentation-requests${path}`, {
    method,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) await fail(response, 'The product field request service is unavailable.');
  invalidateReadCache('product-presentation');
  return response.json();
}
const one = (requestId: string, action = '') => `/${encodeURIComponent(requestId)}${action}`;

export const createProductPresentationRequest = (input: {
  presenterWallet: string;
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
