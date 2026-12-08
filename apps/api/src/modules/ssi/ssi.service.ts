import {
  companyRoleCredentialSchema,
  serializeCompanyRoleCredential,
  hashCompanyRoleCredential,
  issueCompanyRoleCredential,
  findStoredCompanyRoleCredential,
  verifyCompanyRoleCredential,
  walletAddressToDid,
  type TraceChainAgent,
} from '@tracechain/ssi';
import { CompanyRole, CredentialStatusCode, CredentialTypeCode } from '@tracechain/shared';
import { id } from 'ethers';
import { getAddress } from 'ethers';

import { loadTraceChainSsiEnvironment } from '../../config/ssi-env.js';
import { JsonCacheCorruptionError, JsonCacheStorageError } from '../storage/json-cache.js';
import { openExistingIssuer } from '../../config/backend-runtime.js';
import type { AuthService } from '../auth/auth.service.js';
import type { CredentialVerificationSummary } from '../auth/auth.types.js';
import {
  BlockchainAuthorizationUnavailableError,
  type BlockchainAuthorizationService,
} from '../blockchain/blockchain-authorization.service.js';
import type { BlockchainGateway } from '../blockchain/blockchain-gateway.service.js';
import type { CredentialContentStore } from './encrypted-credential.store.js';
import type {
  CompanyRoleIssuanceRecord,
  CompanyRoleIssuanceRepository,
} from './issuance.repository.js';
import type {
  CompanyIdentityCheck,
  CompanyIdentityResponse,
  CompanyRoleVerificationApiResponse,
  CredentialExpirationStatus,
} from './ssi.types.js';

export type TraceChainAgentProvider = () => Promise<TraceChainAgent>;

export class SsiApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface CompanyRoleSsiServiceDependencies {
  agentProvider: TraceChainAgentProvider;
  authService: AuthService;
  authorityDidAlias: string | (() => string);
  blockchainAuthorization?: BlockchainAuthorizationService;
  blockchainGateway?: BlockchainGateway;
  chainId?: number;
  clock?: () => Date;
  credentialContentStore?: CredentialContentStore;
  issuanceRepository?: CompanyRoleIssuanceRepository;
  applicationProfile?: (applicationId: string) => Promise<
    | {
        companyName: string;
        companyRegistrationNumber: string;
        registrationCountry?: string;
        businessAddress?: string;
      }
    | undefined
  >;
  /** Signed into new Company Role credentials; throws when the ecosystem is not configured. */
  ecosystemId?: () => string;
}

export class CompanyRoleSsiService {
  private readonly clock: () => Date;

  constructor(private readonly dependencies: CompanyRoleSsiServiceDependencies) {
    this.clock = dependencies.clock ?? (() => new Date());
  }
  async getMyCompanyIdentity(sessionId: string | undefined): Promise<CompanyIdentityResponse> {
    return this.resolveMyCompanyIdentity(sessionId, false);
  }

  async verifyMyCompanyIdentity(sessionId: string | undefined): Promise<CompanyIdentityResponse> {
    return this.resolveMyCompanyIdentity(sessionId, true);
  }

