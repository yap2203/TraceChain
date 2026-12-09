import { beginNavigationData, observeNavigationData } from '../workspaces/action-counts';
import { authRequestScope } from '../auth/auth-request-scope';
import {
  deduplicatedRead,
  invalidateReadCache,
  noteWrite,
  refreshAfterWrite,
} from '../workspaces/shared/read-cache';
import type { IngredientRequestPolicy, WalletProofContext } from '@tracechain/shared';
import { apiErrorMessage } from '../../components/ui/feedback';
import type { CompanyRole } from '@tracechain/shared';

import type { PreparedTransaction } from '../blockchain/blockchain.api';
import { gatedFetch } from '../blockchain/min-block';

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:3000').replace(
  /\/$/,
  '',
);

interface ApiErrorBody {
  error?: { code?: string; message?: string };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const countScope = authRequestScope();
  const isGet = !init?.method || init.method === 'GET';
  if (!isGet) {
    invalidateReadCache(countScope);
    noteWrite(countScope);
  }
  const execute = async () => {
    if (isGet) beginNavigationData(path, countScope);
    const url = `${API_BASE_URL}/api/production-flow${isGet ? refreshAfterWrite(countScope, path) : path}`;
    const response = await gatedFetch(
      url,
      {
        ...init,
        credentials: 'include',
        headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
      },
      countScope,
    ).catch((cause) => {
      observeNavigationData(path, undefined, countScope, true);
      throw cause;
    });
    if (!response.ok) {
      observeNavigationData(path, undefined, countScope, true);
      const body = (await response.json().catch(() => ({}))) as ApiErrorBody;
      throw Object.assign(
        new Error(apiErrorMessage(body.error?.message, 'The production workflow request failed.')),
        { status: response.status, code: body.error?.code },
      );
    }
    const result = await response.json().catch((cause) => {
      observeNavigationData(path, undefined, countScope, true);
      throw cause;
    });
    if (isGet) observeNavigationData(path, result, countScope);
    return result as T;
  };
  if (!isGet || init?.signal) return execute();
  return deduplicatedRead<T>(countScope, `production-flow:${path}`, execute);
}

export interface ProductionIngredient {
  accepted?: boolean;
  availableQuantity: string;
  batchId: string;
  expiresAt: number;
  supplier: string;
  supplierName?: string;
  unit: string;
}

export interface ProductionEvidenceRequest {
  accepted: boolean;
  dueAt: number;
  ingredientBatchId: string;
  productBatchId?: string;
  presentationExpiresAt: number;
  requestId: string;
  requester: string;
  requesterRole?: CompanyRole;
  manufacturerName?: string;
  requesterName?: string;
  status: number;
  supplier: string;
  supplierName?: string;
  updatedAt: number;
  verification?: { state: 'NOT_VERIFIED' | 'PASSED'; verifiedAt?: string };
}

export interface WorkflowResponse {
  production?: { location: string; recordedAt: number };
  actorWallet: string;
  batchId?: string;
  requestId?: string;
  holderSigning?: {
    walletContext?: WalletProofContext;
    audience: string;
    context?: { requestId: string; purpose: string; batchId: string; expiresAt: number };
    claims: string[];
    credential: string;
    holderDid: string;
    nonce: string;
    purpose: string;
    requiredClaims: string[];
  };
  state: 'COMPLETE' | 'HOLDER_SIGNATURE_REQUIRED' | 'TRANSACTION_REQUIRED';
  status?: number;
  transaction?: PreparedTransaction;
  transferId?: string;
}
export const prepareCompanyWalletBinding = () =>
  request<WorkflowResponse>('/company-wallet-binding/prepare', { method: 'POST' });

export const listProductionIngredients = (location?: string, purpose?: 'production') =>
  request<{ batches: ProductionIngredient[] }>(
    `/ingredients${location || purpose ? '?' + new URLSearchParams({ ...(location ? { location } : {}), ...(purpose ? { purpose } : {}) }) : ''}`,
  );
let evidenceRequestsInFlight:
  | Promise<{
      requests: ProductionEvidenceRequest[];
      pagination?: { page: number; pageSize: number; total: number };
    }>
  | undefined;
