import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CompanyRole } from '@tracechain/shared';
import type { IKey } from '@veramo/core';
import type { DIDResolver } from 'did-resolver';
import { computeAddress, getAddress, isAddress, Wallet } from 'ethers';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  bootstrapSystemAdmin,
  CompanyRoleCredentialStatus,
  companyRoleCredentialSchema,
  createOrGetAuthorityDid,
  createOrGetSupplierIssuerDid,
  createTraceChainAgent,
  hashIngredientCredential,
  ingredientCredentialSchema,
  issueCompanyRoleCredential,
  SEPOLIA_CHAIN_ID,
  type TraceChainAgent,
  type TraceChainSsiConfig,
  verifyCompanyRoleCredential,
  verifyIngredientCredential,
  verifyIngredientEvidencePresentation,
  walletAddressToDid,
} from '../src/index.js';
import {
  createIngredientEvidencePresentation,
  issueIngredientCredential,
} from './helpers/legacy-ingredient.js';

const TEST_KMS_SECRET = 'a'.repeat(64);
const ADMIN_WALLET = '0x1000000000000000000000000000000000000001';

/** Signs the claims of an existing JWT again with another managed DID. */
async function resign(
  agent: TraceChainAgent,
  jwt: string,
  signerDid: string,
  claims: Record<string, unknown>,
) {
  const [header, payload] = jwt.split('.') as [string, string];
  const body = { ...JSON.parse(Buffer.from(payload, 'base64url').toString()), ...claims };
  const data = `${header}.${Buffer.from(JSON.stringify(body)).toString('base64url')}`;
  const signer = await agent.didManagerGet({ did: signerDid });
  const signature = await agent.keyManagerSign({
    algorithm: 'ES256K',
    data,
    keyRef: signer.keys[0]!.kid,
  });
  return `${data}.${signature}`;
}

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
          blockchainAccountId: `eip155:11155111:${address}`,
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

