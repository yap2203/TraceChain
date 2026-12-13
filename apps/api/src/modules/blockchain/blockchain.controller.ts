import type { CredentialContentStore } from '../ssi/encrypted-credential.store.js';
import type { ApplicationDocuments } from './application-documents.js';
import {
  CompanyRole,
  companyApplicationBindingMessage,
  OPERATIONAL_PERMISSIONS,
  permissionCompatible,
  CredentialStatusCode,
  CredentialTypeCode,
} from '@tracechain/shared';
import type { NextFunction, Request, Response } from 'express';
import { z, ZodError } from 'zod';
import { getAddress, id, verifyMessage } from 'ethers';

import { assertAuthorizationAvailable, AuthError, type AuthService } from '../auth/auth.service.js';
import type { BlockchainGateway, OperationalData } from './blockchain-gateway.service.js';
import { onEventIndexUpdate } from './contract-events.js';
import { DisplaySnapshots } from '../orders/display-snapshots.js';
import {
  ApplicationMetadataConflictError,
  type ApplicationMetadataRepository,
} from './application-metadata.repository.js';
import type { CompanyRoleIssuanceRepository } from '../ssi/issuance.repository.js';
import type { StakeholderDirectory } from '../stakeholder-directory/stakeholder-directory.service.js';
import { OrdersError } from '../orders/orders.service.js';
import { isRpcRateLimitError } from './rpc-provider.js';
import { JsonCacheCorruptionError, JsonCacheStorageError } from '../storage/json-cache.js';
import { timeOrderRead } from './read-timing.js';
import type { CatalogueImageInput, StoredCatalogueImage } from '../orders/catalogue-media.js';
import {
  ApplicationManifestError,
  type ApplicationManifestService,
} from './application-manifest.js';
import {
  applicationTransactionSchema,
  credentialLifecycleTransactionSchema,
  rejectionTransactionSchema,
  rolePermissionTransactionSchema,
  personalPermissionTransactionSchema,
  stakeholderLifecycleTransactionSchema,
} from './blockchain.schema.js';
import { isUnknownRecord } from './unknown-record.js';

const PERMISSION_NAMES = OPERATIONAL_PERMISSIONS.map((operation) => operation.name);

const credentialStatusLabels: Partial<Record<number, 'active' | 'suspended' | 'revoked'>> = {
  [CredentialStatusCode.ACTIVE]: 'active',
  [CredentialStatusCode.SUSPENDED]: 'suspended',
  [CredentialStatusCode.REVOKED]: 'revoked',
};

export class BlockchainController {
  private readonly operationalSnapshots = new DisplaySnapshots<OperationalData>();
  /** The per-wallet view (filtered and enriched with company names), so a repeat read skips the directory lookups. */
  private readonly operationalViews = new DisplaySnapshots<Record<string, unknown>>();
  private readonly unregisterOperationalEvents = onEventIndexUpdate?.((update) => {
    if (update.kind === 'reset' || (update.kind === 'scan' && update.logs.length > 0)) {
      this.operationalSnapshots.invalidate();
      this.operationalViews.invalidate();
    }
  });
  listPersonalPermissions = async (request: Request, response: Response, next: NextFunction) => {
    try {
      await this.requireAdministrator(request);
      const { account } = personalPermissionTransactionSchema
        .pick({ account: true })
        .parse(request.params);
      if (!this.gateway.getPersonalPermission)
        throw new BlockchainApiError(
          'PERSONAL_PERMISSIONS_UNAVAILABLE',
          'Individual permissions require the updated StakeholderRegistry deployment.',
          503,
        );
      const stakeholder = await this.gateway.getStakeholder(account);
      const permissions = await Promise.all(
        PERMISSION_NAMES.filter((name) => permissionCompatible(stakeholder.role, name)).map(
          async (name) => ({
            id: id(name),
            name,
            roleAllowed: await this.gateway.getRolePermission(stakeholder.role, id(name)),
            ...(await this.readPersonalPermission(account, id(name))),
          }),
        ),
      );
      response.json({ account, role: stakeholder.role, permissions });
    } catch (error) {
      this.handleError(error, response, next);
    }
  };

  preparePersonalPermission = async (request: Request, response: Response, next: NextFunction) => {
    try {
      await this.requireAdministrator(request);
      const input = personalPermissionTransactionSchema.parse(request.body);
      if (
        !PERMISSION_NAMES.some((name) => id(name).toLowerCase() === input.permission.toLowerCase())
      )
        throw new BlockchainApiError(
          'INVALID_PERMISSION',
          'Select a supported operational permission.',
          400,
        );
      const stakeholder = await this.gateway.getStakeholder(input.account);
      if (stakeholder.role < 2 || stakeholder.role > 5 || ![1, 2].includes(stakeholder.status))
        throw new BlockchainApiError(
          'INVALID_STAKEHOLDER_STATE',
          'Select a registered, non-revoked company wallet.',
          409,
        );
      this.requireCompatiblePermission(stakeholder.role, input.permission);
      if (!this.gateway.preparePersonalPermission || !this.gateway.getPersonalPermission)
        throw new BlockchainApiError(
          'PERSONAL_PERMISSIONS_UNAVAILABLE',
          'Individual permissions require the updated StakeholderRegistry deployment.',
          503,
        );
      // Probe support before asking the user to sign a transaction against an older deployment.
      await this.readPersonalPermission(input.account, input.permission);
      response.json(this.gateway.preparePersonalPermission(input));
    } catch (error) {
      this.handleError(error, response, next);
    }
  };
  constructor(
    private readonly gateway: BlockchainGateway,
    private readonly authService: AuthService,
    private readonly sessionCookieName: string,
    private readonly applicationMetadata: ApplicationMetadataRepository,
    private readonly issuanceRepository: CompanyRoleIssuanceRepository,
    private readonly stakeholderDirectory?: StakeholderDirectory,
    private readonly applicationBranding?: {
      validatePendingCompanyLogo(input: CatalogueImageInput): {
        image: StoredCatalogueImage;
        logoDigest: string;
      };
      savePendingCompanyLogo(input: {
        applicationId: string;
        applicantWallet: string;
        image: StoredCatalogueImage;
      }): Promise<void>;
      hasPendingCompanyLogo(applicationId: string, applicantWallet: string): Promise<boolean>;
      pendingCompanyLogo(
        applicationId: string,
        applicantWallet: string,
      ): Promise<{ bytes: Buffer; mimeType: string; fileName: string }>;
    },
    private readonly applicationDocuments?: ApplicationDocuments,
    private readonly applicationContent?: () => CredentialContentStore,
    private readonly applicationManifests?: ApplicationManifestService,
  ) {}