/** Concurrent callers (tab badge, list) share one in-flight request; nothing is cached after it settles. */
export const listEvidenceRequests = (options?: { page?: number; pageSize?: number }) => {
  const params = new URLSearchParams();
  if (options?.page !== undefined) params.set('page', String(options.page));
  if (options?.pageSize !== undefined) params.set('pageSize', String(options.pageSize));
  const query = params.toString();
  if (query) {
    return request<{
      requests: ProductionEvidenceRequest[];
      pagination?: { page: number; pageSize: number; total: number };
    }>(`/evidence-requests?${query}`);
  }
  return (evidenceRequestsInFlight ??= request<{
    requests: ProductionEvidenceRequest[];
    pagination?: { page: number; pageSize: number; total: number };
  }>('/evidence-requests').finally(() => {
    evidenceRequestsInFlight = undefined;
  }));
};
export interface RetailerEvidenceOption {
  ingredientBatchReference?: string;
  ingredientBatchId: string;
  ingredientName?: string;
  productBatchReference?: string;
  productBatchId: string;
  productName?: string;
  quantity: string;
  supplier: string;
  supplierName?: string;
}
export const listRetailerEvidenceOptions = () =>
  request<{ options: RetailerEvidenceOption[] }>('/retailer/evidence-options');
export interface EvidenceDetails {
  issuer?: CredentialIssuer;
  policy?: IngredientRequestPolicy;
  credentialFormat?: 'JWT_VC' | 'SD_JWT_VC';
  legacyClaims?: Record<string, unknown>;
  batchId: string;
  claims: string[];
  requiredClaims: string[];
  dueAt: number;
  presentation?: unknown;
  presentationExpiresAt: number;
  reason: string;
  requestId: string;
  requester: string;
  status: number;
  supplier: string;
}
export const getEvidenceDetails = (requestId: string) =>
  request<EvidenceDetails>(`/evidence-requests/${requestId}`);
export interface EvidenceVerification {
  state: 'NOT_VERIFIED' | 'PASSED' | 'FAILED' | 'UNAVAILABLE';
  verifiedAt?: string;
  message?: string;
  checks?: string[];
}

/** Who signed the credential. No name means the DID is not the configured authority. */
export interface CredentialIssuer {
  did: string;
  name?: string;
}

export interface EvidenceReview {
  issuer?: CredentialIssuer;
  batchId: string;
  credentialExpiry: string;
  credentialId: string;
  disclosure: 'FULL_INGREDIENT_CREDENTIAL' | 'SELECTIVE_SD_JWT';
  presentationExpiry: string;
  requestId: string;
  sharedClaims: Record<string, unknown>;
  /** Required items the Supplier chose not to share; the evidence is valid but incomplete. */
  unmetRequirements?: string[];
  /** Request deadline (seconds) and what was requested, for the requester's own review. */
  dueAt?: number;
  requestedClaims?: string[];
  requiredClaims?: string[];
  purpose?: string;
  supplier: string;
  supplierName?: string;
  status: number;
  verification: EvidenceVerification;
}
export const reviewEvidence = (requestId: string) =>
  request<EvidenceReview>(`/evidence-requests/${requestId}/review`);
export interface StakeholderRecipient {
  active: boolean;
  companyName: string;
  role: CompanyRole;
  walletAddress: string;
}

export const listDistributors = () =>
  request<{ distributors: StakeholderRecipient[] }>('/distributors');

export const prepareEvidenceRequest = (input: {
  policy?: IngredientRequestPolicy;
  batchId: string;
  claims: string[];
  requiredClaims: string[];
  dueAt: string;
  operationId: string;
  productBatchId?: string;
  reason: string;
}) =>
  request<WorkflowResponse>('/evidence-requests/prepare', {
    body: JSON.stringify(input),
    method: 'POST',
  });
export const prepareEvidenceResponse = (requestId: string, presentation?: string) =>
  request<WorkflowResponse>(`/evidence-requests/${requestId}/respond/prepare`, {
    body: presentation ? JSON.stringify({ presentation }) : undefined,
    method: 'POST',
  });
export const prepareEvidenceAcceptance = (requestId: string) =>
  request<WorkflowResponse>(`/evidence-requests/${requestId}/accept/prepare`, { method: 'POST' });
export const prepareEvidenceClose = (
  requestId: string,
  input: { reason: string; status: 'DECLINED' | 'REJECTED' | 'CANCELLED' },
) =>
  request<WorkflowResponse>(`/evidence-requests/${requestId}/close/prepare`, {
    body: JSON.stringify(input),
    method: 'POST',
  });
export interface EvidenceVerificationResult {
  checks: Array<{ code: string; passed: boolean }>;
  credentialId: string;
  requestId: string;
  verifiedAt: string;
}
export const verifyEvidence = (requestId: string) =>
  request<EvidenceVerificationResult>(`/evidence-requests/${requestId}/verify`, {
    method: 'POST',
  });
