import { readJsonCache, withJsonFileWrite, writeJsonAtomically } from '../storage/json-cache.js';

import type { EncryptedCredentialPayload } from '../ssi/encrypted-credential.store.js';

export interface EvidenceWorkflowRecord {
  sharedIdentity?: boolean;
  deliveryOrderId?: string;
  orderContext?: boolean;
  batchId: string;
  challengeHash: string;
  claimsHash: string;
  dueAt: number;
  operationId: string;
  requestCid: string;
  requestId: string;
  requestPayload?: EncryptedCredentialPayload;
  requester: string;
  supplier: string;
  identityProof?: {
    selectiveDisclosure?: boolean;
    optionalClaims?: string[];
    requiredClaims?: string[];
    audience: string;
    challenge: string;
    expiresAt: number;
    presenterRole: string;
    presenterWallet: string;
    purpose: string;
    status: 'REQUESTED' | 'PRESENTED' | 'VERIFIED' | 'DECLINED' | 'REJECTED';
    presentationPayload?: EncryptedCredentialPayload;
    presentationCid?: string;
    verifiedAt?: string;
  };
  response?: {
    credentialId: string;
    presentationCid: string;
    presentationExpiresAt: number;
    presentationHash: string;
    presentationPayload?: EncryptedCredentialPayload;
    verification?: {
      state: 'PASSED';
      verifiedAt: string;
    };
  };
}

export interface PrivateWorkflowRecord {
  recordType?: 'custody-offer' | 'batch-credential-draft';
  participants?: string[];
  cid: string;
  id: string;
  owner: string;
  operationHash?: string;
  payload?: EncryptedCredentialPayload;
  contentHash: string;
}

interface WorkflowState {
  evidence: Record<string, EvidenceWorkflowRecord>;
  products: Record<string, PrivateWorkflowRecord>;
  transfers: Record<string, PrivateWorkflowRecord>;
}

export interface ProductionFlowRepository {
  listPrivate?(kind: 'products' | 'transfers'): Promise<PrivateWorkflowRecord[]>;
  listEvidence?(): Promise<EvidenceWorkflowRecord[]>;
  findEvidence(requestId: string): Promise<EvidenceWorkflowRecord | undefined>;
  findEvidenceByOperation(
    operationId: string,
    requester: string,
  ): Promise<EvidenceWorkflowRecord | undefined>;
  saveEvidence(record: EvidenceWorkflowRecord): Promise<void>;
  findPrivate(
    kind: 'products' | 'transfers',
    id: string,
  ): Promise<PrivateWorkflowRecord | undefined>;
  savePrivate(kind: 'products' | 'transfers', record: PrivateWorkflowRecord): Promise<void>;
}

export class ProductionFlowPersistenceError extends Error {
  readonly code = 'WORKFLOW_PERSISTENCE_UNAVAILABLE';

  constructor(cause?: unknown) {
    super('The persisted production workflow is unavailable or corrupted.', { cause });
  }
}

export class JsonProductionFlowRepository implements ProductionFlowRepository {
  async listPrivate(kind: 'products' | 'transfers') {
    return Object.values((await this.read())[kind]);
  }
  async listEvidence() {
    return Object.values((await this.read()).evidence);
  }
  constructor(private readonly filePath: string) {}

  async findEvidence(requestId: string) {
    return (await this.read()).evidence[requestId.toLowerCase()];
  }

  async findEvidenceByOperation(operationId: string, requester: string) {
    return Object.values((await this.read()).evidence).find(
      (record) =>
        record.operationId === operationId &&
        record.requester.toLowerCase() === requester.toLowerCase(),
    );
  }

  async saveEvidence(record: EvidenceWorkflowRecord) {
    await this.update((state) => {
      state.evidence[record.requestId.toLowerCase()] = record;
    });
  }

  async findPrivate(kind: 'products' | 'transfers', id: string) {
    return (await this.read())[kind][id.toLowerCase()];
  }

  async savePrivate(kind: 'products' | 'transfers', record: PrivateWorkflowRecord) {
    await this.update((state) => {
      state[kind][record.id.toLowerCase()] = record;
    });
  }

  private async update(change: (state: WorkflowState) => void) {
    await withJsonFileWrite(this.filePath, async () => {
      const state = await this.read();
      change(state);
      await writeJsonAtomically(this.filePath, state);
    });
  }

  private async read(): Promise<WorkflowState> {
    try {
      return await readJsonCache(this.filePath, emptyWorkflowState, isWorkflowState);
    } catch (cause) {
      throw new ProductionFlowPersistenceError(cause);
    }
  }
}

function emptyWorkflowState(): WorkflowState {
  return { evidence: {}, products: {}, transfers: {} };
}

function isWorkflowState(value: unknown): value is WorkflowState {
  return (
    isRecord(value) &&
    isRecord(value.evidence) &&
    Object.values(value.evidence).every(isEvidenceRecord) &&
    isRecord(value.products) &&
    Object.values(value.products).every(isPrivateRecord) &&
    isRecord(value.transfers) &&
    Object.values(value.transfers).every(isPrivateRecord)
  );
}

function isEvidenceRecord(value: unknown): value is EvidenceWorkflowRecord {
  return (
    isRecord(value) &&
    isString(value.batchId) &&
    isString(value.challengeHash) &&
    isString(value.claimsHash) &&
    Number.isFinite(value.dueAt) &&
    isString(value.operationId) &&
    isString(value.requestCid) &&
    isString(value.requestId) &&
    isString(value.requester) &&
    isString(value.supplier) &&
    (value.requestPayload === undefined || isEncryptedPayload(value.requestPayload))
  );
}

function isPrivateRecord(value: unknown): value is PrivateWorkflowRecord {
  return (
    isRecord(value) &&
    isString(value.cid) &&
    isString(value.id) &&
    isString(value.owner) &&
    (value.payload === undefined || isEncryptedPayload(value.payload)) &&
    isString(value.contentHash) &&
    (value.recordType === undefined ||
      value.recordType === 'custody-offer' ||
      value.recordType === 'batch-credential-draft') &&
    (value.participants === undefined ||
      (Array.isArray(value.participants) && value.participants.every(isString)))
  );
}

function isEncryptedPayload(value: unknown): value is EncryptedCredentialPayload {
  return (
    isRecord(value) &&
    value.algorithm === 'aes-256-gcm' &&
    isString(value.authTag) &&
    isString(value.ciphertext) &&
    isString(value.iv) &&
    value.version === 1
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}