  private async resolveMyCompanyIdentity(
    sessionId: string | undefined,
    performVerification: boolean,
  ): Promise<CompanyIdentityResponse> {
    const session = await this.dependencies.authService.requireSession(sessionId);
    const gateway = this.dependencies.blockchainGateway;
    const repository = this.dependencies.issuanceRepository;
    const contentStore = this.dependencies.credentialContentStore;
    if (
      !gateway ||
      !contentStore ||
      !this.dependencies.chainId ||
      (!contentStore.retrieveAndDecrypt && !repository)
    ) {
      throw new SsiApiError(
        'IDENTITY_SERVICE_UNAVAILABLE',
        'The company identity service is not configured.',
        503,
      );
    }

    // The authorization just checked live for this request names the credential, so its record and the
    // administrator are read in the same round as the stakeholder instead of after it.
    const authorized = session.onChainAuthorization;
    const knownId = authorized?.credentialId;
    const earlyCredential = knownId
      ? gateway.getCredential(knownId).catch(() => undefined)
      : undefined;
    const earlyAdministrator = gateway.getAdministrator().catch(() => undefined);
    let stakeholder;
    try {
      stakeholder = await gateway.getStakeholder(session.address);
    } catch (error) {
      if (error instanceof JsonCacheCorruptionError || error instanceof JsonCacheStorageError)
        throw error;
      throw new SsiApiError(
        'BLOCKCHAIN_UNAVAILABLE',
        'The stakeholder registry could not be read.',
        503,
      );
    }
    if (/^0x0{64}$/i.test(stakeholder.credentialHash)) {
      throw new SsiApiError(
        'CREDENTIAL_NOT_LINKED',
        'No Company Role Credential is linked to this wallet yet.',
        404,
      );
    }

    if (!contentStore.retrieveAndDecrypt) {
      throw new SsiApiError(
        'CREDENTIAL_CONTENT_UNAVAILABLE',
        'The encrypted credential store is unavailable in this API instance.',
        503,
      );
    }

    let credential;
    try {
      credential = companyRoleCredentialSchema.parse(
        JSON.parse(await contentStore.retrieveAndDecrypt(stakeholder.credentialCid)),
      );
    } catch (error) {
      throw new SsiApiError(
        'CREDENTIAL_RETRIEVAL_FAILED',
        'The encrypted credential could not be retrieved or decoded.',
        503,
      );
    }
    if (getAddress(credential.credentialSubject.walletAddress) !== getAddress(session.address))
      throw new SsiApiError(
        'CREDENTIAL_CONTENT_UNAVAILABLE',
        'This credential is not available to this wallet.',
        404,
      );
    const storedIssuance = undefined as CompanyRoleIssuanceRecord | undefined;
    const contentHash = `0x${hashCompanyRoleCredential(credential)}`;
    if (contentHash.toLowerCase() !== stakeholder.credentialHash.toLowerCase())
      throw new SsiApiError(
        'CREDENTIAL_CONTENT_MISMATCH',
        'The retrieved credential does not match the current registry hash.',
        409,
      );

    let credentialState;
    let chainCredential;
    let administrator;
    try {
      const sameCredential =
        !!knownId &&
        authorized?.credentialHash?.toLowerCase() === stakeholder.credentialHash.toLowerCase();
      const early = sameCredential ? await earlyCredential : undefined;
      administrator = (await earlyAdministrator) ?? (await gateway.getAdministrator());
      if (early) {
        credentialState = { credentialId: knownId!, status: early.status };
        chainCredential = early;
      } else {
        credentialState = await gateway.getCredentialState(stakeholder.credentialHash);
        if (!/^0x0{64}$/i.test(credentialState.credentialId)) {
          chainCredential = await gateway.getCredential(credentialState.credentialId);
        }
      }
    } catch (error) {
      if (error instanceof JsonCacheCorruptionError || error instanceof JsonCacheStorageError)
        throw error;
      throw new SsiApiError(
        'BLOCKCHAIN_UNAVAILABLE',
        'The credential registry could not be read.',
        503,
      );
    }

    const now = this.clock();
    const replaced =
      !chainCredential ||
      chainCredential.credentialHash.toLowerCase() !==
        (storedIssuance?.credentialHash ?? contentHash).toLowerCase() ||
      chainCredential.encryptedCid !==
        (storedIssuance?.encryptedCredentialCid ?? stakeholder.credentialCid);
    const lifecycleStatus = resolveLifecycleStatus(
      chainCredential?.status,
      credential.expirationDate,
      replaced,
      now,
    );
    const issuerDid =
      typeof credential.issuer === 'string' ? credential.issuer : credential.issuer.id;
    const issuerName =
      typeof credential.issuer === 'string' ? 'Unavailable' : credential.issuer.name;
    const response: CompanyIdentityResponse = {
      identity: {
        applicationReference: credential.credentialSubject.applicationReference,
        associatedWallet: credential.credentialSubject.walletAddress,
        chainId: this.dependencies.chainId,
        companyName: credential.credentialSubject.companyName,
        companyRegistrationNumber: credential.credentialSubject.companyRegistrationNumber,
        registrationCountry: credential.credentialSubject.registrationCountry,
        businessAddress: credential.credentialSubject.businessAddress,
        ecosystemId: credential.credentialSubject.ecosystemId,
        credentialHash: stakeholder.credentialHash,
        credentialId: credential.id,
        encryptedCredentialCid: stakeholder.credentialCid,
        expiresAt: credential.expirationDate,
        issuerDid,
        issuerName,
        issuedAt: credential.issuanceDate,
        lifecycleStatus,
        registryCredentialId: credentialState.credentialId,
        registryReferences: gateway.getRegistryReferences?.() ?? {
          credentialRegistry: '',
          stakeholderRegistry: '',
        },
        role: credential.credentialSubject.role,
        subjectDid: credential.credentialSubject.id,
        updatedAt: new Date(stakeholder.updatedAt * 1_000).toISOString(),
      },
    };
    if (!performVerification) return response;

    const agent = await this.dependencies.agentProvider();
    const authorityDid = await this.authorityDid(agent);
    const local = await verifyCompanyRoleCredential(
      agent,
      credential,
      session.address,
      authorityDid,
      now,
    );
    const computedHash = local.credentialHash ? `0x${local.credentialHash}` : undefined;
    const expectedRole = roleFromContractForIdentity(stakeholder.role);
    const checks: CompanyIdentityCheck[] = [
      identityCheck(
        'Credential structure and type',
        !local.reasons.includes('MALFORMED_CREDENTIAL'),
        'Supported Company Role Credential structure.',
      ),
      identityCheck(
        'Cryptographic signature',
        !local.reasons.includes('INVALID_SIGNATURE'),
        'Veramo verified the signed JWT proof.',
      ),
      identityCheck(
        'Trusted issuer',
        !local.reasons.includes('UNTRUSTED_ISSUER'),
        'Issuer matches the configured TraceChain authority.',
      ),
      identityCheck(
        'Wallet and subject binding',
        !local.reasons.includes('WRONG_WALLET') &&
          getAddress(credential.credentialSubject.walletAddress) === getAddress(session.address),
        'Credential subject is bound to the authenticated SIWE wallet.',
      ),
      identityCheck(
        'Approved role consistency',
        expectedRole !== undefined && credential.credentialSubject.role === expectedRole,
        expectedRole
          ? 'Signed role matches the stakeholder registry role.'
          : 'The stakeholder no longer has an active assigned role.',
      ),
      identityCheck(
        'Issue and expiry validity',
        !local.reasons.includes('EXPIRED') && !local.reasons.includes('NOT_YET_VALID'),
        'Credential dates are currently valid.',
      ),
      identityCheck(
        'Deterministic hash',
        computedHash?.toLowerCase() === stakeholder.credentialHash.toLowerCase() &&
          chainCredential?.credentialHash.toLowerCase() ===
            stakeholder.credentialHash.toLowerCase(),
        'Signed credential hash matches both registries.',
      ),
      identityCheck(
        'Registry subject and issuer binding',
        Boolean(chainCredential) &&
          chainCredential?.credentialType === CredentialTypeCode.COMPANY_ROLE &&
          getAddress(chainCredential.subject) === getAddress(session.address) &&
          getAddress(chainCredential.issuer) === getAddress(administrator) &&
          chainCredential.encryptedCid === stakeholder.credentialCid,
        'CredentialRegistry subject, issuer, type, and encrypted reference match the stakeholder record.',
      ),
      identityCheck(
        'Credential lifecycle',
        lifecycleStatus === 'ACTIVE',
        `Current lifecycle status: ${lifecycleStatus}.`,
      ),
      identityCheck(
        'Current stakeholder authorization',
        session.onChainAuthorization?.status === 'AUTHORIZED',
        `Registry authorization status: ${session.onChainAuthorization?.status ?? 'UNAVAILABLE'}.`,
      ),
    ];
    response.verification = {
      checks,
      outcome: checks.every((check) => check.status === 'PASSED')
        ? 'CHECKS_PASSED'
        : 'CHECKS_FAILED',
      verifiedAt: now.toISOString(),
    };
    return response;
  }