  getApplicationManifestConfiguration = async (
    _request: Request,
    response: Response,
    next: NextFunction,
  ) => {
    try {
      if (!this.applicationManifests)
        throw new BlockchainApiError(
          'APPLICATION_STORAGE_UNAVAILABLE',
          'Encrypted application storage is unavailable.',
          503,
        );
      response.json(this.applicationManifests.publicConfiguration());
    } catch (error) {
      this.handleError(error, response, next);
    }
  };

  private async evaluateWalletRegistrationEligibility(rawWallet: string): Promise<{
    eligible: boolean;
    code?: string;
    reason?: string;
    previousApplicationId?: string;
  }> {
    const wallet = getAddress(rawWallet);
    try {
      if (typeof this.gateway.getStakeholder === 'function') {
        const stakeholder = await this.gateway.getStakeholder(wallet);
        if (stakeholder && (stakeholder.status !== 0 || stakeholder.role !== 0)) {
          return {
            eligible: false,
            code: 'WALLET_ALREADY_REGISTERED',
            reason: 'This wallet is already registered on TraceChain. Use a different wallet.',
          };
        }
      }
      const applications =
        typeof this.gateway.listApplicationsForApplicant === 'function'
          ? await this.gateway.listApplicationsForApplicant(wallet)
          : [];
      const sorted = [...applications].sort((a, b) => b.submittedAt - a.submittedAt);
      const latest = sorted[0];
      if (latest && latest.status !== 'rejected') {
        if (latest.status === 'pending' || latest.status === 'additional evidence required') {
          return {
            eligible: false,
            code: 'WALLET_APPLICATION_PENDING',
            reason:
              'This wallet already has a pending company application. You can only register again with this wallet if your application is rejected.',
          };
        }
        return {
          eligible: false,
          code: 'WALLET_APPLICATION_EXISTS',
          reason:
            'This wallet already has an existing company application. You can only register again with this wallet if your application is rejected.',
        };
      }
      return {
        eligible: true,
        ...(latest?.status === 'rejected' ? { previousApplicationId: latest.id } : {}),
      };
    } catch (error) {
      if (error instanceof JsonCacheCorruptionError || error instanceof JsonCacheStorageError) {
        throw error;
      }
      throw new BlockchainApiError(
        'BLOCKCHAIN_UNAVAILABLE',
        'The blockchain could not be checked. Try again shortly.',
        503,
      );
    }
  }

  private async assertWalletCanRegister(wallet: string) {
    const eligibility = await this.evaluateWalletRegistrationEligibility(wallet);
    if (!eligibility.eligible) {
      throw new BlockchainApiError(
        eligibility.code ?? 'WALLET_APPLICATION_EXISTS',
        eligibility.reason ??
          'This wallet cannot submit a new company application unless its previous application was rejected.',
        409,
      );
    }
  }

  checkApplicationEligibility = async (
    request: Request,
    response: Response,
    next: NextFunction,
  ) => {
    try {
      const wallet = z
        .string()
        .regex(/^0x[0-9a-fA-F]{40}$/)
        .parse(request.params.wallet);
      response.json(await this.evaluateWalletRegistrationEligibility(wallet));
    } catch (error) {
      this.handleError(error, response, next);
    }
  };

  prepareApplicationManifest = async (request: Request, response: Response, next: NextFunction) => {
    try {
      if (!this.applicationManifests)
        throw new BlockchainApiError(
          'APPLICATION_STORAGE_UNAVAILABLE',
          'Encrypted application storage is unavailable.',
          503,
        );
      const body = request.body as { applicantWallet?: unknown } | undefined;
      if (
        typeof body?.applicantWallet === 'string' &&
        /^0x[0-9a-fA-F]{40}$/.test(body.applicantWallet)
      ) {
        await this.assertWalletCanRegister(body.applicantWallet);
      }
      response.json(await this.applicationManifests.create(request.body));
    } catch (error) {
      this.handleError(error, response, next);
    }
  };

  listApplications = async (request: Request, response: Response, next: NextFunction) => {
    try {
      await this.requireAdministrator(request);
      const applications = await this.gateway.listApplications();
      response.json({
        applications: await Promise.all(
          applications.map((application) => this.applicationRow(application)),
        ),
      });
    } catch (error) {
      this.handleError(error, response, next);
    }
  };

