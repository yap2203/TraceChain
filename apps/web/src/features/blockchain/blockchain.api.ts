import { beginNavigationData, observeNavigationData } from '../workspaces/action-counts';
import { authRequestScope } from '../auth/auth-request-scope';
import { deduplicatedRead, invalidateReadCache } from '../workspaces/shared/read-cache';
import { invalidateNavigationActions } from '../workspaces/action-counts';
import { apiErrorMessage } from '../../components/ui/feedback';
import { recordConfirmedBlock } from './min-block';
import { timedFetch } from './transaction-timing';
const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:3000').replace(
  /\/$/,
  '',
);

export interface PreparedTransaction {
  notBeforeTimestamp?: number;
  simulationErrors?: string[];
  nextTransactions?: PreparedTransaction[];
  chainId: number;
  data: string;
  to: string;
  value: string;
}

interface ApiErrorBody {
  error?: { code?: string; message?: string };
}

async function blockchainRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const countScope = authRequestScope();
  const isGet = !init?.method || init.method === 'GET';
  if (!isGet) {
    const response = await timedFetch(`${API_BASE_URL}/api/blockchain${path}`, {
      ...init,
      credentials: 'include',
      headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as ApiErrorBody;
      throw new Error(apiErrorMessage(body.error?.message, 'The blockchain request failed.'));
    }
    invalidateReadCache('blockchain');
    return (await response.json()) as T;
  }
  const options = init?.cache === 'no-store' ? { ttlMs: 0 } : undefined;
  const read = async () => {
    beginNavigationData(path, countScope);
    const response = await timedFetch(`${API_BASE_URL}/api/blockchain${path}`, {
      ...init,
      credentials: 'include',
      headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
    }).catch((cause) => {
      observeNavigationData(path, undefined, countScope, true);
      throw cause;
    });
    if (!response.ok) {
      observeNavigationData(path, undefined, countScope, true);
      const body = (await response.json().catch(() => ({}))) as ApiErrorBody;
      throw new Error(apiErrorMessage(body.error?.message, 'The blockchain request failed.'));
    }
    const result = await response.json().catch((cause) => {
      observeNavigationData(path, undefined, countScope, true);
      throw cause;
    });
    observeNavigationData(path, result, countScope);
    return result as T;
  };
  return deduplicatedRead('blockchain', `${countScope}:${path}`, read, options) as Promise<T>;
}

export function getApplications<T>() {
  return blockchainRequest<{ applications: T[] }>('/applications');
}

/** One application row read from the chain now, never from a saved answer. */
export function getApplication<T>(applicationId: string) {
  return blockchainRequest<{ application: T }>(
    `/applications/${encodeURIComponent(applicationId)}`,
    { cache: 'no-store' },
  );
}

export interface ChainCredential {
  applicationId: string;
  companyName: string;
  companyRegistrationNumber: string;
  registrationCountry?: string;
  credentialHash: string;
  credentialId: string;
  encryptedCredentialCid: string;
  expiresAt: number;
  issuedAt: number;
  issuer: string;
  role: string;
  status: 'active' | 'expired' | 'revoked' | 'suspended' | 'unknown';
  stakeholderStatus: 'active' | 'revoked' | 'suspended' | 'unknown';
  subject: string;
  stakeholderUpdatedAt: number;
  updatedAt: number;
}

export function getCompanyCredentials() {
  return blockchainRequest<{ credentials: ChainCredential[] }>('/credentials');
}

/** One list row read from the chain now, never from a saved answer. */
export function getCompanyCredential(credentialId: string) {
  return blockchainRequest<{ credential: ChainCredential }>(
    `/credentials/${encodeURIComponent(credentialId)}`,
    { cache: 'no-store' },
  );
}

export interface MyChainCredential {
  companyName?: string;
  companyRegistrationNumber?: string;
  registrationCountry?: string;
  credentialHash: string;
  credentialId: string;
  encryptedCredentialCid: string;
  expiresAt: number;
  issuedAt: number;
  issuer: string;
  role: string;
  status: 'active' | 'expired' | 'revoked' | 'suspended' | 'unknown';
  stakeholderStatus: 'active' | 'revoked' | 'suspended' | 'unknown';
  subject: string;
  updatedAt: number;
}

export function getMyCompanyCredential() {
  return blockchainRequest<{ credential: MyChainCredential }>('/credentials/me');
}