  async prepareAdministratorCredentialOnChain(sessionId: string | undefined) {
    const session = await this.dependencies.authService.requireSession(sessionId);
    if (
      session.onChainAuthorization?.status !== 'AUTHORIZED' ||
      session.onChainAuthorization.role !== CompanyRole.SYSTEM_ADMIN
    ) {
      throw new SsiApiError(
        'ADMIN_AUTHORIZATION_REQUIRED',
        'System Admin authorization is required to connect the Admin credential on-chain.',
        403,
      );
    }
    const gateway = this.dependencies.blockchainGateway;
    const repository = this.dependencies.issuanceRepository;
    const contentStore = this.dependencies.credentialContentStore;
    if (!gateway || !repository || !contentStore || !this.dependencies.chainId) {
      throw new SsiApiError(
        'ISSUANCE_UNAVAILABLE',
        'Credential storage or blockchain configuration is unavailable.',
        503,
      );
    }
    const administrator = getAddress(await gateway.getAdministrator());
    if (administrator !== getAddress(session.address)) {
      throw new SsiApiError(
        'ADMIN_WALLET_MISMATCH',
        'The authenticated wallet is not the deployed contract administrator.',
        403,
      );
    }
    const agent = await this.dependencies.agentProvider();
    const authorityDid = await this.authorityDid(agent);
    const match = await findStoredCompanyRoleCredential(agent, {
      authorityDid,
      companyId: 'TRACECHAIN_AUTHORITY',
      role: CompanyRole.SYSTEM_ADMIN,
      walletAddress: administrator,
      now: this.clock(),
    });
    if (!match) {
      throw new SsiApiError(
        'ADMIN_CREDENTIAL_UNAVAILABLE',
        'Run npm run ssi:bootstrap-admin before connecting the Admin credential on-chain.',
        409,
      );
    }
    const credentialId = id(match.credential.id);
    const credentialHash = `0x${match.credentialHash}`;
    const expiresAt = Math.floor(new Date(match.credential.expirationDate).getTime() / 1_000);
    let record = await repository.find(`0x${'0'.repeat(64)}`);
    if (!record) {
      const stored = await contentStore.encryptAndStore(
        serializeCompanyRoleCredential(match.credential),
        credentialId,
      );
      record = {
        applicantWallet: administrator,
        applicationId: `0x${'0'.repeat(64)}`,
        companyName: match.credential.credentialSubject.companyName,
        companyRegistrationNumber: match.credential.credentialSubject.companyRegistrationNumber,
        registrationCountry: match.credential.credentialSubject.registrationCountry,
        credentialHash,
        credentialId,
        encryptedCredentialCid: stored.cid,
        ...(contentStore.retrieveAndDecrypt ? {} : { encryptedPayload: stored.payload }),
        expiresAt,
        issuedAt: match.credential.issuanceDate,
        role: CompanyRole.SYSTEM_ADMIN,
      };
      await repository.save(record);
    } else if (
      record.credentialId !== credentialId ||
      record.credentialHash.toLowerCase() !== credentialHash.toLowerCase() ||
      getAddress(record.applicantWallet) !== administrator
    ) {
      throw new SsiApiError(
        'ISSUANCE_CONFLICT',
        'The persisted Admin credential does not match the active bootstrap credential.',
        409,
      );
    }

    const [credentialState, stakeholder] = await Promise.all([
      gateway.getCredentialState(record.credentialHash),
      gateway.getStakeholder(administrator),
    ]);
    if (credentialState.status !== CredentialStatusCode.NONE) {
      const chainCredential = await gateway.getCredential(credentialState.credentialId);
      if (
        chainCredential.credentialType !== CredentialTypeCode.COMPANY_ROLE ||
        getAddress(chainCredential.issuer) !== administrator ||
        getAddress(chainCredential.subject) !== administrator ||
        chainCredential.credentialHash.toLowerCase() !== record.credentialHash.toLowerCase() ||
        chainCredential.encryptedCid !== record.encryptedCredentialCid ||
        chainCredential.expiresAt !== record.expiresAt
      ) {
        throw new SsiApiError(
          'ON_CHAIN_CREDENTIAL_MISMATCH',
          'The existing on-chain Admin credential record does not match the verified credential.',
          409,
        );
      }
    }
    const registrationTransaction =
      credentialState.status === CredentialStatusCode.NONE
        ? gateway.prepareCredentialRegistration({
            credentialHash: record.credentialHash,
            credentialId: record.credentialId,
            credentialReference: record.encryptedCredentialCid,
            expiresAt: record.expiresAt,
            subject: administrator,
          })
        : undefined;
    const referenceMatches =
      stakeholder.credentialHash.toLowerCase() === record.credentialHash.toLowerCase() &&
      stakeholder.credentialCid === record.encryptedCredentialCid &&
      stakeholder.credentialExpiresAt === record.expiresAt;
    return {
      credentialId: record.credentialId,
      credentialRegistrationTransaction: registrationTransaction,
      credentialReferenceTransaction: referenceMatches
        ? undefined
        : gateway.prepareCredentialReference({
            account: administrator,
            credentialHash: record.credentialHash,
            credentialReference: record.encryptedCredentialCid,
            expiresAt: record.expiresAt,
          }),
      state: !registrationTransaction && referenceMatches ? 'ACTIVE' : 'TRANSACTIONS_REQUIRED',
    };
  }