  /** One row of `listApplications`, read live by ID after an approval or rejection. */
  getApplicationRecord = async (request: Request, response: Response, next: NextFunction) => {
    try {
      await this.requireAdministrator(request);
      const applicationId = z
        .string()
        .regex(/^0x[0-9a-fA-F]{64}$/, 'The application ID is not valid. Refresh the list.')
        .parse(request.params.applicationId)
        .toLowerCase();
      let application;
      try {
        application = await this.gateway.getApplication!(applicationId);
      } catch (error) {
        if (isUnknownRecord(error))
          throw new BlockchainApiError(
            'APPLICATION_NOT_FOUND',
            'This application was not found. Refresh the application list.',
            404,
          );
        throw new BlockchainApiError(
          'APPLICATION_UNAVAILABLE',
          'The application could not be read. Retry shortly.',
          503,
        );
      }
      response.json({ application: await this.applicationRow(application) });
    } catch (error) {
      this.handleError(error, response, next);
    }
  };

  private async applicationRow(
    application: Awaited<ReturnType<BlockchainGateway['listApplications']>>[number],
  ) {
    let metadata: Awaited<ReturnType<ApplicationMetadataRepository['find']>>;
    let contentStatus: 'available' | 'legacy-local' | 'unavailable' = 'unavailable';
    let hasPendingLogo = false;
    let contentError: string | undefined;
    let manifestDetails: Record<string, string | undefined> = {};
    if (this.applicationManifests && !application.encryptedProfileCid.startsWith('local://')) {
      try {
        const { manifest } = await this.applicationManifests.resolve(application);
        metadata = {
          applicationId: application.id,
          applicantWallet: manifest.applicantWallet,
          companyName: manifest.company.companyName,
          companyRegistrationNumber: manifest.company.companyRegistrationNumber,
          registrationCountry: manifest.company.registrationCountry,
          profileHash: application.profileHash,
          initialLocationName: manifest.initialLocation?.name,
        };
        manifestDetails = {
          businessAddress: manifest.company.businessAddress,
          companyDid: manifest.company.companyDid,
          companyEmail: manifest.contact.companyEmail,
          contactNumber: manifest.contact.contactNumber,
          initialLocationAddress: manifest.initialLocation?.address,
          representativeName: manifest.representative.name,
          representativePosition: manifest.representative.position,
        };
        contentStatus = 'available';
        hasPendingLogo = Boolean(manifest.logo);
      } catch (error) {
        contentStatus = 'unavailable';
        contentError =
          error instanceof ApplicationManifestError
            ? error.message
            : 'Encrypted application content is unavailable.';
      }
    } else {
      metadata = await this.applicationMetadata.find(application.id);
      contentStatus = metadata ? 'legacy-local' : 'unavailable';
      if (!metadata)
        contentError =
          'This legacy application can only be resolved by its original backend storage.';
    }
    if (
      contentStatus === 'legacy-local' &&
      application.encryptedProfileCid.startsWith('local://') &&
      metadata?.applicantWallet &&
      application.applicant.toLowerCase() === metadata.applicantWallet.toLowerCase()
    ) {
      hasPendingLogo = Boolean(
        await this.applicationBranding?.hasPendingCompanyLogo(
          application.id,
          application.applicant,
        ),
      );
    }
    return {
      ...application,
      ...metadata,
      ...manifestDetails,
      contentStatus,
      contentError,
      pendingLogoPath: hasPendingLogo
        ? `/api/blockchain/applications/${application.id}/logo`
        : undefined,
    };
  }

  listCredentials = async (request: Request, response: Response, next: NextFunction) => {
    try {
      await this.requireAdministrator(request);
      const records = this.applicationManifests ? [] : await this.issuanceRepository.list();
      const credentialResults = await Promise.all(
        records.map((issuance) => this.issuanceCredentialRow(issuance)),
      );
      const credentials = credentialResults.filter((credential) => credential !== null);
      const knownCredentialIds = new Set(
        credentials.map((credential) => credential.credentialId.toLowerCase()),
      );
      const applications = await this.gateway.listApplications();
      for (const application of applications) {
        if (application.status !== 'approved') continue;
        try {
          const row = await this.applicationCredentialRow(
            application,
            (credentialId) => !knownCredentialIds.has(credentialId.toLowerCase()),
          );
          if (!row) continue;
          credentials.push(row);
          knownCredentialIds.add(row.credentialId.toLowerCase());
        } catch {
          // One unavailable legacy/private record must not hide other confirmed credentials.
        }
      }
      response.json({ credentials });
    } catch (error) {
      this.handleError(error, response, next);
    }
  };

  /** One row of `listCredentials`, read live after an administrator's lifecycle action. */
  getCredentialRecord = async (request: Request, response: Response, next: NextFunction) => {
    try {
      await this.requireAdministrator(request);
      const credentialId = z
        .string()
        .regex(
          /^0x[0-9a-fA-F]{64}$/,
          'The credential ID is not valid. Refresh the credential list.',
        )
        .parse(request.params.credentialId)
        .toLowerCase();
      const credential = await this.findCredentialRow(credentialId).catch((error: unknown) => {
        if (error instanceof BlockchainApiError) throw error;
        throw new BlockchainApiError(
          'CREDENTIAL_UNAVAILABLE',
          'The credential could not be read. Retry shortly.',
          503,
        );
      });
      if (!credential)
        throw new BlockchainApiError(
          'CREDENTIAL_NOT_FOUND',
          'This credential was not found. Refresh the credential list.',
          404,
        );
      response.json({ credential });
    } catch (error) {
      this.handleError(error, response, next);
    }
  };

