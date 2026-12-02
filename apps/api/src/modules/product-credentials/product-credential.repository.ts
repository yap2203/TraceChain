import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { EncryptedCredentialPayload } from '../ssi/encrypted-credential.store.js';

export type ProductCredentialStatus = 'PENDING' | 'REGISTERED' | 'SUSPENDED' | 'REVOKED';

export interface ProductCredentialRecord {
  credentialId: string;
  credentialHash: string;
  encryptedCid: string;
  encryptedPayload: EncryptedCredentialPayload;
  issuerDid: string;
  issuerWallet: string;
  holderWallet: string;
  productBatchId: string;
  expiresAt: number;
  /** Last state observed on chain; display only, never an authorization input. */
  status: ProductCredentialStatus;
  /** Set once, when a taken ID or hash forced the single fresh credential. */
  replacedCredentialId?: string;
  /** Earlier credentials of this order, revoked on chain; history only. */
  revokedCredentialIds?: string[];
}

export interface ProductCredentialRepository {
  list(): Promise<Record<string, ProductCredentialRecord>>;
  /** Fails when the key already has a record. */
  create(key: string, record: ProductCredentialRecord): Promise<void>;
  /** Fails unless the stored record still has `credentialId`. */
  update(key: string, credentialId: string, record: ProductCredentialRecord): Promise<void>;
}

export class JsonProductCredentialRepository implements ProductCredentialRepository {
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async list(): Promise<Record<string, ProductCredentialRecord>> {
    try {
      return JSON.parse(await readFile(this.filePath, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
  }

  create(key: string, record: ProductCredentialRecord) {
    return this.write(key, record, (current) => !current);
  }

  update(key: string, credentialId: string, record: ProductCredentialRecord) {
    return this.write(key, record, (current) => current?.credentialId === credentialId);
  }

  private write(
    key: string,
    record: ProductCredentialRecord,
    allowed: (current: ProductCredentialRecord | undefined) => boolean,
  ) {
    const operation = this.writeQueue.then(async () => {
      const state = await this.list();
      if (!allowed(state[key])) throw new Error('The product credential record changed.');
      state[key] = record;
      await mkdir(dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      await rename(temporary, this.filePath);
    });
    this.writeQueue = operation.catch(() => undefined);
    return operation;
  }
}