  async issueCredentialForApplication(
    sessionId: string | undefined,
    input: {
      applicationId: string;
      approvedRole: number;
      companyName: string;
      companyRegistrationNumber: string;
      registrationCountry?: string;
      expirationDate: Date;
    },
  ) {
    const session = await this.dependencies.authService.requireSession(sessionId);
    const verification = session.onChainAuthorization;
    if (verification?.status !== 'AUTHORIZED' || verification.role !== CompanyRole.SYSTEM_ADMIN) {
      throw new SsiApiError(
        'ADMIN_AUTHORIZATION_REQUIRED',
        'System Admin authorization is required to issue a Company Role Credential.',
        403,
      );
    }
    const gateway = this.dependencies.blockchainGateway;
    const repository = this.dependencies.issuanceRepository;
    const contentStore = this.dependencies.credentialContentStore;
    if (
      !gateway ||
      !contentStore ||
      !this.dependencies.chainId ||
      (!contentStore.retrieveEnvelope && !repository)
    ) {
      throw new SsiApiError(
        'ISSUANCE_UNAVAILABLE',
        'Credential issuance storage or blockchain configuration is unavailable.',
        503,
      );
    }

    const administrator = getAddress(await gateway.getAdministrator());
    if (administrator !== getAddress(session.address)) {
      throw new SsiApiError(
        'ADMIN_WALLET_MISMATCH',
        'The authenticated wallet is not the deployed contract administrator.',
        403,
      );
    }
    const application = await gateway.getApplicationForIssuance(input.applicationId);
    if (input.approvedRole !== application.requestedRole) {
      throw new SsiApiError(
        'APPROVED_ROLE_MISMATCH',
        'The approved role must match the role requested in the on-chain application.',
        409,
      );
    }
    const role = roleFromContract(application.requestedRole);
    const signedProfile = await this.dependencies.applicationProfile?.(input.applicationId);
    if (
      signedProfile &&
      (signedProfile.companyName !== input.companyName ||
        signedProfile.companyRegistrationNumber !== input.companyRegistrationNumber ||
        (signedProfile.registrationCountry !== undefined &&
          signedProfile.registrationCountry !== input.registrationCountry))
    )
      throw new SsiApiError(
        'APPLICATION_PROFILE_MISMATCH',
        'Credential details must match the applicant-signed encrypted application manifest.',
        409,
      );
    const companyName = signedProfile?.companyName ?? input.companyName;
    const companyRegistrationNumber =
      signedProfile?.companyRegistrationNumber ?? input.companyRegistrationNumber;
    const registrationCountry = signedProfile?.registrationCountry ?? input.registrationCountry;
    const agent = await this.dependencies.agentProvider();
    const authorityDid = await this.authorityDid(agent);
    if (application.status === 3) {
      // Approval is on chain, so only the anchored credential can be resumed.
      const load = async () =>
        this.anchoredIssuance(
          input.applicationId,
          application,
          await gateway.getStakeholder!(application.applicant),
        );
      const record = await load().catch((error: unknown) => {
        if (error instanceof SsiApiError) throw error;
        throw new SsiApiError(
          'ISSUANCE_STATUS_UNAVAILABLE',
          'The approved credential could not be loaded. Nothing was changed. Retry shortly.',
          503,
        );
      });
      const credential = companyRoleCredentialSchema.parse(
        JSON.parse(
          record.encryptedPayload
            ? await contentStore.decrypt(record.encryptedPayload)
            : await contentStore.retrieveAndDecrypt!(record.encryptedCredentialCid),
        ),
      );
      await this.verifyIssuedCredential(
        agent,
        credential,
        application.applicant,
        authorityDid,
        record.credentialHash,
      );
      const signed = credential.credentialSubject;
      const credentialExpiresAt = Math.floor(new Date(credential.expirationDate).getTime() / 1_000);
      if (
        signed.companyName !== companyName ||
        signed.companyRegistrationNumber !== companyRegistrationNumber ||
        credentialExpiresAt !== Math.floor(input.expirationDate.getTime() / 1_000) ||
        signed.registrationCountry !== registrationCountry ||
        // Only version 3 signs these.
        (signed.businessAddress && signed.businessAddress !== signedProfile?.businessAddress) ||
        (signed.ecosystemId && signed.ecosystemId !== this.ecosystemId())
      )
        throw new SsiApiError(
          'ISSUANCE_CONFLICT',
          'These details differ from the approved credential. Refresh the application and use the recorded values.',
          409,
        );
      return this.issuanceResponse(record, credential, application.status, gateway);
    }
    if (application.status !== 1) {
      throw new SsiApiError(
        'APPLICATION_NOT_PENDING',
        'Only a pending application can start credential issuance.',
        409,
      );
    }

    if (!registrationCountry)
      throw new SsiApiError(
        'REGISTRATION_COUNTRY_REQUIRED',
        'Select and verify the company registration country before issuing a new credential.',
        400,
      );
    // Fail closed rather than silently issuing an older version without these signed claims.
    const businessAddress = signedProfile?.businessAddress;
    if (!businessAddress)
      throw new SsiApiError(
        'BUSINESS_ADDRESS_REQUIRED',
        'This application has no verified business address. The company must submit a new application.',
        409,
      );
    const ecosystemId = this.ecosystemId();
    const issued = await issueCompanyRoleCredential(agent, {
      // New issuance is version 3; existing workflows above keep their original version.
      businessAddress,
      ecosystemId,
      applicationReference: input.applicationId,
      companyId: `urn:tracechain:company:${companyRegistrationNumber}`,
      companyName,
      companyRegistrationNumber,
      registrationCountry,
      expirationDate: input.expirationDate,
      issuanceDate: this.clock(),
      issuerDid: authorityDid,
      issuerOperatorChainId: this.dependencies.chainId,
      issuerOperatorWallet: administrator,
      role,
      subjectDid: walletAddressToDid(application.applicant),
      walletAddress: application.applicant,
    });
    await this.verifyIssuedCredential(
      agent,
      issued.credential,
      application.applicant,
      authorityDid,
      issued.credentialHash,
    );
    const credentialHash = `0x${issued.credentialHash}`;
    const credentialId = id(issued.credential.id);
    const expiresAt = Math.floor(input.expirationDate.getTime() / 1_000);
    const stored = await contentStore.encryptAndStore(
      serializeCompanyRoleCredential(issued.credential),
      credentialId,
    );
    const record: CompanyRoleIssuanceRecord = {
      applicantWallet: application.applicant,
      applicationId: input.applicationId,
      companyName,
      companyRegistrationNumber,
      registrationCountry,
      // The address stays inside the encrypted payload; this journal is plaintext JSON.
      ecosystemId,
      credentialHash,
      credentialId,
      encryptedCredentialCid: stored.cid,
      encryptedPayload: stored.payload,
      expiresAt,
      issuedAt: issued.credential.issuanceDate,
      role,
    };
    // Not journalled: the approval may be cancelled. A later retry reads the chain CID.
    return this.issuanceResponse(record, issued.credential, application.status, gateway);
  }

