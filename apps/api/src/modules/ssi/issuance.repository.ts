import { readJsonCache, withJsonFileWrite, writeJsonAtomically } from '../storage/json-cache.js';

import type { CompanyRole } from '@tracechain/shared';

import type { EncryptedCredentialPayload } from './encrypted-credential.store.js';

export interface CompanyRoleIssuanceRecord {
  applicantWallet: string;
  walletAddress?: string;
  applicationId: string;
  companyName?: string;
  companyRegistrationNumber?: string;
  registrationCountry?: string;
  ecosystemId?: string;
  credentialHash: string;
  credentialId: string;
  encryptedCredentialCid: string;
  encryptedCid?: string;
  encryptedPayload?: EncryptedCredentialPayload;
  expiresAt: number;
  issuedAt?: string;
  role?: CompanyRole;
}

export interface CompanyRoleIssuanceRepository {
  find(applicationId: string): Promise<CompanyRoleIssuanceRecord | undefined>;
  list(): Promise<CompanyRoleIssuanceRecord[]>;
  save(record: CompanyRoleIssuanceRecord): Promise<void>;
}

export class IssuanceJournalError extends Error {
  readonly code = 'ISSUANCE_JOURNAL_UNAVAILABLE';

  constructor(cause?: unknown) {
    super(
      'The company credential issuance journal is unreadable. Ask the API operator to restore it before retrying.',
      { cause },
    );
  }
}

export class JsonCompanyRoleIssuanceRepository implements CompanyRoleIssuanceRepository {
  constructor(private readonly filePath: string) {}

  async find(applicationId: string) {
    return (await this.read())[applicationId.toLowerCase()];
  }

  async list() {
    return Object.values(await this.read());
  }

  async save(record: CompanyRoleIssuanceRecord) {
    await withJsonFileWrite(this.filePath, async () => {
      const state = await this.readRaw();
      state[record.applicationId.toLowerCase()] = {
        applicationId: record.applicationId,
        credentialId: record.credentialId,
        credentialHash: record.credentialHash,
        encryptedCid: record.encryptedCredentialCid,
        walletAddress: record.applicantWallet,
        ...(record.encryptedPayload ? { encryptedPayload: record.encryptedPayload } : {}),
      };
      await writeJsonAtomically(this.filePath, state);
    });
  }

  private async read(): Promise<Record<string, CompanyRoleIssuanceRecord>> {
    const raw = await this.readRaw();
    return Object.fromEntries(
      Object.entries(raw).map(([key, record]) => [
        key,
        {
          ...record,
          applicantWallet: record.walletAddress ?? record.applicantWallet ?? '',
          encryptedCredentialCid: record.encryptedCid ?? record.encryptedCredentialCid ?? '',
          expiresAt: record.expiresAt ?? 0,
        },
      ]),
    );
  }

  private async readRaw(): Promise<Record<string, PersistedIssuanceRecord>> {
    try {
      return await readJsonCache(this.filePath, () => ({}), isIssuanceState);
    } catch (cause) {
      throw cause instanceof IssuanceJournalError ? cause : new IssuanceJournalError(cause);
    }
  }
}

interface PersistedIssuanceRecord {
  applicationId: string;
  credentialId: string;
  credentialHash: string;
  encryptedCid?: string;
  encryptedCredentialCid?: string;
  walletAddress?: string;
  applicantWallet?: string;
  encryptedPayload?: EncryptedCredentialPayload;
  expiresAt?: number;
}

function isIssuanceState(value: unknown): value is Record<string, PersistedIssuanceRecord> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([key, record]) =>
        record !== null &&
        typeof record === 'object' &&
        'applicationId' in record &&
        typeof record.applicationId === 'string' &&
        record.applicationId.toLowerCase() === key &&
        'credentialId' in record &&
        typeof record.credentialId === 'string' &&
        record.credentialId.length > 0 &&
        'credentialHash' in record &&
        typeof record.credentialHash === 'string' &&
        (('encryptedCid' in record && typeof record.encryptedCid === 'string') ||
          ('encryptedCredentialCid' in record &&
            typeof record.encryptedCredentialCid === 'string')) &&
        (('walletAddress' in record && typeof record.walletAddress === 'string') ||
          ('applicantWallet' in record && typeof record.applicantWallet === 'string')) &&
        (!('encryptedPayload' in record) ||
          record.encryptedPayload === undefined ||
          isEncryptedPayload(record.encryptedPayload)),
    )
  );
}

function isEncryptedPayload(value: unknown): value is EncryptedCredentialPayload {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'algorithm' in value &&
    value.algorithm === 'aes-256-gcm' &&
    'authTag' in value &&
    typeof value.authTag === 'string' &&
    'ciphertext' in value &&
    typeof value.ciphertext === 'string' &&
    'iv' in value &&
    typeof value.iv === 'string' &&
    'version' in value &&
    value.version === 1
  );
}
