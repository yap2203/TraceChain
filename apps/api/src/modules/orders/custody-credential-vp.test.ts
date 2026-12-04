import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CompanyRole,
  WALLET_VP_FORMAT,
  walletProofData,
  type WalletProofContext,
} from '@tracechain/shared';
import {
  createOrGetAuthorityDid,
  createOrGetSupplierIssuerDid,
  createTraceChainAgent,
  issueCompanyRoleCredential,
  issueIngredientSdJwt,
  walletAddressToDid,
  type TraceChainAgent,
} from '@tracechain/ssi';
import { Wallet, ZeroAddress, ZeroHash, computeAddress, getAddress, id, isAddress } from 'ethers';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CompanyProofReference, CompanyProofReferences } from '../production-flow/company-proof.gateway.js';
import {
  buildCredentialPanel,
  CUSTODY_CREDENTIAL_VP_KIND,
  CustodyCredentialVpError,
  CustodyCredentialVpService,
} from './custody-credential-vp.js';
import { createOrdersRouter } from './orders.routes.js';
import type { OrdersService } from './orders.service.js';

const sha256 = (value: string) => `0x${createHash('sha256').update(value, 'utf8').digest('hex')}`;

let agent: TraceChainAgent;
let authorityDid: string;
let tempDir: string;

const supplierWallet = Wallet.createRandom();
const distributorWallet = Wallet.createRandom();
const manufacturerWallet = Wallet.createRandom();
const outsiderWallet = Wallet.createRandom();

const REGISTRY_ADDRESS = '0x9999999999999999999999999999999999999999';
const CREDENTIAL_REGISTRY = '0x8888888888888888888888888888888888888888';
const BATCH_REGISTRY = '0x7777777777777777777777777777777777777777';
const CHAIN_ID = 11155111;

const OFFER_ID = id('custody-offer-1');
const SHIPMENT_ID = id('shipment-1');
const POSITION_ID = id('position-1');
const ORDER_ID = id('order-1');
const BATCH_REF = 'BATCH-REF-001';
const BATCH_ID = id(BATCH_REF);
const INGREDIENT_CRED_ID = id('ingredient-cred-1');

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'tracechain-custody-vp-'));
  agent = await createTraceChainAgent({
    chainId: CHAIN_ID,
    networkName: 'sepolia',
    kmsSecretKey: '8'.repeat(64),
    rpcUrl: 'https://example.invalid',
    publicStorePath: join(tempDir, 'public.json'),
    privateKeyStorePath: join(tempDir, 'private.json'),
    resolverOverrides: {
      ethr: async (did, parsed) => {
        const publicKey = parsed.id.split(':').at(-1)!;
        const address = isAddress(publicKey) ? getAddress(publicKey) : computeAddress(publicKey);
        const controller = `${did}#controller`;
        const controllerKey = `${did}#controllerKey`;
        return {
          didDocument: {
            id: did,
            verificationMethod: [
              {
                id: controller,
                controller: did,
                type: 'EcdsaSecp256k1RecoveryMethod2020',
                blockchainAccountId: `eip155:${CHAIN_ID}:${address}`,
              },
              ...(!isAddress(publicKey)
                ? [
                    {
                      id: controllerKey,
                      controller: did,
                      type: 'EcdsaSecp256k1VerificationKey2019',
                      publicKeyHex: publicKey.slice(2),
                    },
                  ]
                : []),
            ],
            authentication: [controller, controllerKey],
            assertionMethod: [controller, controllerKey],
          },
          didDocumentMetadata: {},
          didResolutionMetadata: {},
        };
      },
    },
  });
  authorityDid = (await createOrGetAuthorityDid(agent, 'custody-vp-authority')).identifier.did;
});