  async applicationCredentialStatus(sessionId: string | undefined, applicationId: string) {
    const session = await this.dependencies.authService.requireSession(sessionId);
    if (
      session.onChainAuthorization?.status !== 'AUTHORIZED' ||
      session.onChainAuthorization.role !== CompanyRole.SYSTEM_ADMIN
    )
      throw new SsiApiError(
        'ADMIN_AUTHORIZATION_REQUIRED',
        'System Admin authorization is required.',
        403,
      );
    const gateway = this.dependencies.blockchainGateway;
    const repository = this.dependencies.issuanceRepository;
    if (!gateway || (!this.dependencies.credentialContentStore?.retrieveEnvelope && !repository))
      throw new SsiApiError(
        'ISSUANCE_UNAVAILABLE',
        'Credential status is unavailable. Retry the check.',
        503,
      );
    try {
      if (getAddress(await gateway.getAdministrator()) !== getAddress(session.address))
        throw new SsiApiError(
          'ADMIN_WALLET_MISMATCH',
          'Use the current administrator wallet.',
          403,
        );
      const application = await gateway.getApplicationForIssuance(applicationId);
      // Anything journalled before approval was never anchored, so it fixes no values.
      if (application.status !== 3) return { state: 'NOT_APPROVED' as const };
      const stakeholder = await gateway.getStakeholder(application.applicant);
      const hash = stakeholder.credentialHash;
      if (/^0x0{64}$/i.test(hash)) throw new Error('Original credential reference unavailable');
      const state = await gateway.getCredentialState(hash);
      const expirationDate = new Date(stakeholder.credentialExpiresAt * 1000).toISOString();
      if (stakeholder.status !== 1 || stakeholder.role !== application.requestedRole)
        return { state: 'INACTIVE' as const, expirationDate };
      if (state.status === CredentialStatusCode.NONE && /^0x0{64}$/i.test(state.credentialId)) {
        // Registration can only resume the approved credential, never mint a replacement.
        if (stakeholder.credentialExpiresAt * 1000 <= this.clock().getTime())
          return { state: 'INACTIVE' as const, expirationDate };
        await this.anchoredIssuance(applicationId, application, stakeholder);
        return { state: 'REGISTRATION_PENDING' as const, expirationDate };
      }
      const credential = await gateway.getCredential(state.credentialId);
      if (
        credential.credentialType !== CredentialTypeCode.COMPANY_ROLE ||
        getAddress(credential.subject) !== getAddress(application.applicant) ||
        credential.credentialHash.toLowerCase() !== hash.toLowerCase() ||
        credential.encryptedCid !== stakeholder.credentialCid ||
        credential.expiresAt !== stakeholder.credentialExpiresAt
      )
        throw new Error('Credential registration binding mismatch');
      if (
        state.status !== CredentialStatusCode.ACTIVE ||
        credential.expiresAt * 1000 <= this.clock().getTime()
      )
        return { state: 'INACTIVE' as const, expirationDate };
      const record = await this.anchoredIssuance(applicationId, application, stakeholder);
      if (record.credentialId.toLowerCase() !== state.credentialId.toLowerCase())
        throw new Error('Credential registration binding mismatch');
      return {
        state: 'ACTIVE' as const,
        expirationDate,
      };
    } catch (cause) {
      if (cause instanceof SsiApiError && cause.status === 403) throw cause;
      throw new SsiApiError(
        'ISSUANCE_STATUS_UNAVAILABLE',
        'Credential status could not be checked. Retry before activating.',
        503,
      );
    }
  }

