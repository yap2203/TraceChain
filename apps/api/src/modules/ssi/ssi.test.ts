import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CompanyRole } from '@tracechain/shared';
import {
  createOrGetAuthorityDid,
  createTraceChainAgent,
  hashCompanyRoleCredential,
  issueCompanyRoleCredential,
  walletAddressToDid,
  type CompanyRoleCredential,
  type TraceChainAgent,
} from '@tracechain/ssi';
import type { DIDResolver } from 'did-resolver';
import { computeAddress, getAddress, isAddress, Wallet } from 'ethers';
import request from 'supertest';
import { SiweMessage } from 'siwe';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IpfsEncryptedCredentialStore } from './encrypted-credential.store.js';

import { createApp } from '../../app.js';
import { InMemoryNonceRepository, InMemorySessionRepository } from '../auth/auth.repository.js';
import { AuthService } from '../auth/auth.service.js';
import type { BlockchainGateway } from '../blockchain/blockchain-gateway.service.js';
import type {
  CredentialContentStore,
  EncryptedCredentialPayload,
} from './encrypted-credential.store.js';
import {
  JsonCompanyRoleIssuanceRepository,
  type CompanyRoleIssuanceRecord,
  type CompanyRoleIssuanceRepository,
} from './issuance.repository.js';
import { CompanyRoleSsiService, resolveLifecycleStatus } from './ssi.service.js';

const DOMAIN = 'localhost:5173';
const URI = 'http://localhost:5173';
const CHAIN_ID = 11_155_111;
const AUTHORITY_ALIAS = 'api-test-authority';
const NOW = new Date('2026-10-26T08:00:00.000Z');

const localEthrResolver: DIDResolver = async (did, parsed) => {
  const identifier = parsed.id.split(':').at(-1) ?? parsed.id;
  const address = isAddress(identifier) ? getAddress(identifier) : computeAddress(identifier);
  const methodId = `${did}#controller`;
  const controllerKeyId = `${did}#controllerKey`;
  const hasEmbeddedPublicKey = !isAddress(identifier);
  return {
    didDocument: {
      '@context': ['https://www.w3.org/ns/did/v1'],
      assertionMethod: hasEmbeddedPublicKey ? [methodId, controllerKeyId] : [methodId],
      authentication: hasEmbeddedPublicKey ? [methodId, controllerKeyId] : [methodId],
      id: did,
      verificationMethod: [
        {
          blockchainAccountId: `eip155:${CHAIN_ID}:${address}`,
          controller: did,
          id: methodId,
          type: 'EcdsaSecp256k1RecoveryMethod2020',
        },
        ...(hasEmbeddedPublicKey
          ? [
              {
                controller: did,
                id: controllerKeyId,
                publicKeyHex: identifier.slice(2),
                type: 'EcdsaSecp256k1VerificationKey2019',
              },
            ]
          : []),
      ],
    },
    didDocumentMetadata: {},
    didResolutionMetadata: { contentType: 'application/did+ld+json' },
  };
};