  private async findCredentialRow(credentialId: string) {
    let subject: string;
    try {
      ({ subject } = await this.gateway.getCredential(credentialId));
    } catch (error) {
      // The registry reverts for an unknown ID; any other failure is not "missing".
      if (isUnknownRecord(error)) return undefined;
      throw error;
    }
    const issuance = (this.applicationManifests ? [] : await this.issuanceRepository.list()).find(
      (record) => record.credentialId.toLowerCase() === credentialId,
    );
    if (issuance) {
      const row = await this.issuanceCredentialRow(issuance);
      // The record exists (read above), so a failed second read is an outage, not a 404.
      if (!row) throw new Error('Credential read failed.');
      return row;
    }
    // The subject's applications were submitted long before any change made here, so their events
    // are indexed; reading only theirs avoids scanning every company.
    const applications = this.gateway.listApplicationsForApplicant
      ? await this.gateway.listApplicationsForApplicant(subject)
      : await this.gateway.listApplications();
    for (const application of applications) {
      if (
        application.status !== 'approved' ||
        application.applicant.toLowerCase() !== subject.toLowerCase()
      )
        continue;
      const row = await this.applicationCredentialRow(
        application,
        (id) => id.toLowerCase() === credentialId,
      );
      if (row) return row;
    }
    return undefined;
  }

  private async issuanceCredentialRow(
    issuance: Awaited<ReturnType<CompanyRoleIssuanceRepository['list']>>[number],
  ) {
    let chain;
    try {
      chain = await this.gateway.getCredential(issuance.credentialId);
    } catch {
      return null;
    }
    const stakeholder = await this.gateway.getStakeholder(chain.subject);
    const expired = chain.expiresAt * 1_000 <= Date.now();
    const status =
      expired && chain.status === CredentialStatusCode.ACTIVE
        ? 'expired'
        : (credentialStatusLabels[chain.status] ?? 'unknown');
    return {
      applicationId: issuance.applicationId,
      companyName: issuance.companyName,
      companyRegistrationNumber: issuance.companyRegistrationNumber,
      registrationCountry: issuance.registrationCountry,
      credentialHash: chain.credentialHash,
      credentialId: issuance.credentialId,
      encryptedCredentialCid: chain.encryptedCid,
      expiresAt: chain.expiresAt,
      issuedAt: chain.issuedAt,
      issuer: chain.issuer,
      role: issuance.role,
      status,
      stakeholderStatus:
        ({ 1: 'active', 2: 'suspended', 3: 'revoked' } as const)[stakeholder.status] ?? 'unknown',
      subject: chain.subject,
      stakeholderUpdatedAt: stakeholder.updatedAt,
      updatedAt: chain.updatedAt,
    };
  }

  /** The application's current linked Company Role credential, if `wanted` accepts its ID. */
  private async applicationCredentialRow(
    application: Awaited<ReturnType<BlockchainGateway['listApplications']>>[number],
    wanted: (credentialId: string) => boolean,
  ) {
    const stakeholder = await this.gateway.getStakeholder(application.applicant);
    if (/^0x0{64}$/i.test(stakeholder.credentialHash)) return undefined;
    const state = await this.gateway.getCredentialState(stakeholder.credentialHash);
    if (/^0x0{64}$/i.test(state.credentialId) || !wanted(state.credentialId)) return undefined;
    const chain = await this.gateway.getCredential(state.credentialId);
    if (
      chain.credentialType !== CredentialTypeCode.COMPANY_ROLE ||
      chain.subject.toLowerCase() !== application.applicant.toLowerCase()
    )
      return undefined;
    let companyName: string | undefined;
    let companyRegistrationNumber: string | undefined;
    let registrationCountry: string | undefined;
    if (this.applicationManifests && !application.encryptedProfileCid.startsWith('local://')) {
      const { manifest } = await this.applicationManifests.resolve(application);
      companyName = manifest.company.companyName;
      companyRegistrationNumber = manifest.company.companyRegistrationNumber;
      registrationCountry = manifest.company.registrationCountry;
    } else {
      const metadata = await this.applicationMetadata.find(application.id);
      companyName = metadata?.companyName;
      companyRegistrationNumber = metadata?.companyRegistrationNumber;
      registrationCountry = metadata?.registrationCountry;
    }
    const expired = chain.expiresAt * 1_000 <= Date.now();
    return {
      applicationId: application.id,
      companyName: companyName ?? 'Company name unavailable',
      companyRegistrationNumber: companyRegistrationNumber ?? 'Unavailable',
      registrationCountry,
      credentialHash: chain.credentialHash,
      credentialId: state.credentialId,
      encryptedCredentialCid: chain.encryptedCid,
      expiresAt: chain.expiresAt,
      issuedAt: chain.issuedAt,
      issuer: chain.issuer,
      role: roleFromApplication(application.requestedRole),
      status:
        expired && chain.status === CredentialStatusCode.ACTIVE
          ? 'expired'
          : (credentialStatusLabels[chain.status] ?? 'unknown'),
      stakeholderStatus:
        ({ 1: 'active', 2: 'suspended', 3: 'revoked' } as const)[stakeholder.status] ?? 'unknown',
      subject: chain.subject,
      stakeholderUpdatedAt: stakeholder.updatedAt,
      updatedAt: chain.updatedAt,
    };
  }

