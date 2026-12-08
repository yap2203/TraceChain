import type { EncryptedCredentialPayload } from '../ssi/encrypted-credential.store.js';
import { readJsonCache, withJsonFileWrite, writeJsonAtomically } from '../storage/json-cache.js';

export interface IngredientBatchWorkflowRecord {
  operationId?: string;
  certificationDocumentIds?: string[];
  price?: string;
  currency?: string;
  priceBasis?: string;
  batchId: string;
  credentialHash: string;
  credentialId: string;
  encryptedCid: string;
  encryptedPayload?: EncryptedCredentialPayload;
  expiresAt: number;
  issuerDid: string;
  metadataHash: string;
  producedAt: number;
  quantity: string;
  supplierWallet: string;
  unit: string;
  credentialFormat?: 'JWT_VC' | 'SD_JWT_VC';
  holderDid?: string;
}

export interface IngredientBatchWorkflowRepository {
  findAttachment?(id: string): Promise<CertificationFileRecord | undefined>;
  saveAttachment?(record: CertificationFileRecord): Promise<void>;
  find(batchId: string): Promise<IngredientBatchWorkflowRecord | undefined>;
  listForSupplier(supplierWallet: string): Promise<IngredientBatchWorkflowRecord[]>;
  /** `replaces` names the unconfirmed record this confirmed one may overwrite. */
  save(record: IngredientBatchWorkflowRecord, replaces?: string): Promise<void>;
}

export interface CertificationFileRecord {
  id: string;
  operationId: string;
  certificationId: string;
  supplierWallet: string;
  sha256: string;
  cid: string;
  payload?: EncryptedCredentialPayload;
}

export class JsonIngredientBatchWorkflowRepository implements IngredientBatchWorkflowRepository {
  constructor(private readonly filePath: string) {}

  async findAttachment(id: string): Promise<CertificationFileRecord | undefined> {
    return (await this.attachments())[id];
  }

  private async attachments(): Promise<Record<string, CertificationFileRecord>> {
    return readJsonCache(this.filePath + '.attachments', () => ({}), isAttachmentState);
  }

  async saveAttachment(record: CertificationFileRecord): Promise<void> {
    const path = this.filePath + '.attachments';
    await withJsonFileWrite(path, async () => {
      const state = await this.attachments();
      if (
        state[record.id] &&
        (state[record.id]!.sha256 !== record.sha256 ||
          state[record.id]!.supplierWallet !== record.supplierWallet)
      )
        throw new Error('Document ID already used.');
      state[record.id] = record;
      await writeJsonAtomically(path, state);
    });
  }

  async find(batchId: string): Promise<IngredientBatchWorkflowRecord | undefined> {
    return (await this.read())[batchId.toLowerCase()];
  }

  async listForSupplier(supplierWallet: string): Promise<IngredientBatchWorkflowRecord[]> {
    return Object.values(await this.read()).filter(
      (record) =>
        !record.supplierWallet ||
        record.supplierWallet.toLowerCase() === supplierWallet.toLowerCase(),
    );
  }

  async save(record: IngredientBatchWorkflowRecord, replaces?: string): Promise<void> {
    await withJsonFileWrite(this.filePath, async () => {
      const state = await readJsonCache<Record<string, Partial<IngredientBatchWorkflowRecord>>>(
        this.filePath,
        () => ({}),
        isWorkflowState,
      );
      const key = record.batchId.toLowerCase();
      const current = state[key];
      if (current && ![record.credentialId, replaces].includes(current.credentialId)) {
        throw new Error('A different workflow already exists for this ingredient batch.');
      }
      state[key] = {
        batchId: record.batchId,
        credentialId: record.credentialId,
        credentialHash: record.credentialHash,
        encryptedCid: record.encryptedCid,
        metadataHash: record.metadataHash,
        ...(record.encryptedPayload ? { encryptedPayload: record.encryptedPayload } : {}),
      };
      await writeJsonAtomically(this.filePath, state);
    });
  }

