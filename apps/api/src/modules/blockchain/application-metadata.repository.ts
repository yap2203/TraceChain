import type { StoredEncryptedCredential } from '../ssi/encrypted-credential.store.js';
import { readJsonCache, withJsonFileWrite, writeJsonAtomically } from '../storage/json-cache.js';

export interface ApplicationMetadata {
  applicationId: string;
  applicantWallet?: string;
  companyName: string;
  companyRegistrationNumber: string;
  registrationCountry?: string;
  profileHash: string;
  initialLocationName?: string;
  initialLocationDetails?: StoredEncryptedCredential;
  submissionDigest?: string;
}

export interface ApplicationMetadataRepository {
  find(applicationId: string): Promise<ApplicationMetadata | undefined>;
  save(record: ApplicationMetadata): Promise<void>;
}

export class ApplicationMetadataConflictError extends Error {
  readonly code = 'APPLICATION_METADATA_CONFLICT';

  constructor() {
    super('This application ID was already used for different registration details.');
  }
}

export class JsonApplicationMetadataRepository implements ApplicationMetadataRepository {
  constructor(private readonly path: string) {}

  async find(applicationId: string) {
    return (await this.read())[applicationId.toLowerCase()];
  }

  async save(record: ApplicationMetadata) {
    await withJsonFileWrite(this.path, async () => {
      const records = await this.read();
      const key = record.applicationId.toLowerCase();
      const existing = records[key];
      if (existing) {
        if (
          !existing.submissionDigest ||
          !record.submissionDigest ||
          existing.submissionDigest.toLowerCase() !== record.submissionDigest.toLowerCase() ||
          existing.applicantWallet?.toLowerCase() !== record.applicantWallet?.toLowerCase()
        )
          throw new ApplicationMetadataConflictError();
        return;
      }
      records[key] = record;
      await writeJsonAtomically(this.path, records);
    });
  }

  private async read(): Promise<Record<string, ApplicationMetadata>> {
    return readJsonCache(this.path, () => ({}), isApplicationMetadataState);
  }
}

function isApplicationMetadataState(value: unknown): value is Record<string, ApplicationMetadata> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every(
      (record) =>
        record !== null &&
        typeof record === 'object' &&
        'applicationId' in record &&
        typeof record.applicationId === 'string' &&
        'companyName' in record &&
        typeof record.companyName === 'string' &&
        'companyRegistrationNumber' in record &&
        typeof record.companyRegistrationNumber === 'string' &&
        'profileHash' in record &&
        typeof record.profileHash === 'string',
    )
  );
}