  getMyCredential = async (request: Request, response: Response, next: NextFunction) => {
    try {
      const session = await this.requireAuthorizedStakeholder(request);
      const stakeholder = await this.gateway.getStakeholder(session.address);
      if (/^0x0{64}$/i.test(stakeholder.credentialHash)) {
        throw new BlockchainApiError(
          'CREDENTIAL_NOT_LINKED',
          'No Company Role Credential is linked to this wallet on-chain.',
          404,
        );
      }
      const state = await this.gateway.getCredentialState(stakeholder.credentialHash);
      if (/^0x0{64}$/i.test(state.credentialId)) {
        throw new BlockchainApiError(
          'CREDENTIAL_NOT_REGISTERED',
          'The linked Company Role Credential is not registered on-chain.',
          404,
        );
      }
      const credential = await this.gateway.getCredential(state.credentialId);
      if (
        credential.credentialType !== CredentialTypeCode.COMPANY_ROLE ||
        credential.subject.toLowerCase() !== session.address.toLowerCase() ||
        credential.credentialHash.toLowerCase() !== stakeholder.credentialHash.toLowerCase()
      )
        throw new BlockchainApiError(
          'CREDENTIAL_CONTEXT_MISMATCH',
          'The registered Company Role credential does not match this wallet and its current reference.',
          403,
        );
      const issuance = (this.applicationManifests ? [] : await this.issuanceRepository.list()).find(
        (record) =>
          record.applicantWallet.toLowerCase() === session.address.toLowerCase() &&
          record.credentialHash.toLowerCase() === credential.credentialHash.toLowerCase(),
      );
      let applicationProfile:
        | { companyName?: string; companyRegistrationNumber?: string; registrationCountry?: string }
        | undefined;
      if (!issuance) {
        const applications = await this.gateway.listApplications();
        const application = applications.find(
          (record) =>
            record.status === 'approved' &&
            record.applicant.toLowerCase() === session.address.toLowerCase(),
        );
        if (
          application &&
          this.applicationManifests &&
          !application.encryptedProfileCid.startsWith('local://')
        ) {
          const { manifest } = await this.applicationManifests.resolve(application);
          applicationProfile = manifest.company;
        }
      }
      const expired = credential.expiresAt * 1_000 <= Date.now();
      response.json({
        credential: {
          companyName: issuance?.companyName ?? applicationProfile?.companyName,
          companyRegistrationNumber:
            issuance?.companyRegistrationNumber ?? applicationProfile?.companyRegistrationNumber,
          registrationCountry:
            issuance?.registrationCountry ?? applicationProfile?.registrationCountry,
          credentialHash: credential.credentialHash,
          credentialId: state.credentialId,
          encryptedCredentialCid: credential.encryptedCid,
          expiresAt: credential.expiresAt,
          issuedAt: credential.issuedAt,
          issuer: credential.issuer,
          role: session.role,
          status:
            expired && credential.status === CredentialStatusCode.ACTIVE
              ? 'expired'
              : (credentialStatusLabels[credential.status] ?? 'unknown'),
          stakeholderStatus:
            ({ 1: 'active', 2: 'suspended', 3: 'revoked' } as const)[stakeholder.status] ??
            'unknown',
          subject: credential.subject,
          updatedAt: Math.max(credential.updatedAt, stakeholder.updatedAt),
        },
      });
    } catch (error) {
      this.handleError(error, response, next);
    }
  };

  listRolePermissions = async (request: Request, response: Response, next: NextFunction) => {
    try {
      await this.requireAdministrator(request);
      const permissions = await Promise.all(
        PERMISSION_NAMES.map(async (name) => ({
          id: id(name),
          name,
          roles: Object.fromEntries(
            await Promise.all(
              [2, 3, 4, 5].map(async (role) => [
                role,
                await this.gateway.getRolePermission(role, id(name)),
              ]),
            ),
          ),
        })),
      );
      response.json({ permissions });
    } catch (error) {
      this.handleError(error, response, next);
    }
  };

  listOperationalData = async (request: Request, response: Response, next: NextFunction) => {
    try {
      const timed = await timeOrderRead(async () => {
        const session = await this.requireAuthorizedStakeholder(request);
        if (!this.gateway.listOperationalData)
          throw new BlockchainApiError(
            'OPERATIONAL_READS_UNAVAILABLE',
            'Operational blockchain reads are unavailable.',
            503,
          );
        const registryRefs = this.gateway.getRegistryReferences?.();
        const cacheKey = `${this.gateway.chainId ?? ''}:${registryRefs?.stakeholderRegistry?.toLowerCase() ?? ''}:${registryRefs?.credentialRegistry?.toLowerCase() ?? ''}:${session.address.toLowerCase()}:${session.role === CompanyRole.SYSTEM_ADMIN}:${session.role ?? ''}`;
        const force = request.query.refresh === '1';
        const view = await this.operationalViews.get(
          cacheKey,
          async () => {
            const snapshot = await this.operationalSnapshots
              .get(
                cacheKey,
                () =>
                  this.gateway.listOperationalData!(session.address, {
                    administrator: session.role === CompanyRole.SYSTEM_ADMIN,
                    role: session.role,
                  }),
                force,
              )
              .catch((error: unknown) => {
                const rateLimited = isRpcRateLimitError(error);
                throw new BlockchainApiError(
                  rateLimited ? 'BLOCKCHAIN_RATE_LIMITED' : 'OPERATIONAL_READS_UNAVAILABLE',
                  rateLimited
                    ? 'The blockchain provider is busy. Wait a moment, then refresh your data.'
                    : 'Blockchain data is temporarily unavailable. Please retry shortly.',
                  503,
                );
              });
            const data = snapshot.value;
            const same = (value: unknown) =>
              typeof value === 'string' && value.toLowerCase() === session.address.toLowerCase();
            const transfers = data.transfers.filter(
              (record) => same(record.sender) || same(record.recipient),
            );
            const receivedProducts = new Set(transfers.map((record) => record.productBatchId));
            const scoped =
              session.role === CompanyRole.SYSTEM_ADMIN
                ? data
                : {
                    ingredientBatches: data.ingredientBatches.filter((record) =>
                      same(record.supplier),
                    ),
                    productBatches: data.productBatches.filter(
                      (record) =>
                        same(record.manufacturer) ||
                        ((session.role === CompanyRole.DISTRIBUTOR ||
                          session.role === CompanyRole.RETAILER) &&
                          receivedProducts.has(record.batchId)),
                    ),
                    transfers,
                    evidenceRequests: data.evidenceRequests.filter(
                      (record) => same(record.requester) || same(record.supplier),
                    ),
                  };
            return {
              ...(this.stakeholderDirectory
                ? await enrichOperationalData(scoped, this.stakeholderDirectory)
                : scoped),
              actorWallet: session.address,
            };
          },
          force,
        );
        return view.value;
      }, false);
      response.setHeader('Server-Timing', timed.header);
      response.json(timed.result);
    } catch (error) {
      this.handleError(error, response, next);
    }
  };