  /** The approved credential is identified by the chain CID and verified before reuse. */
  private async anchoredIssuance(
    applicationId: string,
    application: { applicant: string; requestedRole: number },
    stakeholder: { credentialHash: string; credentialCid: string; credentialExpiresAt: number },
  ) {
    const store = this.dependencies.credentialContentStore;
    const role = roleFromContract(application.requestedRole);
    const hash = stakeholder.credentialHash;
    if (!store?.retrieveEnvelope) {
      throw new Error('Credential content unavailable');
    }
    const payload = await store.retrieveEnvelope(stakeholder.credentialCid);
    const credential = companyRoleCredentialSchema.parse(JSON.parse(await store.decrypt(payload)));
    const subject = credential.credentialSubject;
    if (
      subject.applicationReference.toLowerCase() !== applicationId.toLowerCase() ||
      subject.role !== role ||
      Math.floor(Date.parse(credential.expirationDate) / 1000) !== stakeholder.credentialExpiresAt
    )
      throw new Error('Application binding mismatch');
    const agent = await this.dependencies.agentProvider();
    await this.verifyIssuedCredential(
      agent,
      credential,
      application.applicant,
      await this.authorityDid(agent),
      hash,
    );
    const record: CompanyRoleIssuanceRecord = {
      applicantWallet: application.applicant,
      applicationId,
      companyName: subject.companyName,
      companyRegistrationNumber: subject.companyRegistrationNumber,
      registrationCountry: subject.registrationCountry,
      ecosystemId: subject.ecosystemId,
      credentialHash: `0x${hash.replace(/^0x/, '')}`,
      credentialId: id(credential.id),
      encryptedCredentialCid: stakeholder.credentialCid,
      encryptedPayload: payload,
      expiresAt: stakeholder.credentialExpiresAt,
      issuedAt: credential.issuanceDate,
      role,
    };
    return record;
  }

