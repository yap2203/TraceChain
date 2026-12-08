import { apiErrorMessage } from '../../components/ui/feedback';
import { deduplicatedRead } from '../workspaces/shared/read-cache';
import {
  authRequestScope,
  resetAuthRequestScope,
  synchronizeAuthRequestScope,
} from './auth-request-scope';
const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:3000').replace(
  /\/$/,
  '',
);

export interface AuthenticatedSession {
  address: string;
  authenticated: true;
  authorizationReady: boolean;
  authorizationStatus:
    | 'AUTHORIZED'
    | 'UNREGISTERED'
    | 'APPLICATION_PENDING'
    | 'ADDITIONAL_EVIDENCE_REQUIRED'
    | 'APPLICATION_REJECTED'
    | 'ACTIVATION_PENDING'
    | 'SUSPENDED'
    | 'REVOKED'
    | 'EXPIRED'
    | 'UNAUTHORIZED'
    | 'UNAVAILABLE';
  applicationId?: string;
  applicationSubmittedAt?: number;
  applicationUpdatedAt?: number;
  credentialId?: string;
  companyName?: string;
  credentialVerified: boolean;
  expiresAt: string;
  locallyVerified: boolean;
  message: string;
  onChainStatusChecked: boolean;
  role?: CompanyRole;
  verifiedAt?: string;
}

export interface UnauthenticatedSession {
  authenticated: false;
}

export type SessionResponse = AuthenticatedSession | UnauthenticatedSession;

interface NonceResponse {
  expiresAt: string;
  nonce: string;
}

interface ApiErrorBody {
  error?: {
    code?: string;
    message?: string;
  };
}

export class AuthApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    credentials: 'include',
    headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as ApiErrorBody;
    throw new AuthApiError(
      apiErrorMessage(body.error?.message, 'Authentication could not be completed.'),
      body.error?.code ?? 'AUTHENTICATION_ERROR',
      response.status,
    );
  }

  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export function requestNonce(address: string) {
  resetAuthRequestScope();
  return apiRequest<NonceResponse>('/api/auth/nonce', {
    body: JSON.stringify({ address }),
    method: 'POST',
  });
}

export async function verifySiweMessage(message: string, signature: string) {
  resetAuthRequestScope();
  const scope = authRequestScope();
  const result = await apiRequest<AuthenticatedSession>('/api/auth/verify', {
    body: JSON.stringify({ message, signature }),
    method: 'POST',
  });
  if (scope === authRequestScope())
    synchronizeAuthRequestScope(
      `${result.address}:${result.role}:${result.credentialId}:${result.authorizationStatus}`,
    );
  return result;
}

let sessionRead: { scope: string; promise: Promise<SessionResponse> } | undefined;

/** Callers that start together (layout, guard, header) share one request; it is never kept after it settles. */
export function getAuthSession() {
  const scope = authRequestScope();
  if (sessionRead?.scope === scope) return sessionRead.promise;
  const promise = (async () => {
    const result = await apiRequest<SessionResponse>('/api/auth/session');
    if (scope === authRequestScope())
      synchronizeAuthRequestScope(
        result.authenticated
          ? `${result.address}:${result.role}:${result.credentialId}:${result.authorizationStatus}`
          : 'guest',
      );
    return result;
  })();
  const entry = { scope, promise };
  sessionRead = entry;
  const clear = () => {
    if (sessionRead === entry) sessionRead = undefined;
  };
  promise.then(clear, clear);
  return promise;
}

export function deleteAuthSession() {
  resetAuthRequestScope();
  return apiRequest<void>('/api/auth/logout', { method: 'POST' });
}
import type { CompanyRole } from '@tracechain/shared';
import type { PreparedTransaction } from '../blockchain/blockchain.api';

export type CredentialFailureReason =
  | 'MALFORMED_CREDENTIAL'
  | 'INVALID_SIGNATURE'
  | 'UNTRUSTED_ISSUER'
  | 'WRONG_WALLET'
  | 'UNSUPPORTED_ROLE'
  | 'NOT_YET_VALID'
  | 'EXPIRED'
  | 'INACTIVE_STATUS';