afterAll(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

async function signWalletPresentation(wallet: Wallet, sdJwt: string, context: WalletProofContext) {
  const data = walletProofData(sdJwt, context);
  const signature = await wallet.signTypedData(data.domain, data.types, data.value);
  return JSON.stringify({
    format: WALLET_VP_FORMAT,
    presentation: sdJwt,
    proof: { context, signature },
  });
}

async function createFixture() {
  let now = Math.floor(Date.now() / 1000);
  let ingredientCredValid = true;
  let companyCredValid = true;

  const supplierDid = (
    await createOrGetSupplierIssuerDid(agent, supplierWallet.address)
  ).identifier.did;

  const ingredientSdJwt = await issueIngredientSdJwt(agent, {
    issuerDid: supplierDid,
    holderWallet: supplierWallet.address,
    issuedAt: now - 60,
    expiresAt: now + 86_400 * 30,
    claims: {
      credentialModel: 'batch-v1',
      credentialId: `urn:tracechain:ingredient:${BATCH_ID}`,
      batchId: BATCH_ID,
      batchReference: BATCH_REF,
      ecosystemId: 'tracechain-test',
      chainId: CHAIN_ID,
      credentialRegistry: CREDENTIAL_REGISTRY,
      batchRegistry: BATCH_REGISTRY,
      ingredientName: 'Organic Oats',
      supplierWallet: supplierWallet.address,
      supplierDid,
      countryOfOrigin: 'Finland',
      originCountryCode: 'FI',
      originRegion: 'Uusimaa',
      allergenDeclaration: 'Gluten-free',
      internalQualityRemarks: 'SECRET_INTERNAL_REMARK',
    },
  });

  const { credential: supplierCompanyVc, credentialHash: supplierCredHash } =
    await issueCompanyRoleCredential(agent, {
      issuerDid: authorityDid,
      issuerOperatorChainId: CHAIN_ID,
      issuerOperatorWallet: supplierWallet.address,
      applicationReference: id('app-sup'),
      companyId: 'comp-sup',
      companyName: 'Nordic Farms Ltd',
      companyRegistrationNumber: 'FI-123456',
      registrationCountry: 'FI',
      businessAddress: 'Farm Road 1, Helsinki',
      role: CompanyRole.SUPPLIER,
      subjectDid: walletAddressToDid(supplierWallet.address),
      walletAddress: supplierWallet.address,
      ecosystemId: 'tracechain-test',
      issuanceDate: new Date((now - 60) * 1000),
      expirationDate: new Date((now + 86_400 * 30) * 1000),
    });

  const { credential: distributorCompanyVc, credentialHash: distributorCredHash } =
    await issueCompanyRoleCredential(agent, {
      issuerDid: authorityDid,
      issuerOperatorChainId: CHAIN_ID,
      issuerOperatorWallet: distributorWallet.address,
      applicationReference: id('app-dist'),
      companyId: 'comp-dist',
      companyName: 'Baltic Logistics Oy',
      companyRegistrationNumber: 'FI-654321',
      registrationCountry: 'FI',
      businessAddress: 'Port Way 2, Turku',
      role: CompanyRole.DISTRIBUTOR,
      subjectDid: walletAddressToDid(distributorWallet.address),
      walletAddress: distributorWallet.address,
      ecosystemId: 'tracechain-test',
      issuanceDate: new Date((now - 60) * 1000),
      expirationDate: new Date((now + 86_400 * 30) * 1000),
    });

  const cids = new Map<string, string>();
  let cidSeq = 1;
  const contentStore = {
    encryptAndStore: vi.fn(async (content: string) => {
      const cid = `ipfs://cid-${cidSeq++}`;
      cids.set(cid, content);
      return { cid, payload: { ciphertext: content } as any };
    }),
    decrypt: vi.fn(async (payload: any) => payload.ciphertext),
    retrieveAndDecrypt: vi.fn(async (cid: string) => {
      const val = cids.get(cid);
      if (!val) throw new Error(`CID not found: ${cid}`);
      return val;
    }),
  };

  const refsMap = new Map<string, CompanyProofReference>();
  const bindingsMap = new Map<string, { sourceHash: string; contentHash: string; cid: string }>();

  const references: CompanyProofReferences = {
    domain: { chainId: CHAIN_ID, verifyingContract: REGISTRY_ADDRESS },
    get: vi.fn(async (requestId: string) => refsMap.get(requestId)),
    list: vi.fn(async (wallet: string) =>
      [...refsMap.entries()]
        .filter(
          ([, ref]) =>
            ref.verifier.toLowerCase() === wallet.toLowerCase() ||
            ref.presenter.toLowerCase() === wallet.toLowerCase(),
        )
        .map(([requestId]) => requestId),
    ),
    binding: vi.fn(
      async (wallet: string) =>
        bindingsMap.get(wallet.toLowerCase()) ?? {
          sourceHash: ZeroHash,
          contentHash: ZeroHash,
          cid: '',
        },
    ),
    prepare: vi.fn((method, args) => ({
      chainId: CHAIN_ID,
      to: REGISTRY_ADDRESS,
      value: '0x0',
      data: JSON.stringify({ method, args }),
    })),
  };

  const applyTx = (sender: string, tx: { data: string }) => {
    const { method, args } = JSON.parse(tx.data) as { method: string; args: any[] };
    if (method === 'request') {
      const [requestId, presenter, challengeHash, expiresAt, requestHash, requestCid] = args;
      refsMap.set(requestId, {
        verifier: sender,
        presenter,
        challengeHash,
        requestHash,
        requestCid,
        expiresAt: Number(expiresAt),
        responseHash: ZeroHash,
        responseCid: '',
        status: 1,
      });
    } else if (method === 'respond') {
      const [requestId, , responseHash, responseCid] = args;
      const existing = refsMap.get(requestId)!;
      refsMap.set(requestId, { ...existing, responseHash, responseCid, status: 2 });
    } else if (method === 'review') {
      const [requestId, rejected] = args;
      const existing = refsMap.get(requestId)!;
      refsMap.set(requestId, { ...existing, status: rejected ? 4 : 3 });
    } else if (method === 'registerBinding') {
      const [sourceHash, contentHash, cid] = args;
      bindingsMap.set(sender.toLowerCase(), { sourceHash, contentHash, cid });
    }
  };

  const sessions: Record<
    string,
    { address: string; role: CompanyRole; credentialHash?: string }
  > = {
    supplier: {
      address: supplierWallet.address,
      role: CompanyRole.SUPPLIER,
      credentialHash: supplierCredHash,
    },
    distributor: {
      address: distributorWallet.address,
      role: CompanyRole.DISTRIBUTOR,
      credentialHash: distributorCredHash,
    },
    manufacturer: {
      address: manufacturerWallet.address,
      role: CompanyRole.MANUFACTURER,
    },
    outsider: {
      address: outsiderWallet.address,
      role: CompanyRole.DISTRIBUTOR,
    },
  };

  const authService = {
    getSession: vi.fn(async (sessionId?: string) => {
      const s = sessionId ? sessions[sessionId] : undefined;
      if (!s) {
        return { authenticated: false, authorizationReady: false } as any;
      }
      return {
        authenticated: true,
        authorizationReady: true,
        address: s.address,
        role: s.role,
        onChainAuthorization: s.credentialHash
          ? { status: 'AUTHORIZED', role: s.role, credentialHash: s.credentialHash }
          : undefined,
      } as any;
    }),
  };

  const gateway = {
    chainId: CHAIN_ID,
    address: '0x1111111111111111111111111111111111111111',
    read: vi.fn(async (contract: string, method: string, args: unknown[] = []) => {
      if (contract === 'stakeholders' && method === 'isAuthorized') {
        const [wallet, roleNum] = args as [string, number];
        if (wallet.toLowerCase() === supplierWallet.address.toLowerCase()) return roleNum === 2;
        if (wallet.toLowerCase() === distributorWallet.address.toLowerCase()) return roleNum === 4;
        if (wallet.toLowerCase() === manufacturerWallet.address.toLowerCase()) return roleNum === 3;
        return false;
      }
      if (contract === 'stakeholders' && method === 'credentialHashOf') {
        const [wallet] = args as [string];
        if (wallet.toLowerCase() === supplierWallet.address.toLowerCase()) return supplierCredHash;
        if (wallet.toLowerCase() === distributorWallet.address.toLowerCase())
          return distributorCredHash;
        return ZeroHash;
      }
      if (contract === 'delivery' && method === 'getRoadShipment') {
        if (args[0] === SHIPMENT_ID) {
          return {
            sender: supplierWallet.address,
            recipient: distributorWallet.address,
            batchId: BATCH_ID,
          };
        }
        return { sender: ZeroAddress, recipient: ZeroAddress };
      }
      if (contract === 'delivery' && method === 'getPosition') {
        if (args[0] === POSITION_ID) {
          return {
            position: {
              positionId: POSITION_ID,
              supplier: supplierWallet.address,
              distributor: distributorWallet.address,
              batchId: BATCH_ID,
              quantity: 10n,
            },
            available: 10n,
          };
        }
        return { position: { supplier: ZeroAddress, distributor: ZeroAddress } };
      }
      if (contract === 'orders' && method === 'getOrder') {
        if (args[0] === ORDER_ID) {
          return {
            buyer: manufacturerWallet.address,
            seller: supplierWallet.address,
            proposedBatch: BATCH_ID,
          };
        }
        return { buyer: ZeroAddress, seller: ZeroAddress };
      }
      if (contract === 'delivery' && method === 'get') {
        if (args[0] === ORDER_ID) {
          return { distributor: distributorWallet.address };
        }
        return { distributor: ZeroAddress };
      }
      if (contract === 'ingredients' && method === 'getBatch') {
        if (args[0] === BATCH_ID) {
          return {
            supplier: supplierWallet.address,
            credentialId: INGREDIENT_CRED_ID,
          };
        }
        return { supplier: ZeroAddress, credentialId: ZeroHash };
      }
      if (contract === 'credentials' && method === 'credentialIdByHash') {
        const [hash] = args as [string];
        if (hash.toLowerCase() === supplierCredHash.toLowerCase()) return id('sup-cred');
        if (hash.toLowerCase() === distributorCredHash.toLowerCase()) return id('dist-cred');
        return ZeroHash;
      }
      if (contract === 'credentials' && method === 'isCredentialValid') {
        if (args[0] === INGREDIENT_CRED_ID) return ingredientCredValid;
        return companyCredValid;
      }
      if (contract === 'credentials' && method === 'getCredential') {
        return { encryptedCid: '', status: 1, expiresAt: now + 86_400 };
      }
      throw new Error(`Unexpected read: ${contract}.${method}`);
    }),
  };

  const repository = {
    findPrivate: vi.fn(async (kind: string, key: string) => {
      if (kind === 'transfers' && key === OFFER_ID) {
        return {
          id: OFFER_ID,
          payload: {
            ciphertext: JSON.stringify({
              offerId: OFFER_ID,
              sender: supplierWallet.address,
              distributor: distributorWallet.address,
              batchId: BATCH_ID,
            }),
          } as any,
        };
      }
      return undefined;
    }),
  };

  const ingredientRecords = {
    find: vi.fn(async (batchId: string) =>
      batchId === BATCH_ID
        ? ({
            batchId: BATCH_ID,
            encryptedPayload: { ciphertext: JSON.stringify({ sdJwt: ingredientSdJwt }) },
          } as any)
        : undefined,
    ),
  };

  const companyRoleRepository = {
    list: vi.fn(async () => [
      {
        applicationId: id('app-sup'),
        applicantWallet: supplierWallet.address,
        credentialHash: supplierCredHash,
        encryptedPayload: { ciphertext: JSON.stringify(supplierCompanyVc) },
      } as any,
      {
        applicationId: id('app-dist'),
        applicantWallet: distributorWallet.address,
        credentialHash: distributorCredHash,
        encryptedPayload: { ciphertext: JSON.stringify(distributorCompanyVc) },
      } as any,
    ]),
  };

  const service = new CustodyCredentialVpService({
    authService,
    gateway,
    contentStore,
    repository,
    ingredientRecords,
    companyRoleRepository,
    references: () => references,
    agentProvider: async () => agent,
    trustedAuthorityDid: async () => authorityDid,
    ecosystemId: () => 'tracechain-test',
    clock: () => new Date(now * 1000),
  });

  return {
    service,
    applyTx,
    setNow: (value: number) => {
      now = value;
    },
    getNow: () => now,
    setIngredientValid: (valid: boolean) => {
      ingredientCredValid = valid;
    },
    setCompanyValid: (valid: boolean) => {
      companyCredValid = valid;
    },
    refsMap,
    gateway,
    ingredientRecords,
  };
}

describe('CustodyCredentialVpService', () => {
  it('enforces the permission matrix strictly across roles and resources', async () => {
    const f = await createFixture();

    // DISTRIBUTOR -> SUPPLIER allowed on CUSTODY_OFFER, SHIPMENT, CUSTODY_POSITION
    for (const [resourceType, resourceId] of [
      ['CUSTODY_OFFER', OFFER_ID],
      ['SHIPMENT', SHIPMENT_ID],
      ['CUSTODY_POSITION', POSITION_ID],
    ] as const) {
      const res = await f.service.createRequest('distributor', {
        resourceType,
        resourceId,
        holderWallet: supplierWallet.address,
        credentialKind: 'INGREDIENT_BATCH',
        purpose: 'Verify batch origin',
        requestedClaims: ['countryOfOrigin'],
      });
      expect(res.requestId).toMatch(/^0x[0-9a-f]{64}$/);
    }

    // DISTRIBUTOR -> SUPPLIER disallowed on ORDER
    await expect(
      f.service.createRequest('distributor', {
        resourceType: 'ORDER',
        resourceId: ORDER_ID,
        holderWallet: supplierWallet.address,
        credentialKind: 'COMPANY_ROLE',
        purpose: 'Check supplier',
        requestedClaims: ['companyName'],
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Non-participant DISTRIBUTOR -> 403
    await expect(
      f.service.createRequest('outsider', {
        resourceType: 'CUSTODY_OFFER',
        resourceId: OFFER_ID,
        holderWallet: supplierWallet.address,
        credentialKind: 'COMPANY_ROLE',
        purpose: 'Sneak peek',
        requestedClaims: ['companyName'],
      }),
    ).rejects.toMatchObject({ status: 403 });

    // MANUFACTURER -> SUPPLIER allowed on CUSTODY_POSITION & ORDER
    await expect(
      f.service.createRequest('manufacturer', {
        resourceType: 'CUSTODY_POSITION',
        resourceId: POSITION_ID,
        holderWallet: supplierWallet.address,
        credentialKind: 'INGREDIENT_BATCH',
        purpose: 'Verify batch',
        requestedClaims: ['countryOfOrigin'],
      }),
    ).resolves.toHaveProperty('requestId');

    await expect(
      f.service.createRequest('manufacturer', {
        resourceType: 'ORDER',
        resourceId: ORDER_ID,
        holderWallet: supplierWallet.address,
        credentialKind: 'COMPANY_ROLE',
        purpose: 'Verify supplier',
        requestedClaims: ['companyName'],
      }),
    ).resolves.toHaveProperty('requestId');

    // MANUFACTURER -> DISTRIBUTOR allowed for COMPANY_ROLE, forbidden for INGREDIENT_BATCH
    await expect(
      f.service.createRequest('manufacturer', {
        resourceType: 'ORDER',
        resourceId: ORDER_ID,
        holderWallet: distributorWallet.address,
        credentialKind: 'COMPANY_ROLE',
        purpose: 'Verify distributor',
        requestedClaims: ['companyName'],
      }),
    ).resolves.toHaveProperty('requestId');

    await expect(
      f.service.createRequest('manufacturer', {
        resourceType: 'ORDER',
        resourceId: ORDER_ID,
        holderWallet: distributorWallet.address,
        credentialKind: 'INGREDIENT_BATCH',
        purpose: 'Invalid kind',
        requestedClaims: ['countryOfOrigin'],
      }),
    ).rejects.toMatchObject({ status: 403 });

    // SUPPLIER cannot initiate requests
    await expect(
      f.service.createRequest('supplier', {
        resourceType: 'CUSTODY_OFFER',
        resourceId: OFFER_ID,
        holderWallet: distributorWallet.address,
        credentialKind: 'COMPANY_ROLE',
        purpose: 'Supplier request',
        requestedClaims: ['companyName'],
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('completes selective disclosure INGREDIENT_BATCH flow and hides undisclosed claims', async () => {
    const f = await createFixture();

    const created = await f.service.createRequest('distributor', {
      resourceType: 'CUSTODY_OFFER',
      resourceId: OFFER_ID,
      holderWallet: supplierWallet.address,
      credentialKind: 'INGREDIENT_BATCH',
      purpose: 'Verify origin country only',
      requestedClaims: ['countryOfOrigin'],
    });
    f.applyTx(distributorWallet.address, created.transaction);

    // Requester cannot call getMaterial (holder-only)
    await expect(f.service.getMaterial('distributor', created.requestId)).rejects.toMatchObject({
      status: 403,
    });

    const material = await f.service.getMaterial('supplier', created.requestId);
    expect(material.credentialKind).toBe('INGREDIENT_BATCH');
    expect(material.claims.countryOfOrigin).toBe('Finland');
    // Secret undisclosed claim must NOT be in the selectively disclosed SD-JWT
    expect(material.claims.internalQualityRemarks).toBeUndefined();

    const vp = await signWalletPresentation(
      supplierWallet,
      material.sdJwt,
      material.walletContext,
    );
    const responded = await f.service.respond('supplier', created.requestId, vp);
    f.applyTx(supplierWallet.address, responded.transaction);

    // While SUBMITTED (not yet verified), listRequests must NOT expose disclosedClaims
    const listedSubmitted = await f.service.listRequests('distributor');
    expect(listedSubmitted.requests).toHaveLength(1);
    expect(listedSubmitted.requests[0]!.status).toBe('SUBMITTED');
    expect(listedSubmitted.requests[0]!.disclosedClaims).toBeUndefined();

    // Holder cannot call verify (requester-only)
    await expect(f.service.verify('supplier', created.requestId)).rejects.toMatchObject({
      status: 403,
    });

    const verified = await f.service.verify('distributor', created.requestId);
    expect(verified.status).toBe('VERIFIED');
    if (verified.status === 'VERIFIED') {
      expect(verified.disclosedClaims.countryOfOrigin).toBe('Finland');
      expect(verified.disclosedClaims.internalQualityRemarks).toBeUndefined();
    }
    f.applyTx(distributorWallet.address, verified.transaction);

    const listedVerified = await f.service.listRequests('distributor');
    expect(listedVerified.requests[0]!.status).toBe('VERIFIED');
    expect(listedVerified.requests[0]!.disclosedClaims?.countryOfOrigin).toBe('Finland');
    expect(listedVerified.requests[0]!.disclosedClaims?.internalQualityRemarks).toBeUndefined();
  });

  it('completes COMPANY_ROLE flow with wallet attestation binding and verifies revocation', async () => {
    const f = await createFixture();

    const created = await f.service.createRequest('manufacturer', {
      resourceType: 'ORDER',
      resourceId: ORDER_ID,
      holderWallet: distributorWallet.address,
      credentialKind: 'COMPANY_ROLE',
      purpose: 'Verify distributor registration',
      requestedClaims: ['companyName', 'companyRegistrationNumber'],
    });
    f.applyTx(manufacturerWallet.address, created.transaction);

    const material = await f.service.getMaterial('distributor', created.requestId);
    expect(material.credentialKind).toBe('COMPANY_ROLE');
    expect(material.bindingTransaction).toBeDefined();
    expect(material.claims.companyName).toBe('Baltic Logistics Oy');
    f.applyTx(distributorWallet.address, material.bindingTransaction!);

    const vp = await signWalletPresentation(
      distributorWallet,
      material.sdJwt,
      material.walletContext,
    );
    const responded = await f.service.respond('distributor', created.requestId, vp);
    f.applyTx(distributorWallet.address, responded.transaction);

    const verified = await f.service.verify('manufacturer', created.requestId);
    expect(verified.status).toBe('VERIFIED');
    f.applyTx(manufacturerWallet.address, verified.transaction);

    // If credential is later revoked on-chain, verify & listRequests report REVOKED
    f.setCompanyValid(false);
    const reVerified = await f.service.verify('manufacturer', created.requestId);
    expect(reVerified.status).toBe('REVOKED');
    const listed = await f.service.listRequests('manufacturer');
    expect(listed.requests[0]!.status).toBe('REVOKED');
    expect(listed.requests[0]!.disclosedClaims).toBeUndefined();
  });

  it('rejects tampered challenge, expired requests, and unauthorized rejections', async () => {
    const f = await createFixture();

    const created = await f.service.createRequest('distributor', {
      resourceType: 'SHIPMENT',
      resourceId: SHIPMENT_ID,
      holderWallet: supplierWallet.address,
      credentialKind: 'INGREDIENT_BATCH',
      purpose: 'Challenge & expiry check',
      requestedClaims: ['countryOfOrigin'],
    });
    f.applyTx(distributorWallet.address, created.transaction);

    const material = await f.service.getMaterial('supplier', created.requestId);
    const tamperedVp = await signWalletPresentation(supplierWallet, material.sdJwt, {
      ...material.walletContext,
      challenge: 'wrong-challenge',
    });

    await expect(
      f.service.respond('supplier', created.requestId, tamperedVp),
    ).rejects.toMatchObject({ status: 400 });

    // Unauthorized reject by requester -> 403
    await expect(f.service.reject('distributor', created.requestId)).rejects.toMatchObject({
      status: 403,
    });

    // Authorized reject by holder -> returns review(requestId, true)
    const rejected = await f.service.reject('supplier', created.requestId);
    f.applyTx(supplierWallet.address, rejected.transaction);
    expect((await f.service.listRequests('distributor')).requests[0]!.status).toBe('REJECTED');

    // Expired request
    const created2 = await f.service.createRequest('distributor', {
      resourceType: 'SHIPMENT',
      resourceId: SHIPMENT_ID,
      holderWallet: supplierWallet.address,
      credentialKind: 'INGREDIENT_BATCH',
      purpose: 'Expiry check',
      requestedClaims: ['countryOfOrigin'],
      expiresAt: f.getNow() + 60,
    });
    f.applyTx(distributorWallet.address, created2.transaction);
    f.setNow(f.getNow() + 120);
    await expect(f.service.getMaterial('supplier', created2.requestId)).rejects.toMatchObject({
      status: 409,
      code: 'PRESENTATION_REQUEST_EXPIRED',
    });
    const listed2 = await f.service.listRequests('distributor');
    expect(listed2.requests.find((r) => r.requestId === created2.requestId)?.status).toBe(
      'EXPIRED',
    );
  });

  it('builds credentialPanel merging mandatory ingredient, optional company roles, and VP status', () => {
    const panel = buildCredentialPanel({
      resourceType: 'CUSTODY_OFFER',
      resourceId: OFFER_ID,
      batchId: BATCH_ID,
      supplierWallet: supplierWallet.address,
      ingredientCredential: {
        batchId: BATCH_ID,
        credentialId: INGREDIENT_CRED_ID,
        attached: true,
        status: 'ACTIVE',
        valid: true,
      },
      companyCredentials: [
        {
          wallet: supplierWallet.address,
          roleLabel: 'Supplier',
          credentialId: id('sup-cred'),
          attached: true,
          status: 'ACTIVE',
        },
        {
          wallet: distributorWallet.address,
          roleLabel: 'Distributor',
          credentialId: null,
          attached: false,
          status: null,
        },
      ],
      vpRequests: [
        {
          requestId: id('vp-1'),
          status: 'VERIFIED',
          resourceType: 'CUSTODY_OFFER',
          resourceId: OFFER_ID,
          credentialKind: 'INGREDIENT_BATCH',
          batchId: BATCH_ID,
          requester: distributorWallet.address,
          requesterRole: 'DISTRIBUTOR',
          holderWallet: supplierWallet.address,
          holderRole: 'SUPPLIER',
          purpose: 'Verify origin',
          requestedClaims: ['countryOfOrigin'],
          expiresAt: 9999999999,
          disclosedClaims: { countryOfOrigin: 'Finland' },
        },
        {
          requestId: id('vp-2'),
          status: 'REQUESTED',
          resourceType: 'CUSTODY_OFFER',
          resourceId: OFFER_ID,
          credentialKind: 'COMPANY_ROLE',
          requester: distributorWallet.address,
          requesterRole: 'DISTRIBUTOR',
          holderWallet: supplierWallet.address,
          holderRole: 'SUPPLIER',
          purpose: 'Verify company',
          requestedClaims: ['companyName'],
          expiresAt: 9999999999,
        },
      ],
    });

    expect(panel.counts).toEqual({ attached: 2, pendingVp: 1, verified: 1 });
    expect(panel.items).toHaveLength(3);
    expect(panel.items[0]).toMatchObject({
      credentialKind: 'INGREDIENT_BATCH',
      mandatory: true,
      vpStatus: 'VERIFIED',
      disclosedClaims: { countryOfOrigin: 'Finland' },
    });
    expect(panel.items[1]).toMatchObject({
      credentialKind: 'COMPANY_ROLE',
      holderRole: 'SUPPLIER',
      mandatory: false,
      vpStatus: 'REQUESTED',
    });
    expect(panel.items[2]).toMatchObject({
      credentialKind: 'COMPANY_ROLE',
      holderRole: 'DISTRIBUTOR',
      attached: false,
      vpStatus: 'NOT_REQUESTED',
    });
  });

  it('serves /credential-vp routes via Express router', async () => {
    const f = await createFixture();
    const mockOrdersService = {
      listCustodyCredentialVp: (s: string | undefined, filter: any) =>
        f.service.listRequests(s, filter),
      requestCustodyCredentialVp: (s: string | undefined, input: any) =>
        f.service.createRequest(s, input),
      getCustodyCredentialVpMaterial: (s: string | undefined, id: string) =>
        f.service.getMaterial(s, id),
      respondCustodyCredentialVp: (s: string | undefined, id: string, p: string) =>
        f.service.respond(s, id, p),
      verifyCustodyCredentialVp: (s: string | undefined, id: string) => f.service.verify(s, id),
      rejectCustodyCredentialVp: (s: string | undefined, id: string) => f.service.reject(s, id),
    } as unknown as OrdersService;

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.cookies = { sid: req.header('x-session') };
      next();
    });
    app.use('/api/orders', createOrdersRouter(() => mockOrdersService, 'sid'));

    const reqRes = await request(app)
      .post('/api/orders/credential-vp/request')
      .set('x-session', 'distributor')
      .send({
        resourceType: 'CUSTODY_OFFER',
        resourceId: OFFER_ID,
        holderWallet: supplierWallet.address,
        credentialKind: 'INGREDIENT_BATCH',
        purpose: 'Router test',
        requestedClaims: ['countryOfOrigin'],
      });
    expect(reqRes.status).toBe(200);
    f.applyTx(distributorWallet.address, reqRes.body.transaction);

    const listRes = await request(app)
      .get('/api/orders/credential-vp')
      .set('x-session', 'distributor');
    expect(listRes.status).toBe(200);
    expect(listRes.body.requests).toHaveLength(1);
    expect(listRes.body.requests[0].kind).toBeUndefined();
    expect(CUSTODY_CREDENTIAL_VP_KIND).toBe('custody-credential-vp');

    const rejectRes = await request(app)
      .post(`/api/orders/credential-vp/${reqRes.body.requestId}/reject`)
      .set('x-session', 'supplier');
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.transaction).toBeDefined();

    const badReqRes = await request(app)
      .post('/api/orders/credential-vp/request')
      .set('x-session', 'supplier')
      .send({
        resourceType: 'CUSTODY_OFFER',
        resourceId: OFFER_ID,
        holderWallet: distributorWallet.address,
        credentialKind: 'COMPANY_ROLE',
        purpose: 'Forbidden',
        requestedClaims: ['companyName'],
      });
    expect(badReqRes.status).toBe(403);
  });

  it('keeps VERIFIED status after request deadline expires while still enforcing credential exp and revocation', async () => {
    const f = await createFixture();
    const created = await f.service.createRequest('distributor', {
      resourceType: 'CUSTODY_OFFER',
      resourceId: OFFER_ID,
      holderWallet: supplierWallet.address,
      credentialKind: 'INGREDIENT_BATCH',
      purpose: 'Post-deadline persistence',
      requestedClaims: ['countryOfOrigin'],
      expiresAt: f.getNow() + 120,
    });
    f.applyTx(distributorWallet.address, created.transaction);

    const material = await f.service.getMaterial('supplier', created.requestId);
    const vp = await signWalletPresentation(supplierWallet, material.sdJwt, material.walletContext);
    const responded = await f.service.respond('supplier', created.requestId, vp);
    f.applyTx(supplierWallet.address, responded.transaction);

    const verified = await f.service.verify('distributor', created.requestId);
    expect(verified.status).toBe('VERIFIED');
    f.applyTx(distributorWallet.address, verified.transaction);

    // Advance past request.expiresAt (but before credential exp at +30 days)
    f.setNow(created.expiresAt + 600);
    const listedAfterDeadline = await f.service.listRequests('distributor');
    expect(listedAfterDeadline.requests[0]!.status).toBe('VERIFIED');
    expect(listedAfterDeadline.requests[0]!.disclosedClaims?.countryOfOrigin).toBe('Finland');

    // Advance past credential exp (+30 days)
    f.setNow(created.expiresAt + 86_400 * 35);
    const listedAfterCredExp = await f.service.listRequests('distributor');
    expect(listedAfterCredExp.requests[0]!.status).toBe('VERIFICATION_FAILED');
  });

  it('expands ingredient certifications in getMaterial and verifies presentation', async () => {
    const f = await createFixture();
    const supplierDid = (
      await createOrGetSupplierIssuerDid(agent, supplierWallet.address)
    ).identifier.did;
    const certUuid = '11111111-1111-4111-8111-111111111111';
    const certKey = `certification_${certUuid.replaceAll('-', '')}`;
    const certEntry = {
      id: certUuid,
      name: 'Organic EU',
      issuer: 'Evira',
      reference: 'ORG-001',
      issueDate: '2026-01-01',
      expiryDate: '2028-01-01',
      noExpiry: false,
      scope: 'Ingredient' as const,
      scopeReference: 'Organic Oats',
    };
    const certSdJwt = await issueIngredientSdJwt(agent, {
      issuerDid: supplierDid,
      holderWallet: supplierWallet.address,
      issuedAt: f.getNow() - 60,
      expiresAt: f.getNow() + 86_400 * 30,
      claims: {
        credentialModel: 'batch-v1',
        credentialId: `urn:tracechain:ingredient:${BATCH_ID}`,
        batchId: BATCH_ID,
        batchReference: BATCH_REF,
        ecosystemId: 'tracechain-test',
        chainId: CHAIN_ID,
        credentialRegistry: CREDENTIAL_REGISTRY,
        batchRegistry: BATCH_REGISTRY,
        ingredientName: 'Organic Oats',
        supplierWallet: supplierWallet.address,
        supplierDid,
        [certKey]: certEntry,
      },
    });
    (f.ingredientRecords.find as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      batchId: BATCH_ID,
      encryptedPayload: { ciphertext: JSON.stringify({ sdJwt: certSdJwt }) },
    });

    const created = await f.service.createRequest('distributor', {
      resourceType: 'SHIPMENT',
      resourceId: SHIPMENT_ID,
      holderWallet: supplierWallet.address,
      credentialKind: 'INGREDIENT_BATCH',
      purpose: 'Verify certifications',
      requestedClaims: ['certifications'],
    });
    f.applyTx(distributorWallet.address, created.transaction);

    const material = await f.service.getMaterial('supplier', created.requestId);
    expect(material.claims[certKey]).toEqual(certEntry);

    const vp = await signWalletPresentation(supplierWallet, material.sdJwt, material.walletContext);
    const responded = await f.service.respond('supplier', created.requestId, vp);
    f.applyTx(supplierWallet.address, responded.transaction);

    const verified = await f.service.verify('distributor', created.requestId);
    expect(verified.status).toBe('VERIFIED');
    expect(verified.disclosedClaims?.[certKey]).toEqual(certEntry);
  });

  it('pairs companyRegistrationNumber and registrationCountry in COMPANY_ROLE getMaterial', async () => {
    const f = await createFixture();
    const created = await f.service.createRequest('manufacturer', {
      resourceType: 'ORDER',
      resourceId: ORDER_ID,
      holderWallet: distributorWallet.address,
      credentialKind: 'COMPANY_ROLE',
      purpose: 'Verify company registration',
      requestedClaims: ['companyRegistrationNumber'],
    });
    f.applyTx(manufacturerWallet.address, created.transaction);

    const material = await f.service.getMaterial('distributor', created.requestId);
    expect(material.requestedClaims).toEqual(
      expect.arrayContaining(['companyRegistrationNumber', 'registrationCountry']),
    );
    expect(material.claims.companyRegistrationNumber).toBe('FI-654321');
    expect(material.claims.registrationCountry).toBe('FI');
  });

  it('rejects mismatched input.batchId, filters buildCredentialPanel by batchId, and sets canRequestVp', async () => {
    const f = await createFixture();
    await expect(
      f.service.createRequest('distributor', {
        resourceType: 'CUSTODY_OFFER',
        resourceId: OFFER_ID,
        holderWallet: supplierWallet.address,
        credentialKind: 'INGREDIENT_BATCH',
        batchId: id('wrong-batch'),
        purpose: 'Wrong batch',
        requestedClaims: ['countryOfOrigin'],
      }),
    ).rejects.toMatchObject({ code: 'BATCH_MISMATCH', status: 400 });

    const panel = buildCredentialPanel({
      resourceType: 'ORDER',
      resourceId: ORDER_ID,
      batchId: BATCH_ID,
      supplierWallet: supplierWallet.address,
      actorRole: CompanyRole.MANUFACTURER,
      ingredientCredential: {
        batchId: BATCH_ID,
        credentialId: INGREDIENT_CRED_ID,
        attached: true,
        status: 'ACTIVE',
        valid: true,
      },
      companyCredentials: [
        {
          wallet: supplierWallet.address,
          roleLabel: 'Supplier',
          credentialId: id('sup-cred'),
          attached: true,
          status: 'ACTIVE',
        },
        {
          wallet: distributorWallet.address,
          roleLabel: 'Distributor',
          credentialId: id('dist-cred'),
          attached: true,
          status: 'ACTIVE',
        },
        {
          wallet: manufacturerWallet.address,
          roleLabel: 'Manufacturer',
          credentialId: null,
          attached: false,
          status: null,
        },
      ],
      vpRequests: [
        {
          requestId: id('stale-batch-vp'),
          status: 'VERIFIED',
          resourceType: 'ORDER',
          resourceId: ORDER_ID,
          credentialKind: 'INGREDIENT_BATCH',
          batchId: id('other-batch'),
          requester: manufacturerWallet.address,
          requesterRole: 'MANUFACTURER',
          holderWallet: supplierWallet.address,
          holderRole: 'SUPPLIER',
          purpose: 'Old batch',
          requestedClaims: ['countryOfOrigin'],
          expiresAt: 9999999999,
          disclosedClaims: { countryOfOrigin: 'Sweden' },
        },
      ],
    });

    expect(panel.items[0]!.vpStatus).toBe('NOT_REQUESTED');
    expect(panel.items[0]!.canRequestVp).toBe(true);
    expect(panel.items[1]!.canRequestVp).toBe(true);
    expect(panel.items[2]!.canRequestVp).toBe(true);
    expect(panel.items[3]!.canRequestVp).toBe(false);
  });

  it('fails closed when credentialIdByHash is missing or isCredentialValid throws', async () => {
    const f = await createFixture();
    const created = await f.service.createRequest('manufacturer', {
      resourceType: 'ORDER',
      resourceId: ORDER_ID,
      holderWallet: distributorWallet.address,
      credentialKind: 'COMPANY_ROLE',
      purpose: 'Fail closed check',
      requestedClaims: ['companyName'],
    });
    f.applyTx(manufacturerWallet.address, created.transaction);

    const origRead = f.gateway.read;
    f.gateway.read = vi.fn(async (contract: string, method: string, args: unknown[] = []) => {
      if (contract === 'credentials' && method === 'credentialIdByHash') return ZeroHash;
      return origRead(contract, method, args);
    }) as any;

    await expect(f.service.getMaterial('distributor', created.requestId)).rejects.toMatchObject({
      code: 'COMPANY_CREDENTIAL_REVOKED',
      status: 409,
    });

    f.gateway.read = vi.fn(async (contract: string, method: string, args: unknown[] = []) => {
      if (contract === 'credentials' && method === 'isCredentialValid') {
        throw new Error('RPC unavailable');
      }
      return origRead(contract, method, args);
    }) as any;

    await expect(f.service.getMaterial('distributor', created.requestId)).rejects.toMatchObject({
      code: 'COMPANY_CREDENTIAL_REVOKED',
      status: 409,
    });
  });

  it('rejects backdated signedAt before request.createdAt in respond', async () => {
    const f = await createFixture();
    const created = await f.service.createRequest('distributor', {
      resourceType: 'CUSTODY_OFFER',
      resourceId: OFFER_ID,
      holderWallet: supplierWallet.address,
      credentialKind: 'INGREDIENT_BATCH',
      purpose: 'Backdated timestamp check',
      requestedClaims: ['countryOfOrigin'],
    });
    f.applyTx(distributorWallet.address, created.transaction);

    const material = await f.service.getMaterial('supplier', created.requestId);
    const backdatedVp = await signWalletPresentation(supplierWallet, material.sdJwt, {
      ...material.walletContext,
      issuedAt: f.getNow() - 10,
    });

    await expect(
      f.service.respond('supplier', created.requestId, backdatedVp),
    ).rejects.toMatchObject({ code: 'PRESENTATION_INVALID', status: 400 });
  });
});