  private async read(): Promise<Record<string, IngredientBatchWorkflowRecord>> {
    const raw = await readJsonCache<Record<string, Partial<IngredientBatchWorkflowRecord>>>(
      this.filePath,
      () => ({}),
      isWorkflowState,
    );
    return Object.fromEntries(
      Object.entries(raw).map(([key, record]) => [
        key,
        {
          batchId: record.batchId!,
          credentialHash: record.credentialHash!,
          credentialId: record.credentialId!,
          encryptedCid: record.encryptedCid!,
          metadataHash: record.metadataHash!,
          ...(record.encryptedPayload ? { encryptedPayload: record.encryptedPayload } : {}),
          expiresAt: record.expiresAt ?? 0,
          issuerDid: record.issuerDid ?? '',
          producedAt: record.producedAt ?? 0,
          quantity: record.quantity ?? '',
          supplierWallet: record.supplierWallet ?? '',
          unit: record.unit ?? '',
          ...(record.operationId ? { operationId: record.operationId } : {}),
          ...(record.certificationDocumentIds
            ? { certificationDocumentIds: record.certificationDocumentIds }
            : {}),
          ...(record.price !== undefined ? { price: record.price } : {}),
          ...(record.currency !== undefined ? { currency: record.currency } : {}),
          ...(record.priceBasis !== undefined ? { priceBasis: record.priceBasis } : {}),
          ...(record.credentialFormat ? { credentialFormat: record.credentialFormat } : {}),
          ...(record.holderDid ? { holderDid: record.holderDid } : {}),
        },
      ]),
    );
  }
}

function isWorkflowState(value: unknown): value is Record<string, IngredientBatchWorkflowRecord> {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([key, record]) =>
        isWorkflowRecord(record) && record.batchId.toLowerCase() === key.toLowerCase(),
    )
  );
}

function isWorkflowRecord(value: unknown): value is IngredientBatchWorkflowRecord {
  if (!isRecord(value)) return false;
  return (
    isString(value.batchId) &&
    isString(value.credentialHash) &&
    isString(value.credentialId) &&
    isString(value.encryptedCid) &&
    isString(value.metadataHash) &&
    (value.encryptedPayload === undefined || isEncryptedPayload(value.encryptedPayload)) &&
    (value.expiresAt === undefined || isFiniteNumber(value.expiresAt)) &&
    (value.issuerDid === undefined || isString(value.issuerDid)) &&
    (value.producedAt === undefined || isFiniteNumber(value.producedAt)) &&
    (value.quantity === undefined || isString(value.quantity)) &&
    (value.supplierWallet === undefined || isString(value.supplierWallet)) &&
    (value.unit === undefined || isString(value.unit)) &&
    (value.operationId === undefined || isString(value.operationId)) &&
    (value.certificationDocumentIds === undefined ||
      (Array.isArray(value.certificationDocumentIds) &&
        value.certificationDocumentIds.every(isString))) &&
    (value.price === undefined || isString(value.price)) &&
    (value.currency === undefined || isString(value.currency)) &&
    (value.priceBasis === undefined || isString(value.priceBasis)) &&
    (value.credentialFormat === undefined ||
      value.credentialFormat === 'JWT_VC' ||
      value.credentialFormat === 'SD_JWT_VC') &&
    (value.holderDid === undefined || isString(value.holderDid))
  );
}

function isAttachmentState(value: unknown): value is Record<string, CertificationFileRecord> {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([key, record]) =>
        isRecord(record) &&
        key === record.id &&
        isString(record.id) &&
        isString(record.operationId) &&
        isString(record.certificationId) &&
        isString(record.supplierWallet) &&
        isString(record.sha256) &&
        isString(record.cid) &&
        (record.payload === undefined || isEncryptedPayload(record.payload)),
    )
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

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