export interface CompanyIdentityProofStatus {
  issuer?: CredentialIssuer;
  actorWallet?: string;
  transaction?: PreparedTransaction;
  requiredClaims?: string[];
  optionalClaims?: string[];
  expiresAt?: number;
  presenterRole?: string;
  presenterWallet?: string;
  purpose?: string;
  requestId: string;
  status:
    'NOT_REQUESTED' | 'REQUESTED' | 'PRESENTED' | 'VERIFIED' | 'DECLINED' | 'REJECTED' | 'EXPIRED';
  verifiedAt?: string;
  checks?: string[];
  /** Required fields absent from the shared presentation; technical validity is reported separately. */
  missingClaims?: string[];
  verification?: EvidenceVerification;
  undisclosedClaims?: string[];
  credential?: Record<string, unknown>;
}
export interface CompanyIdentityProofMaterial {
  issuer?: CredentialIssuer;
  walletContext?: WalletProofContext;
  bindingTransaction?: PreparedTransaction;
  binding?: Record<string, string>;
  format?: 'COMPANY_IDENTITY_SD_JWT';
  sdJwt?: string;
  claims?: Record<string, unknown>;
  requiredClaims?: string[];
  optionalClaims?: string[];
  /** Claims the holder cannot withhold from this attestation format. */
  lockedClaims?: string[];
  /** Present on v4 attestations only; always visible to the recipient. */
  ecosystemId?: string;
  policyVersion?: number;
  audience: string;
  challenge: string;
  credential: Record<string, unknown>;
  credentialHash: string;
  expiresAt: number;
  holderDid: string;
  presenterRole: string;
  presenterWallet: string;
  purpose: string;
  requestId: string;
}
export const requestCompanyIdentityProof = (
  requestId: string,
  input?: {
    purpose?: string;
    expiresAt?: number;
    requiredClaims?: string[];
    optionalClaims?: string[];
  },
) =>
  request<CompanyIdentityProofStatus>(`/evidence-requests/${requestId}/company-identity/request`, {
    method: 'POST',
    body: input ? JSON.stringify(input) : undefined,
  });
export const getCompanyIdentityProofStatus = (requestId: string) =>
  request<CompanyIdentityProofStatus>(`/evidence-requests/${requestId}/company-identity`);
export const getCompanyIdentityProofMaterial = (requestId: string) =>
  request<CompanyIdentityProofMaterial>(
    `/evidence-requests/${requestId}/company-identity/material`,
  );
export const presentCompanyIdentityProof = (requestId: string, presentation: string) =>
  request<CompanyIdentityProofStatus>(`/evidence-requests/${requestId}/company-identity/present`, {
    body: JSON.stringify({ presentation }),
    method: 'POST',
  });
export const declineCompanyIdentityProof = (requestId: string) =>
  request<CompanyIdentityProofStatus>(`/evidence-requests/${requestId}/company-identity/decline`, {
    method: 'POST',
  });
/** The requesting company rejects shared company evidence; only a reason hash is recorded. */
export const rejectCompanyIdentityProof = (requestId: string, reason: string) =>
  request<CompanyIdentityProofStatus>(`/evidence-requests/${requestId}/company-identity/reject`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
export const verifyCompanyIdentityProof = (requestId: string) =>
  request<CompanyIdentityProofStatus>(`/evidence-requests/${requestId}/company-identity/verify`, {
    method: 'POST',
  });
export const prepareProduct = (input: {
  price?: string;
  currency?: string;
  productionLocation?: string;
  productionLocationName?: string;
  batchReference: string;
  category: string;
  origin?: string;
  description: string;
  expiresAt: string;
  ingredientLinks: Array<{ batchId: string; quantity: string }>;
  privateMetadata: Record<string, string>;
  producedAt: string;
  productName: string;
  quality?: {
    status: string;
    tests: Array<{
      id: string;
      laboratoryName: string;
      reportNumber: string;
      testDate: string;
      sampleReference: string;
      testedBatchReference: string;
      results: string;
    }>;
  };
  quantity: string;
  unit: string;
}) =>
  request<WorkflowResponse>('/products/prepare', { body: JSON.stringify(input), method: 'POST' });

export function getSharedCertificationDocument(requestId: string, documentId: string) {
  return request<{ fileName: string; mimeType: string; data: string }>(
    `/evidence-requests/${encodeURIComponent(requestId)}/documents/${encodeURIComponent(documentId)}`,
  );
}