describe('Company Role Credential presentation API', () => {
  it('does not expose backend-key export or restore checks over HTTP', async () => {
    for (const body of [
      { password: 'test-only-backup-password' },
      { password: 'test-only-backup-password', backup: {} },
    ]) {
      await request(app).post('/api/ssi/storage-key-backup').send(body).expect(404);
    }
  });
  let agent: TraceChainAgent;
  let app: ReturnType<typeof createApp>;
  let authorityDid: string;
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'tracechain-ssi-api-'));
    agent = await createTraceChainAgent({
      chainId: CHAIN_ID,
      kmsSecretKey: 'b'.repeat(64),
      networkName: 'sepolia',
      privateKeyStorePath: join(directory, 'private.json'),
      publicStorePath: join(directory, 'public.json'),
      resolverOverrides: { ethr: localEthrResolver },
      rpcUrl: 'https://example.invalid',
    });
    authorityDid = (await createOrGetAuthorityDid(agent, AUTHORITY_ALIAS)).identifier.did;
  });

  beforeEach(() => {
    const authService = new AuthService({
      clock: () => new Date(NOW),
      configuration: {
        chainId: CHAIN_ID,
        domain: DOMAIN,
        nonceTtlMs: 300_000,
        sessionTtlMs: 28_800_000,
        uri: URI,
      },
      nonceRepository: new InMemoryNonceRepository(),
      sessionRepository: new InMemorySessionRepository(),
    });
    app = createApp({
      authService,
      ssi: {
        agentProvider: async () => agent,
        authorityDidAlias: AUTHORITY_ALIAS,
        clock: () => new Date(NOW),
      },
    });
  });

  afterAll(async () => {
    await rm(directory, { force: true, recursive: true });
  });

  it('distinguishes suspended, revoked, expired, and replaced lifecycle states', () => {
    const future = new Date(NOW.getTime() + 86_400_000).toISOString();
    const past = new Date(NOW.getTime() - 1).toISOString();
    expect(resolveLifecycleStatus(2, future, false, NOW)).toBe('SUSPENDED');
    expect(resolveLifecycleStatus(3, future, false, NOW)).toBe('REVOKED');
    expect(resolveLifecycleStatus(1, past, false, NOW)).toBe('EXPIRED');
    expect(resolveLifecycleStatus(1, future, true, NOW)).toBe('REPLACED');
  });

  async function authenticate(client: ReturnType<typeof request.agent>, wallet: Wallet) {
    const challenge = await client
      .post('/api/auth/nonce')
      .send({ address: wallet.address })
      .expect(201);
    const message = new SiweMessage({
      address: wallet.address,
      chainId: CHAIN_ID,
      domain: DOMAIN,
      expirationTime: challenge.body.expiresAt,
      issuedAt: NOW.toISOString(),
      nonce: challenge.body.nonce,
      statement: 'Sign in to TraceChain. This proves wallet ownership only.',
      uri: URI,
      version: '1',
    }).prepareMessage();
    await client
      .post('/api/auth/verify')
      .send({ message, signature: await wallet.signMessage(message) })
      .expect(200);
  }

  async function credentialFor(
    wallet: Wallet,
    overrides: { expirationDate?: Date; issuerDid?: string; role?: CompanyRole } = {},
  ) {
    return (
      await issueCompanyRoleCredential(agent, {
        applicationReference: `0x${'1'.repeat(64)}`,
        companyId: 'COMPANY-API-TEST',
        companyName: 'API Test Company',
        companyRegistrationNumber: 'COMPANY-API-TEST',
        approvedRole: 2,
        expirationDate: overrides.expirationDate ?? new Date(NOW.getTime() + 86_400_000),
        issuanceDate: NOW,
        issuerDid: overrides.issuerDid ?? authorityDid,
        issuerOperatorChainId: CHAIN_ID,
        issuerOperatorWallet: wallet.address,
        role: overrides.role ?? CompanyRole.SYSTEM_ADMIN,
        subjectDid: walletAddressToDid(wallet.address),
        walletAddress: wallet.address,
      })
    ).credential;
  }

  it('requires a SIWE session', async () => {
    const response = await request(app)
      .post('/api/ssi/company-role/verify')
      .send({ credential: {} });
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('AUTHENTICATION_REQUIRED');
  });

  it('requires blockchain-authorized System Admin access for credential issuance', async () => {
    const client = request.agent(app);
    const wallet = Wallet.createRandom();
    await authenticate(client, wallet);
    const response = await client.post('/api/ssi/company-role/issue').send({
      applicationId: `0x${'11'.repeat(32)}`,
      companyName: 'Test Company',
      companyRegistrationNumber: 'COMPANY-TEST',
      approvedRole: 2,
      expirationDate: new Date('2030-01-01T00:00:00.000Z').toISOString(),
    });
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('ADMIN_AUTHORIZATION_REQUIRED');
  });

  it('resumes a verified credential from its approved chain CID across partial completion and restart', async () => {
    const administrator = Wallet.createRandom();
    const applicant = Wallet.createRandom();
    const applicationId = `0x${'34'.repeat(32)}`;
    let applicationStatus = 1;
    let credentialStatus = 0;
    let encryptedSerialized = '';
    let pinCount = 0;
    const journalPath = join(directory, 'company-role.json');
    const repository = new JsonCompanyRoleIssuanceRepository(journalPath);
    const payload: EncryptedCredentialPayload = {
      algorithm: 'aes-256-gcm',
      authTag: 'tag',
      ciphertext: 'ciphertext',
      iv: 'iv',
      version: 1,
    };
    const contentStore: CredentialContentStore = {
      decrypt: async () => encryptedSerialized,
      encryptAndStore: async (serialized) => {
        pinCount += 1;
        encryptedSerialized = serialized;
        return { cid: 'bafy-company-role-test', payload };
      },
    };
    const prepared = {
      chainId: CHAIN_ID,
      data: '0x1234',
      to: administrator.address,
      value: '0x0' as const,
    };
    const gateway: BlockchainGateway = {
      getAdministrator: async () => administrator.address,
      getApplicationForIssuance: async () => ({
        applicant: applicant.address,
        requestedRole: 2,
        status: applicationStatus,
      }),
      getCredentialState: async () => ({
        credentialId: credentialStatus ? `0x${'56'.repeat(32)}` : `0x${'0'.repeat(64)}`,
        status: credentialStatus,
      }),
      listApplications: async () => [],
      prepareApplication: () => prepared,
      prepareApplicationApproval: () => prepared,
      prepareCredentialRegistration: () => prepared,
      prepareRejection: () => prepared,
    };
    const fakeAuthService = {
      requireSession: async () => ({
        address: administrator.address,
        onChainAuthorization: {
          checkedAt: NOW,
          role: CompanyRole.SYSTEM_ADMIN,
          status: 'AUTHORIZED',
        },
        credentialVerification: {
          authorizationReady: true,
          role: CompanyRole.SYSTEM_ADMIN,
        },
        id: 'admin-session',
      }),
    } as unknown as AuthService;
    const dependencies = {
      agentProvider: async () => agent,
      authService: fakeAuthService,
      authorityDidAlias: AUTHORITY_ALIAS,
      blockchainGateway: gateway,
      chainId: CHAIN_ID,
      clock: () => new Date(NOW),
      credentialContentStore: contentStore,
      issuanceRepository: repository,
      ecosystemId: () => 'test-ecosystem',
      applicationProfile: async () => ({
        companyName: 'Persistent Supplier',
        companyRegistrationNumber: 'REG-PERSIST-001',
        registrationCountry: 'MY',
        businessAddress: '1 Test Street',
      }),
    };
    const input = {
      applicationId,
      companyName: 'Persistent Supplier',
      companyRegistrationNumber: 'REG-PERSIST-001',
      registrationCountry: 'MY',
      approvedRole: 2,
      expirationDate: new Date('2030-01-01T00:00:00.000Z'),
    };

    const service = new CompanyRoleSsiService(dependencies);
    await writeFile(journalPath, 'corrupt local journal');
    const journalError = await repository.list().catch((cause: unknown) => cause);
    expect(journalError).toMatchObject({ code: 'ISSUANCE_JOURNAL_UNAVAILABLE' });
    const corruption = (journalError as Error & { cause?: { backupPath?: string } }).cause;
    expect(corruption?.backupPath).toBeDefined();
    await expect(readFile(corruption!.backupPath!, 'utf8')).resolves.toBe('corrupt local journal');

    // Version 3 fails closed: no silent downgrade when a signed claim is unavailable.
    await expect(
      new CompanyRoleSsiService({
        ...dependencies,
        ecosystemId: () => {
          throw new Error('unset');
        },
      }).issueCredentialForApplication('admin-session', input),
    ).rejects.toMatchObject({ code: 'ECOSYSTEM_NOT_CONFIGURED', status: 503 });
    await expect(
      new CompanyRoleSsiService({
        ...dependencies,
        applicationProfile: undefined,
      }).issueCredentialForApplication('admin-session', input),
    ).rejects.toMatchObject({ code: 'BUSINESS_ADDRESS_REQUIRED', status: 409 });
    expect(pinCount).toBe(0);

    vi.spyOn(gateway, 'getCredentialState').mockRejectedValueOnce(
      new Error('Credential Registry lookup unavailable'),
    );
    await expect(
      service.issueCredentialForApplication('admin-session', input),
    ).rejects.toMatchObject({ code: 'ISSUANCE_REGISTRY_UNAVAILABLE', status: 503 });
    const first = await service.issueCredentialForApplication('admin-session', input);
    // The approval may be cancelled: nothing is journalled and the values can change.
    expect(await readFile(journalPath, 'utf8')).toBe('corrupt local journal');
    const duplicate = await new CompanyRoleSsiService({
      ...dependencies,
      issuanceRepository: new JsonCompanyRoleIssuanceRepository(journalPath),
    }).issueCredentialForApplication('admin-session', {
      ...input,
      expirationDate: new Date('2031-01-01T00:00:00.000Z'),
    });
    expect(duplicate.credential.expirationDate).toContain('2031');
    expect(pinCount).toBe(3);
    expect(await readFile(journalPath, 'utf8')).toBe('corrupt local journal');
    // The first attempt is the one confirmed below.
    encryptedSerialized = JSON.stringify(first.credential);
    expect(first.credential.credentialSchema.id).toBe('urn:tracechain:schema:company-role:v3');
    expect(first.credential.credentialSubject).toMatchObject({
      businessAddress: '1 Test Street',
      ecosystemId: 'test-ecosystem',
      applicationReference: applicationId,
      companyRegistrationNumber: input.companyRegistrationNumber,
      role: CompanyRole.SUPPLIER,
      walletAddress: applicant.address,
    });

    applicationStatus = 3;
    gateway.getStakeholder = async () => ({
      credentialHash: `0x${hashCompanyRoleCredential(first.credential)}`,
      credentialCid: first.encryptedCredentialCid,
      credentialExpiresAt: input.expirationDate.getTime() / 1000,
      role: 2,
      status: 1,
      updatedAt: 1,
    });
    contentStore.retrieveEnvelope = async () => payload;
    const confirmedStakeholder = gateway.getStakeholder;
    gateway.getStakeholder = async (wallet) => ({
      ...(await confirmedStakeholder!(wallet)),
      credentialExpiresAt: input.expirationDate.getTime() / 1000 + 1,
    });
    await expect(
      service.issueCredentialForApplication('admin-session', input),
    ).rejects.toMatchObject({
      code: 'ISSUANCE_STATUS_UNAVAILABLE',
    });
    gateway.getStakeholder = confirmedStakeholder;
    const profile = await dependencies.applicationProfile();
    for (const changed of [
      { ecosystemId: () => 'other-ecosystem' },
      { applicationProfile: async () => ({ ...profile, businessAddress: '2 Other Street' }) },
    ])
      await expect(
        new CompanyRoleSsiService({ ...dependencies, ...changed }).issueCredentialForApplication(
          'admin-session',
          input,
        ),
      ).rejects.toMatchObject({ code: 'ISSUANCE_CONFLICT' });
    const partial = await new CompanyRoleSsiService(dependencies).issueCredentialForApplication(
      'admin-session',
      input,
    );
    expect(partial.issuanceState).toBe('CREDENTIAL_REGISTRATION_PENDING');
    expect(partial.approvalTransaction).toBeUndefined();
    expect(partial.credentialRegistrationTransaction).toBeDefined();

    credentialStatus = 1;
    const active = await new CompanyRoleSsiService(dependencies).issueCredentialForApplication(
      'admin-session',
      input,
    );
    expect(active.issuanceState).toBe('CREDENTIAL_ACTIVE');
    expect(active.approvalTransaction).toBeUndefined();
    expect(active.credentialRegistrationTransaction).toBeUndefined();
    const saved = {
      credentialId: active.credentialId,
      credentialHash: `0x${hashCompanyRoleCredential(first.credential)}`,
      encryptedCredentialCid: first.encryptedCredentialCid,
      expiresAt: input.expirationDate.getTime() / 1000,
    };
    gateway.getCredentialState = async () => ({ credentialId: saved.credentialId, status: 1 });
    gateway.getStakeholder = async () => ({
      credentialHash: saved.credentialHash,
      credentialCid: saved.encryptedCredentialCid,
      credentialExpiresAt: saved.expiresAt,
      role: 2,
      status: 1,
      updatedAt: 1,
    });
    gateway.getCredential = async () => ({
      credentialHash: saved.credentialHash,
      encryptedCid: saved.encryptedCredentialCid,
      expiresAt: saved.expiresAt,
      subject: applicant.address,
      issuer: administrator.address,
      credentialType: 1,
      status: 1,
      issuedAt: 1,
      updatedAt: 1,
    });
    const emptyJournal = new JsonCompanyRoleIssuanceRepository(
      join(directory, 'second-api-empty-issuance.json'),
    );
    const secondApi = new CompanyRoleSsiService({
      ...dependencies,
      issuanceRepository: undefined,
      credentialContentStore: contentStore,
    });
    expect(
      await secondApi.applicationCredentialStatus('admin-session', applicationId),
    ).toMatchObject({ state: 'ACTIVE' });
    expect(await emptyJournal.find(applicationId)).toBeUndefined();
    const afterExpiry = new CompanyRoleSsiService({
      ...dependencies,
      clock: () => new Date('2031-01-01T00:00:00.000Z'),
      issuanceRepository: undefined,
    });
    expect(await afterExpiry.applicationCredentialStatus('admin-session', applicationId)).toEqual({
      state: 'INACTIVE',
      expirationDate: input.expirationDate.toISOString(),
    });
  });

  it('keeps a pending version 2 issuance on version 2 without the new settings', async () => {
    const administrator = Wallet.createRandom();
    const applicant = Wallet.createRandom();
    const applicationId = `0x${'7'.repeat(64)}`;
    const expirationDate = new Date('2030-01-01T00:00:00.000Z');
    const issued = await issueCompanyRoleCredential(agent, {
      applicationReference: applicationId,
      companyId: 'urn:tracechain:company:REG-V2',
      companyName: 'Pending Supplier',
      companyRegistrationNumber: 'REG-V2',
      registrationCountry: 'MY',
      expirationDate,
      issuanceDate: NOW,
      issuerDid: authorityDid,
      issuerOperatorChainId: CHAIN_ID,
      issuerOperatorWallet: administrator.address,
      role: CompanyRole.SUPPLIER,
      subjectDid: walletAddressToDid(applicant.address),
      walletAddress: applicant.address,
    });
    const record = {
      applicantWallet: applicant.address,
      applicationId,
      companyName: 'Pending Supplier',
      companyRegistrationNumber: 'REG-V2',
      registrationCountry: 'MY',
      credentialHash: `0x${issued.credentialHash}`,
      credentialId: issued.credentialId,
      encryptedCredentialCid: 'bafy-pending-v2',
      encryptedPayload: {} as CompanyRoleIssuanceRecord['encryptedPayload'],
      expiresAt: expirationDate.getTime() / 1_000,
      issuedAt: issued.credential.issuanceDate,
      role: CompanyRole.SUPPLIER,
    };
    const service = new CompanyRoleSsiService({
      agentProvider: async () => agent,
      authService: {
        requireSession: async () => ({
          address: administrator.address,
          onChainAuthorization: { status: 'AUTHORIZED', role: CompanyRole.SYSTEM_ADMIN },
        }),
      } as unknown as AuthService,
      authorityDidAlias: AUTHORITY_ALIAS,
      blockchainGateway: {
        getAdministrator: async () => administrator.address,
        getApplicationForIssuance: async () => ({
          applicant: applicant.address,
          requestedRole: 2,
          status: 3,
        }),
        getStakeholder: async () => ({
          credentialHash: record.credentialHash,
          credentialCid: record.encryptedCredentialCid,
          credentialExpiresAt: record.expiresAt,
        }),
        getCredentialState: async () => ({ status: 1 }),
        prepareApplicationApproval: () => ({}),
      } as unknown as BlockchainGateway,
      chainId: CHAIN_ID,
      clock: () => new Date(NOW),
      credentialContentStore: {
        decrypt: async () => JSON.stringify(issued.credential),
        encryptAndStore: async () => {
          throw new Error('must not reissue');
        },
        retrieveEnvelope: async () => record.encryptedPayload,
      },
      issuanceRepository: {
        find: async () => record,
        list: async () => [record],
        save: async () => {
          throw new Error('must not save');
        },
      },
      ecosystemId: () => {
        throw new Error('unset');
      },
    });
    const retried = await service.issueCredentialForApplication('admin', {
      applicationId,
      approvedRole: 2,
      companyName: 'Pending Supplier',
      companyRegistrationNumber: 'REG-V2',
      registrationCountry: 'MY',
      expirationDate,
    });
    expect(retried.credentialId).toMatch(/^0x[0-9a-f]{64}$/);
    expect(retried.credential.credentialSchema.id).toBe('urn:tracechain:schema:company-role:v2');
  });

  it('allows Admin-verified registrationCountry when an existing signedProfile omitted it, while rejecting mismatches when signed', async () => {
    const administrator = Wallet.createRandom();
    const applicant = Wallet.createRandom();
    const applicationId = `0x${'c'.repeat(64)}`;
    let signedCountry: string | undefined;
    const saved: CompanyRoleIssuanceRecord[] = [];
    const service = new CompanyRoleSsiService({
      agentProvider: async () => agent,
      authService: {
        requireSession: async () => ({
          address: administrator.address,
          onChainAuthorization: { status: 'AUTHORIZED', role: CompanyRole.SYSTEM_ADMIN },
        }),
      } as unknown as AuthService,
      authorityDidAlias: AUTHORITY_ALIAS,
      applicationProfile: async () => ({
        applicantWallet: applicant.address,
        businessAddress: '1 Example Road',
        companyName: 'No Country Co',
        companyRegistrationNumber: 'REG-NC-1',
        registrationCountry: signedCountry,
      }),
      blockchainGateway: {
        getAdministrator: async () => administrator.address,
        getApplicationForIssuance: async () => ({
          applicant: applicant.address,
          encryptedProfileCid: 'bafy-nc',
          id: applicationId,
          profileHash: `0x${'d'.repeat(64)}`,
          requestedRole: 2,
          status: 1,
        }),
        getStakeholder: async () => undefined,
        getCredentialState: async () => ({ status: 0 }),
        prepareApplicationApproval: () => ({
          chainId: CHAIN_ID,
          data: '0x01',
          to: administrator.address,
          value: '0x0',
        }),
        prepareCredentialRegistration: () => ({
          chainId: CHAIN_ID,
          data: '0x02',
          to: administrator.address,
          value: '0x0',
        }),
      } as unknown as BlockchainGateway,
      chainId: CHAIN_ID,
      clock: () => new Date(NOW),
      credentialContentStore: {
        decrypt: async () => '',
        encryptAndStore: async () => ({
          cid: 'bafy-stored-nc',
          payload: {
            algorithm: 'aes-256-gcm',
            authTag: 'tag',
            ciphertext: 'ciphertext',
            iv: 'iv',
            version: 1,
          },
        }),
        retrieveEnvelope: async () => ({
          algorithm: 'aes-256-gcm',
          authTag: 'tag',
          ciphertext: 'ciphertext',
          iv: 'iv',
          version: 1,
        }),
      },
      issuanceRepository: {
        find: async () => undefined,
        list: async () => saved,
        save: async (record) => {
          saved.push(record);
        },
      },
      ecosystemId: () => 'tracechain-test',
    });

    const issued = await service.issueCredentialForApplication('admin', {
      applicationId,
      approvedRole: 2,
      companyName: 'No Country Co',
      companyRegistrationNumber: 'REG-NC-1',
      registrationCountry: 'MY',
      expirationDate: new Date(NOW.getTime() + 86_400_000),
    });
    expect(issued.credential.credentialSubject.registrationCountry).toBe('MY');

    signedCountry = 'SG';
    await expect(
      service.issueCredentialForApplication('admin', {
        applicationId,
        approvedRole: 2,
        companyName: 'No Country Co',
        companyRegistrationNumber: 'REG-NC-1',
        registrationCountry: 'MY',
        expirationDate: new Date(NOW.getTime() + 86_400_000),
      }),
    ).rejects.toMatchObject({ code: 'APPLICATION_PROFILE_MISMATCH', status: 409 });
  });

  it('returns and verifies only the authenticated wallet company identity', async () => {
    const administrator = Wallet.createRandom();
    const company = Wallet.createRandom();
    const issued = await issueCompanyRoleCredential(agent, {
      applicationReference: `0x${'8'.repeat(64)}`,
      companyId: 'COMPANY-IDENTITY-TEST',
      companyName: 'Identity Test Company',
      companyRegistrationNumber: 'IDENTITY-001',
      approvedRole: 2,
      expirationDate: new Date(NOW.getTime() + 86_400_000),
      issuanceDate: NOW,
      issuerDid: authorityDid,
      issuerOperatorChainId: CHAIN_ID,
      issuerOperatorWallet: administrator.address,
      role: CompanyRole.SUPPLIER,
      subjectDid: walletAddressToDid(company.address),
      walletAddress: company.address,
    });
    const credentialHash = `0x${issued.credentialHash}`;
    const credentialId = `0x${'9'.repeat(64)}`;
    const expiresAt = Math.floor(new Date(issued.credential.expirationDate).getTime() / 1_000);
    const record: CompanyRoleIssuanceRecord = {
      applicantWallet: company.address,
      applicationId: issued.credential.credentialSubject.applicationReference,
      companyName: issued.credential.credentialSubject.companyName,
      companyRegistrationNumber: issued.credential.credentialSubject.companyRegistrationNumber,
      credentialHash,
      credentialId,
      encryptedCredentialCid: 'bafy-identity-test',
      encryptedPayload: {
        algorithm: 'aes-256-gcm',
        authTag: 'tag',
        ciphertext: 'ciphertext',
        iv: 'iv',
        version: 1,
      },
      expiresAt,
      issuedAt: issued.credential.issuanceDate,
      role: CompanyRole.SUPPLIER,
    };
    const gateway = {
      getAdministrator: async () => administrator.address,
      getCredential: async () => ({
        credentialHash,
        credentialType: 1,
        encryptedCid: record.encryptedCredentialCid,
        expiresAt,
        issuedAt: Math.floor(NOW.getTime() / 1_000),
        issuer: administrator.address,
        status: 1,
        subject: company.address,
        updatedAt: Math.floor(NOW.getTime() / 1_000),
      }),
      getCredentialState: async () => ({ credentialId, status: 1 }),
      getStakeholder: async () => ({
        credentialCid: record.encryptedCredentialCid,
        credentialExpiresAt: expiresAt,
        credentialHash,
        role: 2,
        status: 1,
        updatedAt: Math.floor(NOW.getTime() / 1_000),
      }),
    } as unknown as BlockchainGateway;
    const authService = {
      requireSession: async () => ({
        address: company.address,
        id: 'company-session',
        onChainAuthorization: {
          checkedAt: NOW,
          credentialHash,
          credentialId,
          role: CompanyRole.SUPPLIER,
          status: 'AUTHORIZED',
        },
      }),
    } as unknown as AuthService;
    const service = new CompanyRoleSsiService({
      agentProvider: async () => agent,
      authService,
      authorityDidAlias: AUTHORITY_ALIAS,
      blockchainGateway: gateway,
      chainId: CHAIN_ID,
      clock: () => new Date(NOW),
      credentialContentStore: {
        decrypt: async () => JSON.stringify(issued.credential),
        encryptAndStore: async () => {
          throw new Error('not used');
        },
        retrieveAndDecrypt: async () => JSON.stringify(issued.credential),
      },
      issuanceRepository: {
        find: async () => record,
        list: async () => [record],
        save: async () => undefined,
      },
    });

    const displayed = await service.getMyCompanyIdentity('company-session');
    expect(displayed.identity).toMatchObject({
      associatedWallet: company.address,
      companyName: 'Identity Test Company',
      companyRegistrationNumber: 'IDENTITY-001',
      lifecycleStatus: 'ACTIVE',
      role: CompanyRole.SUPPLIER,
      subjectDid: walletAddressToDid(company.address),
    });
    expect(displayed.verification).toBeUndefined();

    const verified = await service.verifyMyCompanyIdentity('company-session');
    expect(verified.verification).toMatchObject({ outcome: 'CHECKS_PASSED' });
    expect(verified.verification?.checks.every((check) => check.status === 'PASSED')).toBe(true);
    // Simulated Pinata HTTP with real AES-GCM: the next sessions have no local VC cache/journal.
    const cid = 'b' + 'a'.repeat(58);
    let pinned: string | undefined;
    let downloads = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_url, init) => {
      if (init?.method === 'POST') {
        const file = (init.body as FormData).get('file') as Blob;
        pinned = await file.text();
        return new Response(JSON.stringify({ IpfsHash: cid }));
      }
      downloads++;
      return new Response(pinned, { headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    try {
      const store = new IpfsEncryptedCredentialStore(
        Buffer.alloc(32, 7),
        'https://pin.example.invalid',
        'test-token',
        'https://gateway.example.invalid/ipfs',
      );
      await store.encryptAndStore(JSON.stringify(issued.credential), credentialId);
      expect(pinned).not.toContain('Identity Test Company');
      const remoteGateway = {
        ...gateway,
        getStakeholder: async (address: string) => ({
          ...(await gateway.getStakeholder(address)),
          credentialCid: cid,
        }),
        getCredential: async (key: string) => ({
          ...(await gateway.getCredential(key)),
          encryptedCid: cid,
        }),
      } as BlockchainGateway;
      for (let browser = 0; browser < 2; browser++) {
        const browserAuth = new AuthService({
          authorizationResolver: {
            resolve: async () => ({
              checkedAt: NOW,
              status: 'AUTHORIZED',
              role: CompanyRole.SUPPLIER,
              credentialHash,
              credentialId,
            }),
          },
          clock: () => NOW,
          configuration: {
            chainId: CHAIN_ID,
            domain: DOMAIN,
            nonceTtlMs: 300000,
            sessionTtlMs: 28800000,
            uri: URI,
          },
          nonceRepository: new InMemoryNonceRepository(),
          sessionRepository: new InMemorySessionRepository(),
        });
        const challenge = await browserAuth.createNonce(company.address);
        const message = new SiweMessage({
          address: company.address,
          chainId: CHAIN_ID,
          domain: DOMAIN,
          expirationTime: challenge.expiresAt,
          issuedAt: NOW.toISOString(),
          nonce: challenge.nonce,
          uri: URI,
          version: '1',
        }).prepareMessage();
        const login = await browserAuth.verify(message, await company.signMessage(message));
        const freshService = new CompanyRoleSsiService({
          ...service['dependencies'],
          authService: browserAuth,
          blockchainGateway: remoteGateway,
          credentialContentStore: store,
          issuanceRepository: undefined,
        });
        const restored = await freshService.verifyMyCompanyIdentity(login.sessionId);
        expect(restored.identity.credentialId).toBe(issued.credential.id);
        expect(restored.verification?.outcome).toBe('CHECKS_PASSED');
      }
      // Repeated authorized retrieval reuses immutable encrypted bytes, not an authorization grant.
      expect(downloads).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }

    const otherWalletService = new CompanyRoleSsiService({
      ...service['dependencies'],
      authService: {
        requireSession: async () => ({
          address: Wallet.createRandom().address,
          id: 'other-session',
          onChainAuthorization: { checkedAt: NOW, status: 'UNAUTHORIZED' },
        }),
      } as unknown as AuthService,
    });
    await expect(otherWalletService.getMyCompanyIdentity('other-session')).rejects.toMatchObject({
      code: 'CREDENTIAL_CONTENT_UNAVAILABLE',
      status: 404,
    });
  });

  it('locally verifies a trusted credential but keeps authorization locked', async () => {
    const client = request.agent(app);
    const wallet = Wallet.createRandom();
    await authenticate(client, wallet);
    const credential = await credentialFor(wallet);
    const response = await client
      .post('/api/ssi/company-role/verify')
      .send({ credential })
      .expect(200);

    expect(response.body).toMatchObject({
      authorizationReady: false,
      credentialId: credential.id,
      expirationStatus: 'VALID',
      locallyVerified: true,
      onChainStatusChecked: false,
      reasons: [],
      role: CompanyRole.SYSTEM_ADMIN,
      verified: true,
    });
    expect(response.body.session).toMatchObject({
      authorizationReady: false,
      credentialVerified: true,
      locallyVerified: true,
      onChainStatusChecked: false,
      role: CompanyRole.SYSTEM_ADMIN,
    });
    expect(JSON.stringify(response.body)).not.toContain('proof');
    expect(JSON.stringify(response.body)).not.toContain('jwt');
  });

  it('uses only the SIWE wallet and rejects a submitted wallet field', async () => {
    const client = request.agent(app);
    const wallet = Wallet.createRandom();
    await authenticate(client, wallet);
    const response = await client.post('/api/ssi/company-role/verify').send({
      credential: await credentialFor(wallet),
      walletAddress: Wallet.createRandom().address,
    });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('INVALID_REQUEST');
  });

  it('rejects a credential belonging to another wallet without mutating the session', async () => {
    const client = request.agent(app);
    const signedInWallet = Wallet.createRandom();
    await authenticate(client, signedInWallet);
    const response = await client
      .post('/api/ssi/company-role/verify')
      .send({ credential: await credentialFor(Wallet.createRandom()) });
    expect(response.body.reasons).toContain('WRONG_WALLET');
    const session = await client.get('/api/auth/session').expect(200);
    expect(session.body.credentialVerified).toBe(false);
  });

  it('rejects tampered, expired, malformed, and unsupported credentials safely', async () => {
    const client = request.agent(app);
    const wallet = Wallet.createRandom();
    await authenticate(client, wallet);
    const credential = await credentialFor(wallet);
    const tampered = structuredClone(credential);
    tampered.credentialSubject.companyName = 'Tampered';
    const cases: Array<[unknown, string]> = [
      [tampered, 'INVALID_SIGNATURE'],
      [await credentialFor(wallet, { expirationDate: new Date(NOW.getTime() - 1) }), 'EXPIRED'],
      [{ credentialSubject: null }, 'MALFORMED_CREDENTIAL'],
      [
        { ...credential, credentialSubject: { ...credential.credentialSubject, role: 'OWNER' } },
        'UNSUPPORTED_ROLE',
      ],
    ];
    for (const [candidate, reason] of cases) {
      const response = await client
        .post('/api/ssi/company-role/verify')
        .send({ credential: candidate });
      expect(response.status).toBe(200);
      expect(response.body.verified).toBe(false);
      expect(response.body.reasons).toContain(reason);
    }
  });

  it('rejects a credential from an untrusted issuer', async () => {
    const client = request.agent(app);
    const wallet = Wallet.createRandom();
    await authenticate(client, wallet);
    const untrustedDid = (await createOrGetAuthorityDid(agent, 'untrusted-api-issuer')).identifier
      .did;
    const response = await client
      .post('/api/ssi/company-role/verify')
      .send({ credential: await credentialFor(wallet, { issuerDid: untrustedDid }) });
    expect(response.body.reasons).toContain('UNTRUSTED_ISSUER');
  });

  it('updates only the presenting session and restores only a safe summary', async () => {
    const first = request.agent(app);
    const second = request.agent(app);
    const firstWallet = Wallet.createRandom();
    const secondWallet = Wallet.createRandom();
    await authenticate(first, firstWallet);
    await authenticate(second, secondWallet);
    await first
      .post('/api/ssi/company-role/verify')
      .send({ credential: await credentialFor(firstWallet) })
      .expect(200);

    const restored = await first.get('/api/auth/session').expect(200);
    expect(restored.body).toMatchObject({
      credentialVerified: true,
      role: CompanyRole.SYSTEM_ADMIN,
      authorizationReady: false,
    });
    expect(restored.body).not.toHaveProperty('credentialHash');
    expect(restored.body).not.toHaveProperty('issuerDid');
    expect(restored.body).not.toHaveProperty('subjectDid');
    expect((await second.get('/api/auth/session')).body.credentialVerified).toBe(false);
  });

  it('removes the credential summary on logout and requires verification for a new wallet session', async () => {
    const client = request.agent(app);
    const wallet = Wallet.createRandom();
    await authenticate(client, wallet);
    await client
      .post('/api/ssi/company-role/verify')
      .send({ credential: await credentialFor(wallet) })
      .expect(200);
    await client.post('/api/auth/logout').expect(204);
    expect((await client.get('/api/auth/session')).body).toEqual({ authenticated: false });

    const nextWallet = Wallet.createRandom();
    await authenticate(client, nextWallet);
    expect((await client.get('/api/auth/session')).body.credentialVerified).toBe(false);
  });
});