  prepareCredentialLifecycle = async (request: Request, response: Response, next: NextFunction) => {
    try {
      await this.requireAdministrator(request);
      const input = credentialLifecycleTransactionSchema.parse(request.body);
      const record = await this.gateway.getCredential(input.credentialId);
      const expired = record.expiresAt * 1_000 <= Date.now();
      if (input.action === 'suspend' && (record.status !== CredentialStatusCode.ACTIVE || expired))
        throw new BlockchainApiError(
          'INVALID_CREDENTIAL_STATE',
          'Only an active, unexpired credential can be suspended.',
          409,
        );
      if (
        input.action === 'reactivate' &&
        (record.status !== CredentialStatusCode.SUSPENDED || expired)
      )
        throw new BlockchainApiError(
          'INVALID_CREDENTIAL_STATE',
          'Only a suspended, unexpired credential can be reactivated.',
          409,
        );
      if (input.action === 'revoke' && record.status === CredentialStatusCode.REVOKED)
        throw new BlockchainApiError(
          'INVALID_CREDENTIAL_STATE',
          'The credential is already revoked.',
          409,
        );
      response.json(this.gateway.prepareCredentialLifecycle(input));
    } catch (error) {
      this.handleError(error, response, next);
    }
  };

  prepareStakeholderLifecycle = async (
    request: Request,
    response: Response,
    next: NextFunction,
  ) => {
    try {
      await this.requireAdministrator(request);
      const input = stakeholderLifecycleTransactionSchema.parse(request.body);
      const record = await this.gateway.getStakeholder(input.account);
      const expired = record.credentialExpiresAt * 1_000 <= Date.now();
      if (input.action === 'suspend' && record.status !== 1)
        throw new BlockchainApiError(
          'INVALID_STAKEHOLDER_STATE',
          'Only an active stakeholder can be suspended.',
          409,
        );
      if (input.action === 'reactivate' && (record.status !== 2 || expired))
        throw new BlockchainApiError(
          'INVALID_STAKEHOLDER_STATE',
          'Only a suspended stakeholder with an unexpired credential can be reactivated.',
          409,
        );
      if (input.action === 'revoke' && record.status === 3)
        throw new BlockchainApiError(
          'INVALID_STAKEHOLDER_STATE',
          'The stakeholder is already revoked.',
          409,
        );
      response.json(this.gateway.prepareStakeholderLifecycle(input));
    } catch (error) {
      this.handleError(error, response, next);
    }
  };

  prepareRolePermission = async (request: Request, response: Response, next: NextFunction) => {
    try {
      await this.requireAdministrator(request);
      const input = rolePermissionTransactionSchema.parse(request.body);
      this.requireCompatiblePermission(input.role, input.permission);
      response.json(this.gateway.prepareRolePermission(input));
    } catch (error) {
      this.handleError(error, response, next);
    }
  };