describe('TraceChain SSI foundation', () => {
  let agent: TraceChainAgent;
  let config: TraceChainSsiConfig;
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'tracechain-ssi-'));
    config = {
      chainId: 11_155_111,
      kmsSecretKey: TEST_KMS_SECRET,
      networkName: 'sepolia',
      privateKeyStorePath: join(directory, 'private.json'),
      publicStorePath: join(directory, 'public.json'),
      resolverOverrides: { ethr: localEthrResolver },
      rpcUrl: 'https://example.invalid',
    };
    agent = await createTraceChainAgent(config);
  });

  afterAll(async () => {
    await rm(directory, { force: true, recursive: true });
  });

  it('creates a Veramo agent with the required plugin methods', () => {
    expect(agent.availableMethods()).toEqual(
      expect.arrayContaining([
        'didManagerCreate',
        'resolveDid',
        'createVerifiableCredential',
        'verifyCredential',
        'createVerifiablePresentation',
        'verifyPresentation',
        'dataStoreSaveVerifiableCredential',
      ]),
    );
  });

  it('creates a did:ethr issuer DID without using a live RPC endpoint', async () => {
    const result = await createOrGetAuthorityDid(agent, 'test-authority');
    expect(result.created).toBe(true);
    expect(result.identifier.did).toMatch(/^did:ethr:sepolia:0x[0-9a-fA-F]{66}$/);
  });

  it('persists and restores DID metadata from the JSON store', async () => {
    const restoredAgent = await createTraceChainAgent(config);
    const restored = await restoredAgent.didManagerGetByAlias({ alias: 'test-authority' });
    expect(restored.did).toMatch(/^did:ethr:sepolia:/);
  });

  it('does not persist private key material as plaintext', async () => {
    const privateStore = JSON.parse(await readFile(config.privateKeyStorePath, 'utf8')) as {
      privateKeys: Record<string, { privateKeyHex: string }>;
    };
    const encryptedValues = Object.values(privateStore.privateKeys).map((key) => key.privateKeyHex);

    expect(encryptedValues.length).toBeGreaterThan(0);
    expect(encryptedValues.every((value) => !/^[0-9a-f]{64}$/i.test(value))).toBe(true);
  });

  it('reuses an authority DID when its alias already exists', async () => {
    const first = await createOrGetAuthorityDid(agent, 'idempotent-authority');
    const second = await createOrGetAuthorityDid(agent, 'idempotent-authority');
    expect(first.identifier.did).toBe(second.identifier.did);
    expect(second.created).toBe(false);
  });

  it('bootstraps the admin once and reuses the active credential', async () => {
    const first = await bootstrapSystemAdmin(agent, {
      adminWalletAddress: ADMIN_WALLET,
      authorityDidAlias: 'bootstrap-authority',
    });
    const second = await bootstrapSystemAdmin(agent, {
      adminWalletAddress: ADMIN_WALLET,
      authorityDidAlias: 'bootstrap-authority',
    });

    expect(first.credentialIssued).toBe(true);
    expect(second.credentialIssued).toBe(false);
    expect(second.credentialId).toBe(first.credentialId);
    expect(second.credentialHash).toBe(first.credentialHash);
    const restoredAgent = await createTraceChainAgent(config);
    const restored = await bootstrapSystemAdmin(restoredAgent, {
      adminWalletAddress: ADMIN_WALLET,
      authorityDidAlias: 'bootstrap-authority',
    });
    expect(restored.credentialId).toBe(first.credentialId);
    const publicText = await readFile(config.publicStorePath, 'utf8');
    expect(publicText).not.toContain('credentialSubject');
    expect(publicText).not.toContain('Product Traceability Authority');
  });

  describe('Company Role Credential issuance and verification', () => {
    let authorityDid: string;
    let credential: Awaited<ReturnType<typeof issueCompanyRoleCredential>>['credential'];

    beforeAll(async () => {
      authorityDid = (await createOrGetAuthorityDid(agent, 'verification-authority')).identifier
        .did;
      credential = (
        await issueCompanyRoleCredential(agent, {
          applicationReference: `0x${'1'.repeat(64)}`,
          companyId: 'COMPANY-001',
          companyName: 'TraceChain Test Company',
          companyRegistrationNumber: 'COMPANY-001',
          expirationDate: new Date(Date.now() + 86_400_000),
          issuerDid: authorityDid,
          issuerOperatorChainId: SEPOLIA_CHAIN_ID,
          issuerOperatorWallet: ADMIN_WALLET,
          role: CompanyRole.SUPPLIER,
          subjectDid: walletAddressToDid(ADMIN_WALLET),
          walletAddress: ADMIN_WALLET,
        })
      ).credential;
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    const issueWithKeys = async (keys: (secp: IKey, ed25519: IKey) => IKey[]) => {
      const identifier = await agent.didManagerGet({ did: authorityDid });
      const secp = identifier.keys.find((key) => key.type === 'Secp256k1')!;
      const ed25519 = await agent.keyManagerCreate({ kms: 'local', type: 'Ed25519' });
      const lookup = vi
        .spyOn(agent, 'didManagerGet')
        .mockResolvedValue({ ...identifier, keys: keys(secp, ed25519) });
      const sign = vi.spyOn(agent, 'keyManagerSign');
      const issued = issueCompanyRoleCredential(agent, {
        applicationReference: `0x${'1'.repeat(64)}`,
        companyId: 'COMPANY-001',
        companyName: 'TraceChain Test Company',
        companyRegistrationNumber: 'COMPANY-001',
        expirationDate: new Date(Date.now() + 86_400_000),
        issuerDid: authorityDid,
        issuerOperatorChainId: SEPOLIA_CHAIN_ID,
        issuerOperatorWallet: ADMIN_WALLET,
        role: CompanyRole.SUPPLIER,
        subjectDid: walletAddressToDid(ADMIN_WALLET),
        walletAddress: ADMIN_WALLET,
      });
      return { issued, lookup, sign, secp };
    };
    const header = (jwt: string) =>
      JSON.parse(Buffer.from(jwt.split('.')[0]!, 'base64url').toString());

    it('signs with the Secp256k1 key by type and keeps the JWT header unchanged', async () => {
      const { issued, lookup, sign, secp } = await issueWithKeys((key, other) => [other, key]);
      const result = (await issued).credential;
      expect(sign).toHaveBeenCalledWith(expect.objectContaining({ keyRef: secp.kid }));
      expect(sign).toHaveBeenCalledTimes(1);
      // Veramo's own lookup must also see the reordered keys, or this proves nothing.
      expect(lookup.mock.calls.length).toBeGreaterThan(1);
      // Header captured from the implementation before key selection changed.
      expect(header(result.proof.jwt)).toEqual({ alg: 'ES256K', typ: 'JWT' });
      lookup.mockRestore();
      expect(
        await verifyCompanyRoleCredential(agent, result, ADMIN_WALLET, authorityDid),
      ).toMatchObject({ verified: true });
    });

    it('refuses to issue without a Secp256k1 key and signs nothing', async () => {
      const { issued, sign } = await issueWithKeys((_key, other) => [other]);
      await expect(issued).rejects.toThrow(
        'The original Company Role issuer signing key is unavailable.',
      );
      expect(sign).not.toHaveBeenCalled();
    });

    it('issues a valid typed JWT Company Role Credential', () => {
      expect(companyRoleCredentialSchema.safeParse(credential).success).toBe(true);
      expect(credential.type).toContain('CompanyRoleCredential');
      expect(credential.proof.jwt).toMatch(/^[^.]+\.[^.]+\.[^.]+$/);
      expect(credential.credentialSubject.role).toBe(CompanyRole.SUPPLIER);
    });

    it('issues versions 1, 2 and 3 and keeps all of them verifiable', async () => {
      const base = {
        applicationReference: `0x${'1'.repeat(64)}`,
        companyId: 'COMPANY-001',
        companyName: 'TraceChain Test Company',
        companyRegistrationNumber: 'COMPANY-001',
        expirationDate: new Date(Date.now() + 86_400_000),
        issuerDid: authorityDid,
        issuerOperatorChainId: SEPOLIA_CHAIN_ID,
        issuerOperatorWallet: ADMIN_WALLET,
        role: CompanyRole.SUPPLIER,
        subjectDid: walletAddressToDid(ADMIN_WALLET),
        walletAddress: ADMIN_WALLET,
      };
      const v3 = { registrationCountry: 'MY', businessAddress: '1 Street', ecosystemId: 'eco' };
      for (const [version, extra] of [
        [1, {}],
        [2, { registrationCountry: 'MY' }],
        [3, v3],
      ] as const) {
        const issued = await issueCompanyRoleCredential(agent, { ...base, ...extra });
        expect(issued.credential.credentialSchema.id).toBe(
          `urn:tracechain:schema:company-role:v${version}`,
        );
        expect(issued.credential.credentialSubject).toMatchObject(extra);
        const parsed = companyRoleCredentialSchema.parse(
          JSON.parse(JSON.stringify(issued.credential)),
        );
        expect(
          await verifyCompanyRoleCredential(agent, parsed, ADMIN_WALLET, authorityDid),
        ).toMatchObject({ verified: true });
        if (version === 3) {
          const stripped = structuredClone(issued.credential);
          delete stripped.credentialSubject.ecosystemId;
          expect(companyRoleCredentialSchema.safeParse(stripped).success).toBe(false);
        }
      }
      await expect(
        issueCompanyRoleCredential(agent, { ...base, businessAddress: '1 Street' }),
      ).rejects.toThrow(/version 3/);
    });

    it('binds company claims to the SIWE wallet but has no separate holder-key binding', () => {
      expect(credential.credentialSubject.id).toBe(walletAddressToDid(ADMIN_WALLET));
      expect(credential.credentialSubject.walletAddress).toBe(ADMIN_WALLET);
      expect(credential).not.toHaveProperty('cnf');
      expect(credential.credentialSubject).not.toHaveProperty('cnf');
    });

    it('verifies a valid credential while keeping authorization disabled', async () => {
      const result = await verifyCompanyRoleCredential(
        agent,
        credential,
        ADMIN_WALLET,
        authorityDid,
      );
      expect(result).toMatchObject({
        authorizationReady: false,
        onChainStatusChecked: false,
        reasons: [],
        role: CompanyRole.SUPPLIER,
        verified: true,
      });
      expect(result.credentialHash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('rejects a credential whose signed claims were tampered with', async () => {
      const tampered = structuredClone(credential);
      tampered.credentialSubject.companyName = 'Tampered Company';
      const result = await verifyCompanyRoleCredential(agent, tampered, ADMIN_WALLET, authorityDid);
      expect(result.verified).toBe(false);
      expect(result.reasons).toContain('INVALID_SIGNATURE');
    });

    it('rejects a credential signed by someone other than its claimed issuer', async () => {
      const attacker = (await createOrGetAuthorityDid(agent, 'impostor-authority')).identifier.did;
      const forged = structuredClone(credential);
      forged.proof.jwt = await resign(agent, credential.proof.jwt, attacker, {
        iss: attacker,
        issuer: credential.issuer,
      });
      const result = await verifyCompanyRoleCredential(agent, forged, ADMIN_WALLET, authorityDid);
      expect(result.verified).toBe(false);
      expect(result.reasons).toContain('INVALID_SIGNATURE');
    });

    it('rejects an untrusted issuer', async () => {
      const untrustedDid = (await createOrGetAuthorityDid(agent, 'untrusted-authority')).identifier
        .did;
      const result = await verifyCompanyRoleCredential(
        agent,
        credential,
        ADMIN_WALLET,
        untrustedDid,
      );
      expect(result.reasons).toContain('UNTRUSTED_ISSUER');
    });

    it('rejects a credential bound to a different SIWE wallet', async () => {
      const result = await verifyCompanyRoleCredential(
        agent,
        credential,
        Wallet.createRandom().address,
        authorityDid,
      );
      expect(result.reasons).toContain('WRONG_WALLET');
    });

    it('rejects an expired credential', async () => {
      const result = await verifyCompanyRoleCredential(
        agent,
        credential,
        ADMIN_WALLET,
        authorityDid,
        new Date(Date.now() + 172_800_000),
      );
      expect(result.reasons).toContain('EXPIRED');
    });

    it('rejects an unsupported role', async () => {
      const unsupported = structuredClone(credential) as unknown as Record<string, any>;
      unsupported.credentialSubject.role = 'UNSUPPORTED';
      const result = await verifyCompanyRoleCredential(
        agent,
        unsupported,
        ADMIN_WALLET,
        authorityDid,
      );
      expect(result.reasons).toEqual(['UNSUPPORTED_ROLE']);
    });

    it('rejects malformed credentials', async () => {
      const result = await verifyCompanyRoleCredential(
        agent,
        { credentialSubject: null },
        ADMIN_WALLET,
        authorityDid,
      );
      expect(result.reasons).toEqual(['MALFORMED_CREDENTIAL']);
    });

    it('rejects a credential with a non-active self-declared status', async () => {
      const suspended = structuredClone(credential);
      suspended.credentialStatus.status = CompanyRoleCredentialStatus.SUSPENDED;
      const result = await verifyCompanyRoleCredential(
        agent,
        suspended,
        ADMIN_WALLET,
        authorityDid,
      );
      expect(result.reasons).toEqual(
        expect.arrayContaining(['INACTIVE_STATUS', 'INVALID_SIGNATURE']),
      );
      expect(result.authorizationReady).toBe(false);
    });
  });

  describe('Supplier Ingredient Credential issuance and verification', () => {
    const supplierWallet = '0x2000000000000000000000000000000000000002';
    let issuerDid: string;
    let credential: Awaited<ReturnType<typeof issueIngredientCredential>>['credential'];

    beforeAll(async () => {
      issuerDid = (await createOrGetSupplierIssuerDid(agent, supplierWallet)).identifier.did;
      credential = (
        await issueIngredientCredential(agent, {
          allergenInformation: 'None',
          batchId: 'COCOA-2026-001',
          category: 'cocoa',
          certifications: ['Organic', 'Fair Trade'],
          expiryDate: new Date('2030-01-01T00:00:00.000Z'),
          ingredientName: 'Cocoa Powder',
          issuanceDate: new Date('2026-11-06T00:00:00.000Z'),
          issuerDid,
          issuerOperatorChainId: SEPOLIA_CHAIN_ID,
          origin: 'Ghana',
          productionDate: new Date('2026-10-01T00:00:00.000Z'),
          quantity: '500',
          supplierWallet,
          unit: 'kg',
        })
      ).credential;
    });

    it('issues a typed W3C JWT Ingredient Credential with every required claim', () => {
      expect(ingredientCredentialSchema.safeParse(credential).success).toBe(true);
      expect(credential.type).toEqual(
        expect.arrayContaining(['VerifiableCredential', 'IngredientCredential']),
      );
      expect(credential.credentialSubject).toMatchObject({
        allergenInformation: 'None',
        batchId: 'COCOA-2026-001',
        category: 'cocoa',
        certifications: ['Organic', 'Fair Trade'],
        ingredientName: 'Cocoa Powder',
        origin: 'Ghana',
        quantity: '500',
        supplierWallet: getAddress(supplierWallet),
        unit: 'kg',
      });
      expect(credential.proof.jwt).toMatch(/^[^.]+\.[^.]+\.[^.]+$/);
      expect(hashIngredientCredential(credential)).toMatch(/^[0-9a-f]{64}$/);
    });

    it('cryptographically verifies the credential and its Supplier wallet binding', async () => {
      const result = await verifyIngredientCredential(
        agent,
        credential,
        supplierWallet,
        issuerDid,
        new Date('2026-11-06T00:00:00.000Z'),
      );
      expect(result).toMatchObject({ reasons: [], verified: true });
    });

    it('rejects tampered claims and a different Supplier wallet', async () => {
      const tampered = structuredClone(credential);
      tampered.credentialSubject.quantity = '999';
      expect(
        (
          await verifyIngredientCredential(
            agent,
            tampered,
            supplierWallet,
            issuerDid,
            new Date('2026-11-06T00:00:00.000Z'),
          )
        ).reasons,
      ).toContain('INVALID_SIGNATURE');
      expect(
        (
          await verifyIngredientCredential(
            agent,
            credential,
            Wallet.createRandom().address,
            issuerDid,
            new Date('2026-11-06T00:00:00.000Z'),
          )
        ).reasons,
      ).toContain('WRONG_WALLET');
    });

    it('rejects an Ingredient Credential signed by someone other than its claimed issuer', async () => {
      const attacker = (
        await createOrGetSupplierIssuerDid(agent, '0x7000000000000000000000000000000000000007')
      ).identifier.did;
      const forged = structuredClone(credential);
      forged.proof.jwt = await resign(agent, credential.proof.jwt, attacker, {
        iss: attacker,
        issuer: credential.issuer,
      });
      const result = await verifyIngredientCredential(
        agent,
        forged,
        supplierWallet,
        issuerDid,
        new Date('2026-11-06T00:00:00.000Z'),
      );
      expect(result.reasons).toContain('INVALID_SIGNATURE');
    });

    it('uses a distinct, reusable issuer DID for each Supplier wallet', async () => {
      const same = await createOrGetSupplierIssuerDid(agent, supplierWallet);
      const other = await createOrGetSupplierIssuerDid(
        agent,
        '0x3000000000000000000000000000000000000003',
      );
      expect(same.identifier.did).toBe(issuerDid);
      expect(same.created).toBe(false);
      expect(other.identifier.did).not.toBe(issuerDid);
    });

    it('creates and verifies a challenge-bound presentation containing the complete credential', async () => {
      const challenge = 'manufacturer-request-challenge';
      const now = new Date('2026-11-07T00:00:00.000Z');
      const presentation = await createIngredientEvidencePresentation(agent, {
        batchId: `0x${'11'.repeat(32)}`,
        challenge,
        credential,
        domain: 'tracechain.local',
        expirationDate: new Date('2026-11-08T00:00:00.000Z'),
        holderDid: issuerDid,
        issuedAt: new Date('2026-11-06T08:00:00.000Z'),
        purpose: 'Verify ingredient provenance',
        requestId: `0x${'22'.repeat(32)}`,
        supplierWallet,
        verifier: '0x3000000000000000000000000000000000000003',
      });
      expect(presentation.verifiableCredential).toHaveLength(1);
      expect(presentation.verifiableCredential?.[0]).toEqual(credential);
      const result = await verifyIngredientEvidencePresentation(agent, presentation, {
        batchId: `0x${'11'.repeat(32)}`,
        challenge,
        domain: 'tracechain.local',
        expectedIssuerDid: issuerDid,
        now,
        purpose: 'Verify ingredient provenance',
        requestId: `0x${'22'.repeat(32)}`,
        supplierWallet,
        verifier: '0x3000000000000000000000000000000000000003',
      });
      expect(result).toMatchObject({ reasons: [], verified: true });
    });

    it('rejects request-context substitution, expiry, and an invalid presentation signature', async () => {
      const verifier = '0x3000000000000000000000000000000000000003';
      const batchId = `0x${'11'.repeat(32)}`;
      const requestId = `0x${'22'.repeat(32)}`;
      const purpose = 'Verify ingredient provenance';
      const presentation = await createIngredientEvidencePresentation(agent, {
        batchId,
        challenge: 'correct-challenge',
        credential,
        domain: 'tracechain.local',
        expirationDate: new Date('2026-11-08T00:00:00.000Z'),
        holderDid: issuerDid,
        issuedAt: new Date('2026-11-06T08:00:00.000Z'),
        purpose,
        requestId,
        supplierWallet,
        verifier,
      });
      const expected = {
        batchId,
        challenge: 'correct-challenge',
        domain: 'tracechain.local',
        expectedIssuerDid: issuerDid,
        now: new Date('2026-11-07T00:00:00.000Z'),
        purpose,
        requestId,
        supplierWallet,
        verifier,
      };

      for (const override of [
        { verifier: '0x4000000000000000000000000000000000000004' },
        { requestId: `0x${'44'.repeat(32)}` },
        { batchId: `0x${'55'.repeat(32)}` },
        { purpose: 'A different purpose' },
        { supplierWallet: '0x6000000000000000000000000000000000000006' },
      ]) {
        const result = await verifyIngredientEvidencePresentation(agent, presentation, {
          ...expected,
          ...override,
        });
        expect(result.reasons).toContain('PRESENTATION_CONTEXT_MISMATCH');
      }

      const wrongChallenge = await verifyIngredientEvidencePresentation(agent, presentation, {
        ...expected,
        challenge: 'different-challenge',
      });
      expect(wrongChallenge.reasons).toContain('PRESENTATION_CONTEXT_MISMATCH');

      const expired = await verifyIngredientEvidencePresentation(agent, presentation, {
        ...expected,
        now: new Date('2026-11-09T00:00:00.000Z'),
      });
      expect(expired.reasons).toContain('PRESENTATION_EXPIRED');

      const tampered = structuredClone(presentation);
      tampered.proof.jwt = `${tampered.proof.jwt.slice(0, -1)}x`;
      const invalidSignature = await verifyIngredientEvidencePresentation(
        agent,
        tampered,
        expected,
      );
      expect(invalidSignature.reasons).toContain('INVALID_PRESENTATION_SIGNATURE');
    });

    describe('presentation values must be the signed ones', () => {
      const verifier = '0x3000000000000000000000000000000000000003';
      const expected = () => ({
        batchId: `0x${'11'.repeat(32)}`,
        challenge: 'signed-challenge',
        domain: 'tracechain.local',
        expectedIssuerDid: issuerDid,
        now: new Date('2026-11-07T00:00:00.000Z'),
        purpose: 'Verify ingredient provenance',
        requestId: `0x${'22'.repeat(32)}`,
        supplierWallet,
        verifier,
      });
      const present = () => {
        const { expectedIssuerDid, now, ...request } = expected();
        return createIngredientEvidencePresentation(agent, {
          ...request,
          credential,
          expirationDate: new Date('2026-11-08T00:00:00.000Z'),
          holderDid: expectedIssuerDid,
          issuedAt: new Date('2026-11-06T08:00:00.123Z'),
        });
      };

      it('still verifies a stored presentation after a JSON round trip', async () => {
        const stored = JSON.parse(JSON.stringify(await present()));
        const result = await verifyIngredientEvidencePresentation(agent, stored, expected());
        expect(result).toMatchObject({
          credentialHash: hashIngredientCredential(credential),
          reasons: [],
          verified: true,
        });
      });

      it('rejects a binding edited outside the signed JWT', async () => {
        const edited = JSON.parse(JSON.stringify(await present()));
        const requestId = `0x${'99'.repeat(32)}`;
        edited.tracechainEvidenceBinding.requestId = requestId;
        const result = await verifyIngredientEvidencePresentation(agent, edited, {
          ...expected(),
          requestId,
        });
        expect(result.verified).toBe(false);
      });

      it('rejects another signer who claims to be the Supplier holder', async () => {
        const attacker = (
          await createOrGetSupplierIssuerDid(agent, '0x8000000000000000000000000000000000000008')
        ).identifier.did;
        const forged = JSON.parse(JSON.stringify(await present()));
        forged.proof.jwt = await resign(agent, forged.proof.jwt, attacker, {
          holder: issuerDid,
          iss: attacker,
        });
        const result = await verifyIngredientEvidencePresentation(agent, forged, expected());
        expect(result.verified).toBe(false);
      });
    });
  });
});
