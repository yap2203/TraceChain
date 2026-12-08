import { readJsonCache, withJsonFileWrite, writeJsonAtomically } from '../storage/json-cache.js';

import type { EncryptedCredentialPayload } from '../ssi/encrypted-credential.store.js';

export interface ReceiptWorkflowRecord {
  actor: string;
  cid: string;
  contentHash: string;
  createdAt: string;
  kind: 'DISCREPANCY' | 'RECEIPT' | 'REJECTION';
  payload?: EncryptedCredentialPayload;
  schemaVersion: 1 | 2;
  transferId: string;
}

export interface ReceiptWorkflowReference {
  cid?: string;
  contentHash: string;
  kind: ReceiptWorkflowRecord['kind'];
  transferId: string;
}

export interface ReceiptWorkflowRepository {
  find(reference: ReceiptWorkflowReference): Promise<ReceiptWorkflowRecord | undefined>;
  list(): Promise<ReceiptWorkflowRecord[]>;
  save(record: ReceiptWorkflowRecord): Promise<void>;
}

export class ReceiptWorkflowPersistenceError extends Error {
  readonly code = 'RECEIPT_PERSISTENCE_UNAVAILABLE';

  constructor(cause?: unknown) {
    super('The persisted receipt workflow is unavailable or corrupted.', { cause });
  }
}

export class JsonReceiptWorkflowRepository implements ReceiptWorkflowRepository {
  constructor(private readonly filePath: string) {}

  async find(reference: ReceiptWorkflowReference) {
    return Object.values(await this.read()).find((record) => matches(record, reference));
  }

  async list() {
    return Object.values(await this.read());
  }

  async save(record: ReceiptWorkflowRecord) {
    await withJsonFileWrite(this.filePath, async () => {
      const state = await this.read();
      state[recordKey(record)] = record;
      await writeJsonAtomically(this.filePath, state);
    });
  }

  private async read(): Promise<Record<string, ReceiptWorkflowRecord>> {
    try {
      const parsed = await readJsonCache<
        Record<string, Omit<ReceiptWorkflowRecord, 'schemaVersion'> & { schemaVersion?: 1 | 2 }>
      >(this.filePath, () => ({}), isReceiptState);
      return Object.fromEntries(
        Object.entries(parsed).map(([key, record]) => [
          key,
          { ...record, schemaVersion: record.schemaVersion === 2 ? 2 : 1 },
        ]),
      );
    } catch (cause) {
      throw new ReceiptWorkflowPersistenceError(cause);
    }
  }
}

type StoredReceipt = Omit<ReceiptWorkflowRecord, 'schemaVersion'> & { schemaVersion?: 1 | 2 };

function isReceiptState(value: unknown): value is Record<string, StoredReceipt> {
  return (
    isRecord(value) &&
    Object.values(value).every(
      (record) =>
        isRecord(record) &&
        isString(record.actor) &&
        isString(record.cid) &&
        isString(record.contentHash) &&
        isString(record.createdAt) &&
        (record.kind === 'DISCREPANCY' ||
          record.kind === 'RECEIPT' ||
          record.kind === 'REJECTION') &&
        (record.payload === undefined || isEncryptedPayload(record.payload)) &&
        (record.schemaVersion === undefined ||
          record.schemaVersion === 1 ||
          record.schemaVersion === 2) &&
        isString(record.transferId),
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

export class InMemoryReceiptWorkflowRepository implements ReceiptWorkflowRepository {
  private readonly records = new Map<string, ReceiptWorkflowRecord>();
  async find(reference: ReceiptWorkflowReference) {
    return [...this.records.values()].find((record) => matches(record, reference));
  }
  async list() {
    return [...this.records.values()];
  }
  async save(record: ReceiptWorkflowRecord) {
    this.records.set(recordKey(record), record);
  }
}

function recordKey(record: ReceiptWorkflowRecord) {
  return `${record.transferId.toLowerCase()}:${record.kind}:${record.contentHash.toLowerCase()}`;
}

function matches(record: ReceiptWorkflowRecord, reference: ReceiptWorkflowReference) {
  return (
    record.transferId.toLowerCase() === reference.transferId.toLowerCase() &&
    record.kind === reference.kind &&
    record.contentHash.toLowerCase() === reference.contentHash.toLowerCase() &&
    (reference.cid === undefined || record.cid === reference.cid)
  );
}