  private ecosystemId() {
    try {
      const value = this.dependencies.ecosystemId?.();
      if (value) return value;
    } catch {
      // Reported below without echoing configuration details.
    }
    throw new SsiApiError(
      'ECOSYSTEM_NOT_CONFIGURED',
      'Set TRACECHAIN_ECOSYSTEM_ID and TRACECHAIN_ECOSYSTEM_NAME, restart the API, then retry.',
      503,
    );
  }

  private async issuanceResponse(
    record: CompanyRoleIssuanceRecord,
    credential: ReturnType<typeof companyRoleCredentialSchema.parse>,
    applicationStatus: number,
    gateway: BlockchainGateway,
  ) {
    let credentialState;
    try {
      credentialState = await gateway.getCredentialState(record.credentialHash);
    } catch {
      throw new SsiApiError(
        'ISSUANCE_REGISTRY_UNAVAILABLE',
        'The Credential Registry could not be read, so no transaction was prepared. Check the Credential Registry address and RPC, restart the API if its configuration changed, then retry.',
        503,
      );
    }
    const approvalPending = applicationStatus === 1;
    const registrationPending = credentialState.status === CredentialStatusCode.NONE;
    return {
      applicationStatus,
      approvalTransaction: approvalPending
        ? gateway.prepareApplicationApproval({
            applicationId: record.applicationId,
            credentialHash: record.credentialHash,
            credentialReference: record.encryptedCredentialCid,
            expiresAt: record.expiresAt,
          })
        : undefined,
      credential,
      credentialId: record.credentialId,
      credentialRegistrationTransaction: registrationPending
        ? gateway.prepareCredentialRegistration({
            credentialHash: record.credentialHash,
            credentialId: record.credentialId,
            credentialReference: record.encryptedCredentialCid,
            expiresAt: record.expiresAt,
            subject: record.applicantWallet,
          })
        : undefined,
      encryptedCredentialCid: record.encryptedCredentialCid,
      issuanceState:
        applicationStatus === 3 && credentialState.status === CredentialStatusCode.ACTIVE
          ? 'CREDENTIAL_ACTIVE'
          : applicationStatus === 3
            ? 'CREDENTIAL_REGISTRATION_PENDING'
            : 'APPLICATION_PENDING',
    };
  }

  private async verifyIssuedCredential(
    agent: TraceChainAgent,
    credential: unknown,
    applicantWallet: string,
    authorityDid: string,
    expectedHash: string,
  ) {
    const result = await verifyCompanyRoleCredential(
      agent,
      credential,
      applicantWallet,
      authorityDid,
      this.clock(),
    );
    if (!result.verified || result.credentialHash !== expectedHash.replace(/^0x/, '')) {
      throw new SsiApiError(
        'ISSUED_CREDENTIAL_INVALID',
        'The generated credential failed cryptographic verification.',
        500,
      );
    }
  }