export interface CompanyRoleVerificationResponse {
  authorizationReady: boolean;
  credentialId?: string;
  expirationStatus: 'EXPIRED' | 'NOT_YET_VALID' | 'UNKNOWN' | 'VALID';
  locallyVerified: boolean;
  onChainStatusChecked: boolean;
  reasons: CredentialFailureReason[];
  role?: CompanyRole;
  session?: AuthenticatedSession;
  verified: boolean;
}

export function verifyCompanyRoleCredential(credential: Record<string, unknown>) {
  return apiRequest<CompanyRoleVerificationResponse>('/api/ssi/company-role/verify', {
    body: JSON.stringify({ credential }),
    method: 'POST',
  });
}

export interface CompanyIdentityCheck {
  detail: string;
  label: string;
  status: 'FAILED' | 'PASSED' | 'UNAVAILABLE';
}

export interface CompanyIdentityResponse {
  identity: {
    applicationReference: string;
    associatedWallet: string;
    chainId: number;
    companyName: string;
    companyRegistrationNumber: string;
    registrationCountry?: string;
    businessAddress?: string;
    ecosystemId?: string;
    credentialHash: string;
    credentialId: string;
    encryptedCredentialCid: string;
    expiresAt: string;
    issuerDid: string;
    issuerName: string;
    issuedAt: string;
    lifecycleStatus: 'ACTIVE' | 'EXPIRED' | 'REPLACED' | 'REVOKED' | 'SUSPENDED' | 'UNKNOWN';
    registryCredentialId: string;
    registryReferences: {
      credentialRegistry: string;
      stakeholderRegistry: string;
    };
    role: CompanyRole;
    subjectDid: string;
    updatedAt: string;
  };
  verification?: {
    checks: CompanyIdentityCheck[];
    outcome: 'CHECKS_FAILED' | 'CHECKS_PASSED' | 'SERVICE_UNAVAILABLE';
    verifiedAt: string;
  };
}

export function getMyCompanyIdentity() {
  // Two panels on one page ask at once; share the in-flight request only (ttl 0, so nothing goes stale).
  return deduplicatedRead(
    authRequestScope(),
    'company-role/me',
    () => apiRequest<CompanyIdentityResponse>('/api/ssi/company-role/me'),
    { ttlMs: 0 },
  );
}

export function verifyMyCompanyIdentity() {
  return apiRequest<CompanyIdentityResponse>('/api/ssi/company-role/me/verify', { method: 'POST' });
}

export interface CompanyRoleIssuanceResponse {
  approvalTransaction?: PreparedTransaction;
  applicationStatus: number;
  credential: Record<string, unknown>;
  credentialId: string;
  credentialRegistrationTransaction?: PreparedTransaction;
  encryptedCredentialCid: string;
  issuanceState: 'APPLICATION_PENDING' | 'CREDENTIAL_ACTIVE' | 'CREDENTIAL_REGISTRATION_PENDING';
}

export interface ApplicationCredentialStatus {
  state: 'NOT_APPROVED' | 'REGISTRATION_PENDING' | 'ACTIVE' | 'INACTIVE';
  expirationDate?: string;
}
export function getApplicationCredentialStatus(applicationId: string) {
  return apiRequest<ApplicationCredentialStatus>(
    `/api/ssi/company-role/applications/${applicationId}/status`,
  );
}

export function issueCompanyRoleCredential(input: {
  applicationId: string;
  approvedRole: number;
  companyName: string;
  companyRegistrationNumber: string;
  registrationCountry?: string;
  expirationDate: string;
}) {
  return apiRequest<CompanyRoleIssuanceResponse>('/api/ssi/company-role/issue', {
    body: JSON.stringify(input),
    method: 'POST',
  });
}

export interface AdministratorCredentialOnChainResponse {
  credentialId: string;
  credentialReferenceTransaction?: PreparedTransaction;
  credentialRegistrationTransaction?: PreparedTransaction;
  state: 'ACTIVE' | 'TRANSACTIONS_REQUIRED';
}

export function prepareAdministratorCredentialOnChain() {
  return apiRequest<AdministratorCredentialOnChainResponse>(
    '/api/ssi/company-role/admin/on-chain',
    { method: 'POST' },
  );
}
