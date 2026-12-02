import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { EncryptedCredentialPayload } from '../ssi/encrypted-credential.store.js';

export type OrderCredentialStatus = 'PENDING' | 'REGISTERED' | 'SUSPENDED' | 'REVOKED';

export interface OrderCredentialRecord {
  credentialId: string;
  credentialHash: string;
  encryptedCid: string;
  encryptedPayload: EncryptedCredentialPayload;
  issuerDid: string;
  issuerWallet: string;
  holderWallet: string;
  expiresAt: number;
  /** Last state observed on chain; display only, never an authorization input. */
  status: OrderCredentialStatus;
  /** Set once, when a taken ID or hash forced the single fresh credential. */
  replacedCredentialId?: string;
  /** Earlier credentials of this order, revoked on chain; history only. */
  revokedCredentialIds?: string[];
}

export interface OrderCredentialRepository<R extends { credentialId: string }> {
  list(): Promise<Record<string, R>>;
  /** Fails when the key already has a record. */
  create(key: string, record: R): Promise<void>;
  /** Fails unless the stored record still has this version token (by default `credentialId`). */
  update(key: string, token: string, record: R): Promise<void>;
}

export class JsonOrderCredentialRepository<
  R extends { credentialId: string },
> implements OrderCredentialRepository<R> {
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly name: string,
  ) {}

  async list(): Promise<Record<string, R>> {
    try {
      return JSON.parse(await readFile(this.filePath, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
  }

  create(key: string, record: R) {
    return this.write(key, record, (current) => !current);
  }

  update(key: string, token: string, record: R) {
    return this.write(key, record, (current) => !!current && this.token(current) === token);
  }

  /** What a stored record must still carry for `update` to replace it. */
  protected token(record: R) {
    return record.credentialId;
  }

  private write(key: string, record: R, allowed: (current: R | undefined) => boolean) {
    const operation = this.writeQueue.then(async () => {
      const state = await this.list();
      if (!allowed(state[key])) throw new Error(`The ${this.name} record changed.`);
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