  async verifyCredential(
    sessionId: string | undefined,
    credential: unknown,
  ): Promise<CompanyRoleVerificationApiResponse> {
    const session = await this.dependencies.authService.requireSession(sessionId);
    const agent = await this.dependencies.agentProvider();
    const authorityDidAlias =
      typeof this.dependencies.authorityDidAlias === 'function'
        ? this.dependencies.authorityDidAlias()
        : this.dependencies.authorityDidAlias;

    const authorityDid = await this.authorityDid(agent, authorityDidAlias);

    const verifiedAt = this.clock();
    const result = await verifyCompanyRoleCredential(
      agent,
      credential,
      session.address,
      authorityDid,
      verifiedAt,
    );
    const expirationStatus = expirationStatusFrom(result.reasons);

    if (
      !result.verified ||
      !result.credentialHash ||
      !result.credentialId ||
      !result.issuerDid ||
      !result.subjectDid ||
      !result.role
    ) {
      return {
        authorizationReady: false,
        credentialId: result.credentialId,
        expirationStatus,
        locallyVerified: false,
        onChainStatusChecked: false,
        reasons: result.reasons,
        verified: false,
      };
    }

    let authorizationReady = false;
    let onChainStatusChecked = false;
    if (this.dependencies.blockchainAuthorization) {
      try {
        authorizationReady = await this.dependencies.blockchainAuthorization.authorize({
          credentialHash: result.credentialHash,
          role: result.role,
          walletAddress: session.address,
        });
        onChainStatusChecked = true;
      } catch (error) {
        if (error instanceof BlockchainAuthorizationUnavailableError) {
          throw new SsiApiError(
            'BLOCKCHAIN_AUTHORIZATION_UNAVAILABLE',
            'The blockchain authorization service is unavailable. Check the RPC URL and deployed contract address.',
            503,
          );
        }
        throw error;
      }
    }

    const summary: CredentialVerificationSummary = {
      authorizationReady,
      credentialHash: result.credentialHash,
      credentialId: result.credentialId,
      issuerDid: result.issuerDid,
      locallyVerified: true,
      onChainStatusChecked,
      role: result.role,
      subjectDid: result.subjectDid,
      verifiedAt,
    };
    const updatedSession = await this.dependencies.authService.setCredentialVerification(
      session.id,
      summary,
    );

    return {
      authorizationReady,
      credentialId: result.credentialId,
      expirationStatus: 'VALID',
      locallyVerified: true,
      onChainStatusChecked,
      reasons: [],
      role: result.role,
      session: updatedSession,
      verified: true,
    };
  }

  private async authorityDid(agent: TraceChainAgent, alias?: string) {
    const authorityDidAlias =
      alias ??
      (typeof this.dependencies.authorityDidAlias === 'function'
        ? this.dependencies.authorityDidAlias()
        : this.dependencies.authorityDidAlias);
    try {
      return (await agent.didManagerGetByAlias({ alias: authorityDidAlias })).did;
    } catch {
      throw new SsiApiError(
        'AUTHORITY_DID_UNAVAILABLE',
        'The TraceChain authority identity is not configured.',
        503,
      );
    }
  }
}

function roleFromContract(role: number) {
  const roles: Partial<Record<number, CompanyRole>> = {
    2: CompanyRole.SUPPLIER,
    3: CompanyRole.MANUFACTURER,
    4: CompanyRole.DISTRIBUTOR,
    5: CompanyRole.RETAILER,
  };
  const resolved = roles[role];
  if (!resolved)
    throw new SsiApiError('UNSUPPORTED_ROLE', 'The requested company role is invalid.', 409);
  return resolved;
}

function roleFromContractForIdentity(role: number) {
  const roles: Partial<Record<number, CompanyRole>> = {
    1: CompanyRole.SYSTEM_ADMIN,
    2: CompanyRole.SUPPLIER,
    3: CompanyRole.MANUFACTURER,
    4: CompanyRole.DISTRIBUTOR,
    5: CompanyRole.RETAILER,
  };
  return roles[role];
}

function identityCheck(label: string, passed: boolean, detail: string): CompanyIdentityCheck {
  return { detail, label, status: passed ? 'PASSED' : 'FAILED' };
}

export function resolveLifecycleStatus(
  status: number | undefined,
  expirationDate: string,
  replaced: boolean,
  now: Date,
): CompanyIdentityResponse['identity']['lifecycleStatus'] {
  if (replaced) return 'REPLACED';
  if (status === CredentialStatusCode.SUSPENDED) return 'SUSPENDED';
  if (status === CredentialStatusCode.REVOKED) return 'REVOKED';
  if (new Date(expirationDate).getTime() <= now.getTime()) return 'EXPIRED';
  return status === CredentialStatusCode.ACTIVE ? 'ACTIVE' : 'UNKNOWN';
}

function expirationStatusFrom(reasons: readonly string[]): CredentialExpirationStatus {
  if (reasons.includes('EXPIRED')) return 'EXPIRED';
  if (reasons.includes('NOT_YET_VALID')) return 'NOT_YET_VALID';
  return reasons.length === 0 ? 'VALID' : 'UNKNOWN';
}

/** Existing on-disk issuer only. Never creates a replacement authority on request. */
export function createDefaultTraceChainAgentProvider() {
  let agentPromise: Promise<TraceChainAgent> | undefined;
  return {
    agentProvider: () =>
      (agentPromise ??= openExistingIssuer()
        .then((runtime) => runtime.agent)
        .catch((error: unknown) => {
          agentPromise = undefined;
          throw error;
        })),
    authorityDidAlias: () => loadTraceChainSsiEnvironment().authorityDidAlias,
  };
}