export interface OperationalIngredientBatch {
  batchId: string;
  supplier: string;
  supplierName?: string;
  metadataHash: string;
  encryptedCid: string;
  credentialId: string;
  totalQuantity: string;
  availableQuantity: string;
  unit: string;
  producedAt: number;
  expiresAt: number;
  status: number;
}
export interface OperationalProductBatch {
  batchId: string;
  manufacturer: string;
  manufacturerName?: string;
  metadataHash: string;
  publicCid: string;
  totalQuantity: string;
  unit: string;
  producedAt: number;
  expiresAt: number;
  status: number;
  ingredients: Array<{ batchId: string; quantity: string }>;
}
export interface OperationalTransfer {
  distributorName?: string;
  transferId: string;
  productBatchId: string;
  manufacturerName?: string;
  sender: string;
  senderName?: string;
  recipient: string;
  recipientName?: string;
  retailerName?: string;
  quantity: string;
  shipmentHash: string;
  shipmentCid: string;
  dispatchedAt: number;
  expectedAt: number;
  status: number;
  usable: string;
  damaged: string;
  rejected: string;
  direction: 'incoming' | 'outgoing';
  inventory: { available: string; reserved: string; damaged: string; rejected: string };
}
export interface OperationalEvidenceRequest {
  requestId: string;
  requester: string;
  manufacturerName?: string;
  supplier: string;
  supplierName?: string;
  ingredientBatchId: string;
  claimsHash: string;
  challengeHash: string;
  requestCid: string;
  presentationCid: string;
  presentationHash: string;
  status: number;
  dueAt: number;
  presentationExpiresAt: number;
  updatedAt: number;
}
export interface OperationalData {
  actorWallet?: string;
  ingredientBatches: OperationalIngredientBatch[];
  productBatches: OperationalProductBatch[];
  transfers: OperationalTransfer[];
  evidenceRequests: OperationalEvidenceRequest[];
}
export function getOperationalData(refresh = false) {
  return blockchainRequest<OperationalData>(refresh ? '/operations?refresh=1' : '/operations', {
    signal: AbortSignal.timeout(60_000),
  });
}

export function prepareCredentialLifecycle(input: {
  action: 'reactivate' | 'revoke' | 'suspend';
  credentialId: string;
  reasonHash?: string;
}) {
  return blockchainRequest<PreparedTransaction>('/transactions/credential-lifecycle', {
    body: JSON.stringify(input),
    method: 'POST',
  });
}

export function prepareStakeholderLifecycle(input: {
  account: string;
  action: 'reactivate' | 'revoke' | 'suspend';
  reasonHash?: string;
}) {
  return blockchainRequest<PreparedTransaction>('/transactions/stakeholder-lifecycle', {
    body: JSON.stringify(input),
    method: 'POST',
  });
}