  prepareApplication = async (request: Request, response: Response, next: NextFunction) => {
    try {
      const input = applicationTransactionSchema.parse(request.body);
      if (input.encryptedProfileCid.startsWith('ipfs://')) {
        if (!this.applicationManifests)
          throw new BlockchainApiError(
            'APPLICATION_STORAGE_UNAVAILABLE',
            'Encrypted application storage is unavailable.',
            503,
          );
        // No signature is needed here, so a submitted application's public fields must not be
        // usable to test guesses against its encrypted content.
        const submitted = await this.gateway
          .applicationExists(input.applicationId)
          .catch((error) => {
            if (error instanceof JsonCacheCorruptionError || error instanceof JsonCacheStorageError)
              throw error;
            throw new BlockchainApiError(
              'BLOCKCHAIN_UNAVAILABLE',
              'The blockchain could not be checked. Try again shortly.',
              503,
            );
          });
        if (submitted)
          throw new BlockchainApiError(
            'APPLICATION_ALREADY_SUBMITTED',
            'This application is already submitted. Sign in to check its status.',
            409,
          );
        await this.assertWalletCanRegister(input.applicantWallet);
        const manifest = await this.applicationManifests.validatePreparedApplication(input);
        if (
          manifest.company.companyName !== input.companyName ||
          manifest.company.companyRegistrationNumber !== input.companyRegistrationNumber ||
          manifest.company.registrationCountry !== input.registrationCountry
        )
          throw new BlockchainApiError(
            'APPLICATION_CONTEXT_MISMATCH',
            'The submitted company summary differs from the signed encrypted manifest.',
            409,
          );
        response.json(
          this.gateway.prepareApplication({
            applicationId: input.applicationId,
            encryptedProfileCid: input.encryptedProfileCid,
            previousApplicationId: input.previousApplicationId,
            profileHash: input.profileHash,
            requestedRole: input.requestedRole,
          }),
        );
        return;
      }
      if (!input.applicantSignature)
        throw new BlockchainApiError(
          'APPLICANT_SIGNATURE_REQUIRED',
          'The company application must be signed by the applicant wallet.',
          400,
        );
      if (input.logo && !this.applicationBranding)
        throw new BlockchainApiError(
          'COMPANY_BRANDING_UNAVAILABLE',
          'Company logo storage is unavailable.',
          503,
        );
      const preparedLogo = input.logo
        ? this.applicationBranding!.validatePendingCompanyLogo(input.logo)
        : undefined;
      const bindingMessage = companyApplicationBindingMessage({
        applicationId: input.applicationId,
        applicantWallet: input.applicantWallet,
        companyName: input.companyName,
        companyRegistrationNumber: input.companyRegistrationNumber,
        registrationCountry: input.registrationCountry,
        encryptedProfileCid: input.encryptedProfileCid,
        initialLocationName: input.initialLocationName,
        initialLocationAddress: input.initialLocationAddress,
        documentsDigest: input.documents ? id(JSON.stringify(input.documents)) : undefined,
        logoDigest: preparedLogo?.logoDigest,
        logoFileName: input.logo?.fileName,
        logoMimeType: input.logo?.mimeType,
        previousApplicationId: input.previousApplicationId,
        profileHash: input.profileHash,
        requestedRole: input.requestedRole,
      });
      let recoveredApplicant: string;
      try {
        recoveredApplicant = getAddress(verifyMessage(bindingMessage, input.applicantSignature));
      } catch {
        throw new BlockchainApiError(
          'APPLICANT_SIGNATURE_INVALID',
          'The company application signature is invalid.',
          400,
        );
      }
      if (recoveredApplicant !== getAddress(input.applicantWallet))
        throw new BlockchainApiError(
          'APPLICANT_SIGNATURE_INVALID',
          'The company application must be signed by the applicant wallet.',
          403,
        );
      await this.assertWalletCanRegister(input.applicantWallet);
      let initialLocationDetails;
      if (input.initialLocationAddress) {
        if (!this.applicationContent)
          throw new BlockchainApiError(
            'LOCATION_STORAGE_UNAVAILABLE',
            'Private location storage is unavailable.',
            503,
          );
        const existing = await this.applicationMetadata.find(input.applicationId);
        initialLocationDetails =
          existing?.submissionDigest === id(bindingMessage)
            ? existing.initialLocationDetails
            : undefined;
        initialLocationDetails ??= await this.applicationContent().encryptAndStore(
          JSON.stringify({ address: input.initialLocationAddress }),
          input.applicationId + '-location',
        );
      }
      await this.applicationMetadata.save({
        applicationId: input.applicationId,
        applicantWallet: input.applicantWallet,
        companyName: input.companyName,
        companyRegistrationNumber: input.companyRegistrationNumber,
        registrationCountry: input.registrationCountry,
        initialLocationName: input.initialLocationName,
        initialLocationDetails,
        profileHash: input.profileHash,
        submissionDigest: id(bindingMessage),
      });
      if (input.documents) {
        if (!this.applicationDocuments)
          throw new BlockchainApiError(
            'DOCUMENT_STORAGE_UNAVAILABLE',
            'Supporting document storage is unavailable.',
            503,
          );
        await this.applicationDocuments.save(
          input.applicationId,
          input.applicantWallet,
          input.documents,
        );
      }
      if (preparedLogo) {
        await this.applicationBranding!.savePendingCompanyLogo({
          applicationId: input.applicationId,
          applicantWallet: input.applicantWallet,
          image: preparedLogo.image,
        });
      }
      const {
        applicantWallet: _applicantWallet,
        applicantSignature: _applicantSignature,
        companyName: _companyName,
        companyRegistrationNumber: _registrationNumber,
        registrationCountry: _registrationCountry,
        initialLocationName: _initialLocation,
        initialLocationAddress: _initialAddress,
        documents: _documents,
        logo: _logo,
        ...transactionInput
      } = input;
      response.json(this.gateway.prepareApplication(transactionInput));
    } catch (error) {
      this.handleError(error, response, next);
    }
  };

  getApplicationLogo = async (request: Request, response: Response, next: NextFunction) => {
    try {
      await this.requireAdministrator(request);
      const applicationId = z
        .string()
        .regex(/^0x[0-9a-fA-F]{64}$/)
        .parse(request.params.applicationId);
      const application = (await this.gateway.listApplications()).find(
        (record) => record.id.toLowerCase() === applicationId.toLowerCase(),
      );
      if (!application)
        throw new BlockchainApiError('MEDIA_NOT_FOUND', 'Company logo was not found.', 404);
      const remote =
        this.applicationManifests && !application.encryptedProfileCid.startsWith('local://');
      let logo;
      if (remote) {
        logo = await this.applicationManifests!.readLogo(application);
      } else {
        const metadata = await this.applicationMetadata.find(applicationId);
        if (
          !this.applicationBranding ||
          !metadata?.applicantWallet ||
          application.applicant.toLowerCase() !== metadata.applicantWallet.toLowerCase()
        )
          throw new BlockchainApiError('MEDIA_NOT_FOUND', 'Company logo was not found.', 404);
        logo = await this.applicationBranding.pendingCompanyLogo(
          applicationId,
          application.applicant,
        );
      }
      response.setHeader('Cache-Control', 'private, no-store');
      response.setHeader('Content-Type', logo.mimeType);
      response.setHeader('Content-Disposition', `inline; filename="${logo.fileName}"`);
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      response.send(logo.bytes);
    } catch (error) {
      this.handleError(error, response, next);
    }
  };