export interface RolePermissionRecord {
  id: string;
  name: string;
  roles: Record<string, boolean>;
}
export interface PersonalPermissionRecord {
  id: string;
  name: string;
  roleAllowed: boolean;
  setting: number;
  effective: boolean;
}
export function getPersonalPermissions(account: string, signal?: AbortSignal) {
  return blockchainRequest<{
    account: string;
    role: number;
    permissions: PersonalPermissionRecord[];
  }>(`/personal-permissions/${encodeURIComponent(account)}`, { signal });
}
export function preparePersonalPermission(input: {
  account: string;
  permission: string;
  setting: number;
}) {
  return blockchainRequest<PreparedTransaction>('/transactions/personal-permission', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}
export function getRolePermissions(signal?: AbortSignal) {
  return blockchainRequest<{ permissions: RolePermissionRecord[] }>('/role-permissions', {
    signal,
  });
}
export function prepareRolePermission(input: {
  allowed: boolean;
  permission: string;
  role: number;
}) {
  return blockchainRequest<PreparedTransaction>('/transactions/role-permission', {
    body: JSON.stringify(input),
    method: 'POST',
  });
}

export function prepareCompanyApplication(input: {
  applicationId: string;
  applicantWallet: string;
  applicantSignature?: string;
  companyName: string;
  companyRegistrationNumber: string;
  registrationCountry?: string;
  initialLocationName?: string;
  initialLocationAddress?: string;
  documents?: { kind: string; fileName: string; mimeType: string; data: string }[];
  encryptedProfileCid: string;
  previousApplicationId: string;
  profileHash: string;
  requestedRole: number;
  logo?: {
    data: string;
    fileName: string;
    mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  };
}) {
  return blockchainRequest<PreparedTransaction>('/transactions/company-application', {
    body: JSON.stringify(input),
    method: 'POST',
  });
}

export interface ApplicationManifestConfiguration {
  chainId: number;
  declarationVersion: 'tracechain-company-registration-v1';
  registryAddress: string;
}

export interface PreparedApplicationManifest {
  applicationId: string;
  applicantWallet: string;
  bindingMessage: string;
  companyName: string;
  companyRegistrationNumber: string;
  registrationCountry?: string;
  encryptedProfileCid: string;
  previousApplicationId: string;
  profileHash: string;
  requestedRole: number;
}

export function getApplicationManifestConfiguration() {
  return blockchainRequest<ApplicationManifestConfiguration>(
    '/applications/manifest-configuration',
  );
}

export function prepareApplicationManifest(input: Record<string, unknown>) {
  return blockchainRequest<PreparedApplicationManifest>('/applications/manifest', {
    body: JSON.stringify(input),
    method: 'POST',
  });
}

export function prepareApplicationRejection(input: { applicationId: string; reasonHash: string }) {
  return blockchainRequest<PreparedTransaction>('/transactions/application-rejection', {
    body: JSON.stringify(input),
    method: 'POST',
  });
}
import { JsonRpcProvider, type JsonRpcSigner, type TransactionResponse } from 'ethers';

import { chainConfig } from '../../config/network';
import { beginTransaction } from './transaction-progress';
import { readableError } from '../../components/ui/feedback';

const pendingWalletActions = new Map<string, Promise<TransactionResponse>>();

export async function sendPreparedTransaction(
  signer: JsonRpcSigner,
  prepared: PreparedTransaction,
) {
  // Keep the prepared call unchanged while waiting for the wallet.
  prepared = structuredClone(prepared);
  const wallet = await signer.getAddress();
  const key = JSON.stringify([
    wallet.toLowerCase(),
    prepared.chainId,
    prepared.to.toLowerCase(),
    prepared.value,
    prepared.data,
  ]);
  const existing = pendingWalletActions.get(key);
  if (existing) return existing;
  const progress = beginTransaction();
  const pending = sendWalletAction(signer, prepared).then(
    (transaction) => {
      progress.confirming();
      const wait = transaction.wait.bind(transaction);
      transaction.wait = async (...args) => {
        try {
          const receipt = await wait(...args);
          if (receipt?.status === 1) {
            progress.succeed(receipt.hash);
            recordConfirmedBlock(receipt.blockNumber);
            invalidateNavigationActions(undefined, receipt.blockNumber);
          } else if (receipt?.status === 0)
            progress.fail('The mined transaction failed. Refresh the record before retrying.');
          return receipt;
        } catch (error) {
          const { code, cancelled } = error as { code?: string; cancelled?: boolean };
          // A timeout or lost connection says nothing about the outcome; the page explains it.
          if (code === 'CALL_EXCEPTION' || (code === 'TRANSACTION_REPLACED' && cancelled))
            progress.fail(readableError(error, 'The transaction did not complete.'));
          throw error;
        } finally {
          progress.finish();
        }
      };
      return transaction;
    },
    (error) => {
      progress.fail(readableError(error, 'The transaction was not sent.'));
      throw error;
    },
  );
  pendingWalletActions.set(key, pending);
  try {
    return await pending;
  } finally {
    if (pendingWalletActions.get(key) === pending) pendingWalletActions.delete(key);
  }
}

async function sendWalletAction(signer: JsonRpcSigner, prepared: PreparedTransaction) {
  if ((await signer.provider.getNetwork()).chainId !== BigInt(prepared.chainId)) {
    throw new Error(
      'The wallet network does not match this transaction. Select the correct network and try again.',
    );
  }
  const transaction = { data: prepared.data, to: prepared.to, value: prepared.value };
  try {
    return await signer.sendTransaction(transaction);
  } catch (error) {
    if (prepared.chainId !== 31_337 || !isNonceTooHigh(error)) throw error;

    const address = await signer.getAddress();
    const nodeProvider = new JsonRpcProvider(chainConfig.rpcUrl, prepared.chainId, {
      staticNetwork: true,
    });
    const nonce = await nodeProvider.getTransactionCount(address, 'pending');
    try {
      return await signer.sendTransaction({ ...transaction, nonce });
    } catch (retryError) {
      if (!isNonceTooHigh(retryError)) throw retryError;
      throw new Error(
        `MetaMask is using a stale nonce for the reset local chain. Clear this account's activity/nonces in MetaMask, then retry; the node currently expects nonce ${nonce}.`,
      );
    }
  }
}

export interface WalletRegistrationEligibility {
  eligible: boolean;
  code?: string;
  reason?: string;
  previousApplicationId?: string;
}

export async function checkCompanyRegistrationEligibility(
  wallet: string,
): Promise<WalletRegistrationEligibility> {
  const response = await fetch(
    `${API_BASE_URL}/api/blockchain/applications/eligibility/${encodeURIComponent(wallet)}`,
    { cache: 'no-store', credentials: 'include' },
  );
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as ApiErrorBody;
    throw new Error(apiErrorMessage(body.error?.message, 'The wallet eligibility check failed.'));
  }
  return response.json() as Promise<WalletRegistrationEligibility>;
}

function isNonceTooHigh(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as {
    error?: { message?: string };
    info?: { error?: { message?: string } };
    message?: string;
  };
  return [candidate.message, candidate.error?.message, candidate.info?.error?.message]
    .filter((message): message is string => Boolean(message))
    .some((message) => /nonce too high/i.test(message));
}