  prepareRejection = async (request: Request, response: Response, next: NextFunction) => {
    try {
      await this.requireAdministrator(request);
      const input = rejectionTransactionSchema.parse(request.body);
      response.json(this.gateway.prepareRejection(input.applicationId, input.reasonHash));
    } catch (error) {
      this.handleError(error, response, next);
    }
  };

  private requireCompatiblePermission(role: number, permission: string) {
    const operation = OPERATIONAL_PERMISSIONS.find(
      (item) => id(item.name).toLowerCase() === permission.toLowerCase(),
    );
    if (!operation || !permissionCompatible(role, operation.name))
      throw new BlockchainApiError(
        'INCOMPATIBLE_PERMISSION',
        'This operation is not compatible with the company role.',
        400,
      );
  }

  private async readPersonalPermission(account: string, permission: string) {
    try {
      return await this.gateway.getPersonalPermission!(account, permission);
    } catch {
      throw new BlockchainApiError(
        'PERSONAL_PERMISSIONS_UNAVAILABLE',
        'Individual permissions could not be read. Check the RPC connection and updated StakeholderRegistry deployment.',
        503,
      );
    }
  }

  private async requireAdministrator(request: Request) {
    const sessionId = request.cookies?.[this.sessionCookieName] as string | undefined;
    const session = await this.authService.getSession(sessionId, { includeCompanyIdentity: false });
    assertAuthorizationAvailable(session);
    if (
      !session.authenticated ||
      !session.authorizationReady ||
      session.role !== CompanyRole.SYSTEM_ADMIN
    ) {
      throw new BlockchainApiError(
        'ADMIN_AUTHORIZATION_REQUIRED',
        'System Admin authorization is required.',
        403,
      );
    }
  }

  private async requireAuthorizedStakeholder(request: Request) {
    const sessionId = request.cookies?.[this.sessionCookieName] as string | undefined;
    const session = await this.authService.getSession(sessionId, { includeCompanyIdentity: false });
    assertAuthorizationAvailable(session);
    if (!session.authenticated || !session.authorizationReady || !session.address) {
      throw new BlockchainApiError(
        'STAKEHOLDER_AUTHORIZATION_REQUIRED',
        'An authorized stakeholder session is required.',
        403,
      );
    }
    return session;
  }

  private handleError(error: unknown, response: Response, next: NextFunction) {
    if (error instanceof ZodError) {
      response.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: error.issues[0]?.message ?? 'The transaction request is invalid.',
        },
      });
      return;
    }
    if (
      error instanceof BlockchainApiError ||
      error instanceof AuthError ||
      error instanceof ApplicationManifestError
    ) {
      response.status(error.status).json({ error: { code: error.code, message: error.message } });
      return;
    }
    if (error instanceof OrdersError) {
      response.status(error.status).json({ error: { code: error.code, message: error.message } });
      return;
    }
    if (error instanceof ApplicationMetadataConflictError) {
      response.status(409).json({ error: { code: error.code, message: error.message } });
      return;
    }
    if (error instanceof JsonCacheCorruptionError || error instanceof JsonCacheStorageError) {
      response.status(503).json({ error: { code: error.code, message: error.message } });
      return;
    }
    next(error);
  }
}

async function enrichOperationalData(
  data: Awaited<ReturnType<NonNullable<BlockchainGateway['listOperationalData']>>>,
  directory: StakeholderDirectory,
) {
  const addresses = new Set<string>();
  const addressFields = ['supplier', 'manufacturer', 'sender', 'recipient', 'requester'] as const;
  for (const collection of Object.values(data)) {
    for (const record of collection) {
      for (const field of addressFields) {
        const value = record[field];
        if (typeof value === 'string' && value) addresses.add(value);
      }
    }
  }
  const identities = await directory.resolveMany([...addresses]);
  const identitiesByWallet = new Map(
    identities.map((identity) => [identity.walletAddress.toLowerCase(), identity]),
  );
  const identity = (wallet: unknown) =>
    typeof wallet === 'string' ? identitiesByWallet.get(wallet.toLowerCase()) : undefined;
  const name = (wallet: unknown) => identity(wallet)?.companyName;
  return {
    ingredientBatches: data.ingredientBatches.map((record) => ({
      ...record,
      supplierName: name(record.supplier),
    })),
    productBatches: data.productBatches.map((record) => ({
      ...record,
      manufacturerName: name(record.manufacturer),
    })),
    transfers: data.transfers.map((record) => {
      const sender = identity(record.sender);
      const recipient = identity(record.recipient);
      const parties = [sender, recipient];
      return {
        ...record,
        distributorName: parties.find((party) => party?.role === CompanyRole.DISTRIBUTOR)
          ?.companyName,
        manufacturerName: parties.find((party) => party?.role === CompanyRole.MANUFACTURER)
          ?.companyName,
        recipientName: recipient?.companyName,
        retailerName: parties.find((party) => party?.role === CompanyRole.RETAILER)?.companyName,
        senderName: sender?.companyName,
      };
    }),
    evidenceRequests: data.evidenceRequests.map((record) => ({
      ...record,
      manufacturerName: name(record.requester),
      supplierName: name(record.supplier),
    })),
  };
}

function roleFromApplication(role: string) {
  return (
    {
      Supplier: CompanyRole.SUPPLIER,
      Manufacturer: CompanyRole.MANUFACTURER,
      Distributor: CompanyRole.DISTRIBUTOR,
      Retailer: CompanyRole.RETAILER,
    } as const
  )[role as 'Supplier' | 'Manufacturer' | 'Distributor' | 'Retailer'];
}

class BlockchainApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
