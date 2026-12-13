import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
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
  createOrGetManufacturerIssuerDid,
  createOrGetSupplierIssuerDid,
  createTraceChainAgent,
  findManufacturerIssuerDid,
  findSupplierIssuerDid,
  issueBatchSdJwt,
  issueCompanyRoleCredential,
  issueIngredientSdJwt,
  presentBatchSdJwt,
  presentIngredientSdJwt,
  walletAddressToDid,
  type TraceChainAgent,
} from '@tracechain/ssi';
import {
  Wallet,
  ZeroAddress,
  ZeroHash,
  computeAddress,
  encodeBytes32String,
  getAddress,
  id,
  isAddress,
} from 'ethers';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  CompanyProofReference,
  CompanyProofReferences,
} from '../production-flow/company-proof.gateway.js';
import {
  buildCredentialPanel,
  CUSTODY_CREDENTIAL_VP_KIND,
  CustodyCredentialVpError,
  CustodyCredentialVpService,
  resolveProductCredential,
  clearDisplayVerifications,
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
const retailerWallet = Wallet.createRandom();
const outsiderWallet = Wallet.createRandom();

const REGISTRY_ADDRESS = '0x9999999999999999999999999999999999999999';
const CREDENTIAL_REGISTRY = '0x8888888888888888888888888888888888888888';
const BATCH_REGISTRY = '0x7777777777777777777777777777777777777777';
const PRODUCT_REGISTRY = '0x6666666666666666666666666666666666666666';
const CHAIN_ID = 11155111;

const OFFER_ID = id('custody-offer-1');
const SHIPMENT_ID = id('shipment-1');
const POSITION_ID = id('position-1');
const ORDER_ID = id('order-1');
const PRODUCT_ORDER_ID = id('product-order-1');
const RETAILER_ORDER_ID = id('retailer-order-1');
const PRODUCT_TRANSFER_ID = id('product-transfer-1');
const BATCH_REF = 'BATCH-REF-001';
const BATCH_ID = id(BATCH_REF);
const PRODUCT_BATCH_REF = 'PROD-BATCH-001';
const PRODUCT_BATCH_ID = id(PRODUCT_BATCH_REF);
const INGREDIENT_CRED_ID = id('ingredient-cred-1');
const PRODUCT_CRED_ID = id('product-cred-1');

function createEthrResolverOverrides() {
  return {
    ethr: async (did: string, parsed: { id: string }) => {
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
  };
}

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'tracechain-custody-vp-'));
  agent = await createTraceChainAgent({
    chainId: CHAIN_ID,
    networkName: 'sepolia',
    kmsSecretKey: '8'.repeat(64),
    rpcUrl: 'https://example.invalid',
    publicStorePath: join(tempDir, 'public.json'),
    privateKeyStorePath: join(tempDir, 'private.json'),
    resolverOverrides: createEthrResolverOverrides(),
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
  let missingCompanyCid = false;
  let missingIngredientCid = false;

  const supplierDid = (await createOrGetSupplierIssuerDid(agent, supplierWallet.address)).identifier
    .did;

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

  const { credential: manufacturerCompanyVc, credentialHash: manufacturerCredHash } =
    await issueCompanyRoleCredential(agent, {
      issuerDid: authorityDid,
      issuerOperatorChainId: CHAIN_ID,
      issuerOperatorWallet: manufacturerWallet.address,
      applicationReference: id('app-mfg'),
      companyId: 'comp-mfg',
      companyName: 'Arctic Bakery Oy',
      companyRegistrationNumber: 'FI-998877',
      registrationCountry: 'FI',
      businessAddress: 'Mill Road 3, Tampere',
      role: CompanyRole.MANUFACTURER,
      subjectDid: walletAddressToDid(manufacturerWallet.address),
      walletAddress: manufacturerWallet.address,
      ecosystemId: 'tracechain-test',
      issuanceDate: new Date((now - 60) * 1000),
      expirationDate: new Date((now + 86_400 * 30) * 1000),
    });

  const manufacturerDid = await createOrGetManufacturerIssuerDid(agent, manufacturerWallet.address);
  const productProducedAt = now - 120;
  const productExpiresAt = now + 86_400 * 30;
  const productIngredientLinks = [{ batchId: BATCH_ID, quantity: '50' }];
  const productSdJwt = await issueBatchSdJwt(agent, {
    issuerDid: manufacturerDid,
    issuedAt: now - 60,
    claims: {
      credentialId: PRODUCT_CRED_ID,
      credentialModel: 'batch-v1',
      ecosystemId: 'tracechain-test',
      chainId: CHAIN_ID,
      credentialRegistry: CREDENTIAL_REGISTRY,
      batchRegistry: PRODUCT_REGISTRY,
      batchKind: 'product',
      batchId: PRODUCT_BATCH_ID,
      issuerWallet: manufacturerWallet.address,
      batchReference: PRODUCT_BATCH_REF,
      name: 'Nordic Oat Loaf',
      totalRegisteredQuantity: '200',
      unit: 'box',
      producedAt: productProducedAt,
      expiresAt: productExpiresAt,
      category: 'Bakery',
      productionLocationName: 'Tampere Secret Mill',
      ingredientLinks: productIngredientLinks,
    },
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

  const companyCids = new Map([
    [id('sup-cred'), (await contentStore.encryptAndStore(JSON.stringify(supplierCompanyVc))).cid],
    [
      id('dist-cred'),
      (await contentStore.encryptAndStore(JSON.stringify(distributorCompanyVc))).cid,
    ],
    [
      id('mfg-cred'),
      (await contentStore.encryptAndStore(JSON.stringify(manufacturerCompanyVc))).cid,
    ],
  ]);
  const ingredientCredCid = (
    await contentStore.encryptAndStore(JSON.stringify({ sdJwt: ingredientSdJwt }))
  ).cid;

  let currentIngredientSdJwt = ingredientSdJwt;
  const productCredCid = (
    await contentStore.encryptAndStore(
      JSON.stringify({ version: 1, model: 'batch-v1', sdJwt: productSdJwt }),
    )
  ).cid;
  const productMetadataJson = JSON.stringify({
    batchReference: PRODUCT_BATCH_REF,
    productName: 'Nordic Oat Loaf',
    unit: 'box',
    category: 'Bakery',
    productionLocationName: 'Tampere Secret Mill',
    ingredientLinks: productIngredientLinks,
    batchCredential: {
      model: 'batch-v1',
      credentialId: PRODUCT_CRED_ID,
      credentialHash: sha256(productSdJwt),
      encryptedCredentialCid: productCredCid,
      credentialRegistry: CREDENTIAL_REGISTRY,
    },
  });
  const productMetadataHash = sha256(productMetadataJson);
  const productPublicCid = (await contentStore.encryptAndStore(productMetadataJson)).cid;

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

  const sessions: Record<string, { address: string; role: CompanyRole; credentialHash?: string }> =
    {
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
        credentialHash: manufacturerCredHash,
      },
      retailer: {
        address: retailerWallet.address,
        role: CompanyRole.RETAILER,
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
        if (wallet.toLowerCase() === retailerWallet.address.toLowerCase()) return roleNum === 5;
        return false;
      }
      if (contract === 'stakeholders' && method === 'credentialHashOf') {
        const [wallet] = args as [string];
        if (wallet.toLowerCase() === supplierWallet.address.toLowerCase()) return supplierCredHash;
        if (wallet.toLowerCase() === distributorWallet.address.toLowerCase())
          return distributorCredHash;
        if (wallet.toLowerCase() === manufacturerWallet.address.toLowerCase())
          return manufacturerCredHash;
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
        if (args[0] === PRODUCT_ORDER_ID) {
          return {
            buyer: distributorWallet.address,
            seller: manufacturerWallet.address,
            proposedBatch: PRODUCT_BATCH_ID,
          };
        }
        if (args[0] === RETAILER_ORDER_ID) {
          return {
            buyer: retailerWallet.address,
            seller: distributorWallet.address,
            proposedBatch: PRODUCT_BATCH_ID,
          };
        }
        return { buyer: ZeroAddress, seller: ZeroAddress };
      }
      if (contract === 'orders' && method === 'requestedBatch') {
        if (args[0] === PRODUCT_ORDER_ID || args[0] === RETAILER_ORDER_ID) return PRODUCT_BATCH_ID;
        if (args[0] === ORDER_ID) return BATCH_ID;
        return ZeroHash;
      }
      if (contract === 'orders' && method === 'products') {
        return PRODUCT_REGISTRY;
      }
      if (contract === 'delivery' && method === 'get') {
        if (args[0] === ORDER_ID) {
          return { distributor: distributorWallet.address };
        }
        return { distributor: ZeroAddress };
      }
      if (contract === 'productDelivery' && method === 'get') {
        if (args[0] === RETAILER_ORDER_ID) {
          return { mode: 1, distributor: distributorWallet.address };
        }
        return { mode: 0, distributor: ZeroAddress };
      }
      if (contract === 'delivery' && method === 'custodyOrders') {
        return { positionId: ZeroHash };
      }
      if (contract === 'custody' && method === 'transferOrder') {
        return args[0] === id('stock-transfer') ? PRODUCT_ORDER_ID : ZeroHash;
      }
      if (contract === 'custody' && method === 'getTransfer') {
        if (args[0] === id('stock-transfer') || args[0] === id('resale-transfer')) {
          return {
            productBatchId: PRODUCT_BATCH_ID,
            sender: distributorWallet.address,
            recipient: retailerWallet.address,
          };
        }
        if (args[0] === PRODUCT_TRANSFER_ID) {
          return {
            productBatchId: PRODUCT_BATCH_ID,
            sender: manufacturerWallet.address,
            recipient: distributorWallet.address,
          };
        }
        return { productBatchId: ZeroHash, sender: ZeroAddress, recipient: ZeroAddress };
      }
      if (contract === 'products' && method === 'getProduct') {
        if (args[0] === PRODUCT_BATCH_ID) {
          return {
            manufacturer: manufacturerWallet.address,
            metadataHash: productMetadataHash,
            publicCid: productPublicCid,
            totalQuantity: 200n,
            unit: encodeBytes32String('box'),
            producedAt: BigInt(productProducedAt),
            expiresAt: BigInt(productExpiresAt),
            status: 1,
          };
        }
        return { manufacturer: ZeroAddress };
      }
      if (contract === 'products' && method === 'isTransferable') {
        return args[0] === PRODUCT_BATCH_ID;
      }
      if (contract === 'products' && method === 'getIngredientLinks') {
        if (args[0] === PRODUCT_BATCH_ID) return productIngredientLinks;
        return [];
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
        if (hash.toLowerCase() === manufacturerCredHash.toLowerCase()) return id('mfg-cred');
        return ZeroHash;
      }
      if (contract === 'credentials' && method === 'isCredentialValid') {
        if (args[0] === INGREDIENT_CRED_ID) return ingredientCredValid;
        if (args[0] === PRODUCT_CRED_ID) return true;
        return companyCredValid;
      }
      if (contract === 'credentials' && method === 'getCredential') {
        const credentialId = args[0] as string;
        const encryptedCid =
          credentialId === INGREDIENT_CRED_ID
            ? missingIngredientCid
              ? ''
              : ingredientCredCid
            : missingCompanyCid && credentialId === id('dist-cred')
              ? ''
              : (companyCids.get(credentialId) ?? '');
        if (credentialId === INGREDIENT_CRED_ID) {
          return {
            issuer: supplierWallet.address,
            subject: supplierWallet.address,
            credentialType: 2,
            credentialHash: sha256(currentIngredientSdJwt),
            encryptedCid,
            status: 1,
            expiresAt: now + 86_400 * 30,
          };
        }
        if (credentialId === PRODUCT_CRED_ID) {
          return {
            issuer: manufacturerWallet.address,
            subject: manufacturerWallet.address,
            credentialType: 4,
            credentialHash: sha256(productSdJwt),
            encryptedCid: productCredCid,
            status: 1,
            expiresAt: productExpiresAt,
          };
        }
        return {
          encryptedCid,
          status: 1,
          expiresAt: now + 86_400,
        };
      }
      // Unmocked reads behave like a contract revert (record not found), not an RPC outage.
      throw Object.assign(new Error(`Unexpected read: ${contract}.${method}`), {
        code: 'CALL_EXCEPTION',
      });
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
      {
        applicationId: id('app-mfg'),
        applicantWallet: manufacturerWallet.address,
        credentialHash: manufacturerCredHash,
        encryptedPayload: { ciphertext: JSON.stringify(manufacturerCompanyVc) },
      } as any,
    ]),
  };

  let currentAgent = agent;
  const service = new CustodyCredentialVpService({
    authService,
    gateway,
    contentStore,
    repository,
    ingredientRecords,
    companyRoleRepository,
    references: () => references,
    agentProvider: async () => currentAgent,
    trustedAuthorityDid: async () => authorityDid,
    ecosystemId: () => 'tracechain-test',
    clock: () => new Date(now * 1000),
  });

  return {
    service,
    applyTx,
    setAgent: (nextAgent: TraceChainAgent) => {
      currentAgent = nextAgent;
    },
    manufacturerDid,
    setNow: (value: number) => {
      now = value;
      clearDisplayVerifications();
    },
    getNow: () => now,
    setIngredientValid: (valid: boolean) => {
      ingredientCredValid = valid;
      clearDisplayVerifications(); // a real revocation is a confirmed event that clears the display memo
    },
    setCompanyValid: (valid: boolean) => {
      companyCredValid = valid;
      clearDisplayVerifications();
    },
    setMissingCompanyCid: (missing: boolean) => {
      missingCompanyCid = missing;
    },
    setMissingIngredientCid: (missing: boolean) => {
      missingIngredientCid = missing;
    },
    setIngredientSdJwt: (sdJwt: string) => {
      currentIngredientSdJwt = sdJwt;
      cids.set(ingredientCredCid, JSON.stringify({ sdJwt }));
      (ingredientRecords.find as ReturnType<typeof vi.fn>).mockResolvedValue({
        batchId: BATCH_ID,
        encryptedPayload: { ciphertext: JSON.stringify({ sdJwt }) },
      });
    },
    refsMap,
    gateway,
    ingredientRecords,
    companyRoleRepository,
    contentStore,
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

    // DISTRIBUTOR -> SUPPLIER on ORDER: company yes, product batch no
    await expect(
      f.service.createRequest('distributor', {
        resourceType: 'ORDER',
        resourceId: ORDER_ID,
        holderWallet: supplierWallet.address,
        credentialKind: 'PRODUCT_BATCH',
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

    // SUPPLIER may not request a batch credential from the Distributor
    await expect(
      f.service.createRequest('supplier', {
        resourceType: 'CUSTODY_OFFER',
        resourceId: OFFER_ID,
        holderWallet: distributorWallet.address,
        credentialKind: 'INGREDIENT_BATCH',
        purpose: 'Supplier request',
        requestedClaims: ['companyName'],
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('resolves custody offer participants from the on-chain registry without a local journal', async () => {
    const f = await createFixture();
    const origRead = f.gateway.read;
    f.gateway.read = vi.fn(async (contract: string, method: string, args: unknown[] = []) => {
      if (contract === 'custodyOffers' && method === 'getOffer')
        return {
          status: 1n,
          kind: 1n,
          sender: supplierWallet.address,
          distributor: distributorWallet.address,
          batchId: BATCH_ID,
        };
      return origRead(contract, method, args);
    }) as typeof f.gateway.read;
    await expect(
      f.service.createRequest('distributor', {
        resourceType: 'CUSTODY_OFFER',
        resourceId: ORDER_ID,
        holderWallet: supplierWallet.address,
        credentialKind: 'COMPANY_ROLE',
        purpose: 'Verify company',
        requestedClaims: ['companyName'],
      }),
    ).resolves.toHaveProperty('requestId');
  });

  it('reports a chain outage as 503, not as a missing resource', async () => {
    const f = await createFixture();
    f.gateway.read = vi.fn(async () => {
      throw new Error('network down');
    }) as typeof f.gateway.read;
    await expect(
      f.service.createRequest('distributor', {
        resourceType: 'CUSTODY_OFFER',
        resourceId: ORDER_ID,
        holderWallet: supplierWallet.address,
        credentialKind: 'COMPANY_ROLE',
        purpose: 'Verify company',
        requestedClaims: ['companyName'],
      }),
    ).rejects.toMatchObject({ status: 503, code: 'CHAIN_UNAVAILABLE' });
  });

  it('lets all three ingredient order parties ask each other for company identity', async () => {
    const f = await createFixture();
    for (const [session, holder] of [
      ['supplier', distributorWallet.address],
      ['supplier', manufacturerWallet.address],
      ['distributor', supplierWallet.address],
      ['distributor', manufacturerWallet.address],
      ['manufacturer', supplierWallet.address],
      ['manufacturer', distributorWallet.address],
    ] as const) {
      await expect(
        f.service.createRequest(session, {
          resourceType: 'ORDER',
          resourceId: ORDER_ID,
          holderWallet: holder,
          credentialKind: 'COMPANY_ROLE',
          purpose: 'Verify company',
          requestedClaims: ['companyName'],
        }),
      ).resolves.toHaveProperty('requestId');
    }
  });

  it('lets the product Manufacturer be asked, but not ask on an order it is not party to', async () => {
    const f = await createFixture();
    await expect(
      f.service.createRequest('manufacturer', {
        resourceType: 'ORDER',
        resourceId: RETAILER_ORDER_ID,
        holderWallet: retailerWallet.address,
        credentialKind: 'COMPANY_ROLE',
        purpose: 'Not my order',
        requestedClaims: ['companyName'],
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('lets the order Manufacturer ask on a Distributor-stock delivery, not on a resale', async () => {
    const f = await createFixture();
    const ask = (resourceId: string) =>
      f.service.createRequest('manufacturer', {
        resourceType: 'CUSTODY_TRANSFER',
        resourceId,
        holderWallet: retailerWallet.address,
        credentialKind: 'COMPANY_ROLE',
        purpose: 'Verify company',
        requestedClaims: ['companyName'],
      });
    await expect(ask(id('stock-transfer'))).resolves.toHaveProperty('requestId');
    await expect(ask(id('resale-transfer'))).rejects.toMatchObject({ status: 403 });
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
    expect(f.ingredientRecords.find).not.toHaveBeenCalled();
    // Secret undisclosed claim must NOT be in the selectively disclosed SD-JWT
    expect(material.claims.internalQualityRemarks).toBeUndefined();

    const vp = await signWalletPresentation(supplierWallet, material.sdJwt, material.walletContext);
    const responded = await f.service.respond('supplier', created.requestId, vp);
    f.applyTx(supplierWallet.address, responded.transaction);

    // While SUBMITTED (awaiting requester Verify VP), listRequests exposes only selectively disclosed claims for review
    const listedSubmitted = await f.service.listRequests('distributor');
    expect(listedSubmitted.requests).toHaveLength(1);
    expect(listedSubmitted.requests[0]!.status).toBe('SUBMITTED');
    expect(listedSubmitted.requests[0]!.disclosedClaims?.countryOfOrigin).toBe('Finland');
    expect(listedSubmitted.requests[0]!.disclosedClaims?.internalQualityRemarks).toBeUndefined();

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

    // A single read reuses the list's verification unless a refresh is asked for.
    const verify = vi.spyOn(f.service as any, 'verifyPresentationPayload');
    await f.service.getRequest('distributor', created.requestId);
    expect(verify).not.toHaveBeenCalled();
    await f.service.getRequest('distributor', created.requestId, true);
    expect(verify).toHaveBeenCalledTimes(1);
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

    f.companyRoleRepository.list.mockClear();
    const roleRequest = (await f.service.listRequests('manufacturer')).requests[0]!;
    expect(roleRequest.status).toBe('VERIFIED');
    // The issuer is named even though the presentation does not disclose its name.
    expect(roleRequest.issuer?.role).toBe('ECOSYSTEM_ADMIN');
    expect(f.companyRoleRepository.list).not.toHaveBeenCalled();

    // If credential is later revoked on-chain, verify & listRequests report REVOKED
    f.setCompanyValid(false);
    const reVerified = await f.service.verify('manufacturer', created.requestId);
    expect(reVerified.status).toBe('REVOKED');
    const listed = await f.service.listRequests('manufacturer');
    expect(listed.requests[0]!.status).toBe('REVOKED');
    expect(listed.requests[0]!.disclosedClaims).toBeUndefined();
  });

  it('does not use a local Company Role VC when its on-chain CID is missing', async () => {
    const f = await createFixture();
    const created = await f.service.createRequest('manufacturer', {
      resourceType: 'ORDER',
      resourceId: ORDER_ID,
      holderWallet: distributorWallet.address,
      credentialKind: 'COMPANY_ROLE',
      purpose: 'Verify distributor registration',
      requestedClaims: ['companyName'],
    });
    f.applyTx(manufacturerWallet.address, created.transaction);
    f.setMissingCompanyCid(true);
    await expect(f.service.getMaterial('distributor', created.requestId)).rejects.toMatchObject({
      code: 'COMPANY_CREDENTIAL_NOT_FOUND',
    });
    expect(f.companyRoleRepository.list).not.toHaveBeenCalled();
  });

  it('does not use a local Ingredient Batch VC when its on-chain CID is missing', async () => {
    const f = await createFixture();
    const created = await f.service.createRequest('distributor', {
      resourceType: 'SHIPMENT',
      resourceId: SHIPMENT_ID,
      holderWallet: supplierWallet.address,
      credentialKind: 'INGREDIENT_BATCH',
      purpose: 'Verify batch origin',
      requestedClaims: ['countryOfOrigin'],
    });
    f.applyTx(distributorWallet.address, created.transaction);
    f.setMissingIngredientCid(true);
    await expect(f.service.getMaterial('supplier', created.requestId)).rejects.toMatchObject({
      code: 'INGREDIENT_CREDENTIAL_NOT_FOUND',
    });
    expect(f.ingredientRecords.find).not.toHaveBeenCalled();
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
      getCustodyCredentialVp: (s: string | undefined, id: string, refresh: unknown) =>
        f.service.getRequest(s, id, refresh !== false),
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
    app.use(
      '/api/orders',
      createOrdersRouter(() => mockOrdersService, 'sid'),
    );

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

    const one = (session: string, requestId: string) =>
      request(app).get(`/api/orders/credential-vp/${requestId}`).set('x-session', session);
    for (const session of ['distributor', 'supplier']) {
      const single = await one(session, reqRes.body.requestId).expect(200);
      expect(single.body).toEqual(listRes.body.requests[0]);
    }
    const outsider = await one('outsider', reqRes.body.requestId).expect(404);
    const missing = await one('distributor', id('no-such-request')).expect(404);
    expect(outsider.body).toEqual(missing.body);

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
        credentialKind: 'INGREDIENT_BATCH',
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
    expect(listedAfterDeadline.requests[0]!.issuer?.did).toMatch(/^did:ethr:/);

    // Advance past credential exp (+30 days)
    f.setNow(created.expiresAt + 86_400 * 35);
    const listedAfterCredExp = await f.service.listRequests('distributor');
    expect(listedAfterCredExp.requests[0]!.status).toBe('VERIFICATION_FAILED');
  });

  it('reports missing ingredient fields for catalogue requests and refuses the holder', async () => {
    const f = await createFixture();
    const input = { batchId: BATCH_ID, holderWallet: supplierWallet.address };
    const available = await f.service.availableIngredientClaims('distributor', input);
    expect(available.unavailable).toEqual(expect.arrayContaining(['certifications']));
    expect(available.unavailable).not.toContain('ingredientName');
    await expect(f.service.availableIngredientClaims('supplier', input)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
  });

  it('does not let a requester ask for fields the ingredient credential does not contain', async () => {
    const f = await createFixture();
    const input = {
      resourceType: 'SHIPMENT' as const,
      resourceId: SHIPMENT_ID,
      holderWallet: supplierWallet.address,
      credentialKind: 'INGREDIENT_BATCH' as const,
    };
    const available = await f.service.availableRequestClaims('distributor', input);
    expect(available.unavailable).toEqual(
      expect.arrayContaining(['certifications', 'certificationDocuments']),
    );
    expect(available.unavailable).not.toContain('ingredientName');
    await expect(
      f.service.createRequest('distributor', {
        ...input,
        purpose: 'Verify certifications',
        requestedClaims: ['certifications'],
      }),
    ).rejects.toMatchObject({ code: 'REQUESTED_CLAIMS_UNAVAILABLE' });
  });

  it('expands ingredient certifications in getMaterial and verifies presentation', async () => {
    const f = await createFixture();
    const supplierDid = (await createOrGetSupplierIssuerDid(agent, supplierWallet.address))
      .identifier.did;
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
    f.setIngredientSdJwt(certSdJwt);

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

    // An outage still blocks the material, but is reported as unavailable rather than revoked.
    await expect(f.service.getMaterial('distributor', created.requestId)).rejects.toMatchObject({
      code: 'CHAIN_UNAVAILABLE',
      status: 503,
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

  it('allows SUPPLIER -> MANUFACTURER and DISTRIBUTOR -> MANUFACTURER COMPANY_ROLE VP requests on ORDER', async () => {
    const f = await createFixture();

    const supToMfg = await f.service.createRequest('supplier', {
      resourceType: 'ORDER',
      resourceId: ORDER_ID,
      holderWallet: manufacturerWallet.address,
      credentialKind: 'COMPANY_ROLE',
      purpose: 'Verify buying Manufacturer identity',
      requestedClaims: ['companyName', 'role'],
    });
    f.applyTx(supplierWallet.address, supToMfg.transaction);

    const supMaterial = await f.service.getMaterial('manufacturer', supToMfg.requestId);
    if (supMaterial.bindingTransaction) {
      f.applyTx(manufacturerWallet.address, supMaterial.bindingTransaction);
    }
    const supVp = await signWalletPresentation(
      manufacturerWallet,
      supMaterial.sdJwt,
      supMaterial.walletContext,
    );
    const supResp = await f.service.respond('manufacturer', supToMfg.requestId, supVp);
    f.applyTx(manufacturerWallet.address, supResp.transaction);
    const supVerified = await f.service.verify('supplier', supToMfg.requestId);
    expect(supVerified.status).toBe('VERIFIED');
    expect(supVerified.disclosedClaims?.companyName).toBe('Arctic Bakery Oy');

    const distToMfg = await f.service.createRequest('distributor', {
      resourceType: 'ORDER',
      resourceId: PRODUCT_ORDER_ID,
      holderWallet: manufacturerWallet.address,
      credentialKind: 'COMPANY_ROLE',
      purpose: 'Verify selling Manufacturer identity',
      requestedClaims: ['companyName', 'role'],
    });
    f.applyTx(distributorWallet.address, distToMfg.transaction);

    const distMaterial = await f.service.getMaterial('manufacturer', distToMfg.requestId);
    const distVp = await signWalletPresentation(
      manufacturerWallet,
      distMaterial.sdJwt,
      distMaterial.walletContext,
    );
    const distResp = await f.service.respond('manufacturer', distToMfg.requestId, distVp);
    f.applyTx(manufacturerWallet.address, distResp.transaction);
    const distVerified = await f.service.verify('distributor', distToMfg.requestId);
    expect(distVerified.status).toBe('VERIFIED');
    expect(distVerified.disclosedClaims?.companyName).toBe('Arctic Bakery Oy');
  });

  it('completes DISTRIBUTOR -> MANUFACTURER and RETAILER -> MANUFACTURER PRODUCT_BATCH selective disclosure and verification', async () => {
    const f = await createFixture();

    const distReq = await f.service.createRequest('distributor', {
      resourceType: 'CUSTODY_TRANSFER',
      resourceId: PRODUCT_TRANSFER_ID,
      holderWallet: manufacturerWallet.address,
      credentialKind: 'PRODUCT_BATCH',
      batchId: PRODUCT_BATCH_ID,
      purpose: 'Verify product batch quality for transfer',
      requestedClaims: ['name', 'category'],
    });
    f.applyTx(distributorWallet.address, distReq.transaction);

    const distMaterial = await f.service.getMaterial('manufacturer', distReq.requestId);
    expect(distMaterial.credentialKind).toBe('PRODUCT_BATCH');
    expect(distMaterial.claims).toMatchObject({ name: 'Nordic Oat Loaf', category: 'Bakery' });
    expect(distMaterial.claims).not.toHaveProperty('productionLocationName');

    const distVp = await signWalletPresentation(
      manufacturerWallet,
      distMaterial.sdJwt,
      distMaterial.walletContext,
    );
    const distResp = await f.service.respond('manufacturer', distReq.requestId, distVp);
    f.applyTx(manufacturerWallet.address, distResp.transaction);
    const distVerified = await f.service.verify('distributor', distReq.requestId);
    expect(distVerified.status).toBe('VERIFIED');
    expect(distVerified.disclosedClaims).toMatchObject({
      name: 'Nordic Oat Loaf',
      category: 'Bakery',
    });
    expect(distVerified.disclosedClaims).not.toHaveProperty('productionLocationName');

    const retReq = await f.service.createRequest('retailer', {
      resourceType: 'ORDER',
      resourceId: RETAILER_ORDER_ID,
      holderWallet: manufacturerWallet.address,
      credentialKind: 'PRODUCT_BATCH',
      batchId: PRODUCT_BATCH_ID,
      purpose: 'Retailer provenance check',
      requestedClaims: ['name', 'batchReference'],
    });
    f.applyTx(retailerWallet.address, retReq.transaction);

    const retMaterial = await f.service.getMaterial('manufacturer', retReq.requestId);
    const retVp = await signWalletPresentation(
      manufacturerWallet,
      retMaterial.sdJwt,
      retMaterial.walletContext,
    );
    const retResp = await f.service.respond('manufacturer', retReq.requestId, retVp);
    f.applyTx(manufacturerWallet.address, retResp.transaction);
    const retVerified = await f.service.verify('retailer', retReq.requestId);
    expect(retVerified.status).toBe('VERIFIED');
    expect(retVerified.disclosedClaims).toMatchObject({
      name: 'Nordic Oat Loaf',
      batchReference: PRODUCT_BATCH_REF,
    });
    expect(retVerified.disclosedClaims).not.toHaveProperty('productionLocationName');

    const productCred = await resolveProductCredential(
      f.gateway,
      f.contentStore,
      PRODUCT_BATCH_ID,
      f.getNow(),
    );
    expect(productCred?.attached).toBe(true);
    expect(productCred?.status).toBe('ACTIVE');
    const panel = f.service.buildPanel({
      resourceType: 'ORDER',
      resourceId: RETAILER_ORDER_ID,
      batchId: PRODUCT_BATCH_ID,
      manufacturerWallet: manufacturerWallet.address,
      actorRole: CompanyRole.RETAILER,
      productCredential: productCred,
    });
    expect(panel.items[0]).toMatchObject({
      credentialKind: 'PRODUCT_BATCH',
      holderRole: 'MANUFACTURER',
      canRequestVp: true,
      attached: true,
    });
  });

  it('allows RETAILER -> DISTRIBUTOR COMPANY_ROLE VP request on ORDER', async () => {
    const f = await createFixture();

    const created = await f.service.createRequest('retailer', {
      resourceType: 'ORDER',
      resourceId: RETAILER_ORDER_ID,
      holderWallet: distributorWallet.address,
      credentialKind: 'COMPANY_ROLE',
      purpose: 'Verify fulfilling Distributor identity',
      requestedClaims: ['companyName', 'role'],
    });
    f.applyTx(retailerWallet.address, created.transaction);

    const material = await f.service.getMaterial('distributor', created.requestId);
    if (material.bindingTransaction) {
      f.applyTx(distributorWallet.address, material.bindingTransaction);
    }
    const vp = await signWalletPresentation(
      distributorWallet,
      material.sdJwt,
      material.walletContext,
    );
    const resp = await f.service.respond('distributor', created.requestId, vp);
    f.applyTx(distributorWallet.address, resp.transaction);
    const verified = await f.service.verify('retailer', created.requestId);
    expect(verified.status).toBe('VERIFIED');
    expect(verified.disclosedClaims?.companyName).toBe('Baltic Logistics Oy');
  });

  it('never falls back to INGREDIENT_BATCH when a product resource is missing productCredential', () => {
    const panel = buildCredentialPanel({
      resourceType: 'CUSTODY_POSITION',
      resourceId: id('product-position-missing-vc'),
      batchId: PRODUCT_BATCH_ID,
      manufacturerWallet: manufacturerWallet.address,
      actorRole: CompanyRole.RETAILER,
    });
    expect(panel.items).toHaveLength(1);
    expect(panel.items[0]).toMatchObject({
      credentialKind: 'PRODUCT_BATCH',
      label: 'Product Batch Credential',
      holderRole: 'MANUFACTURER',
      attached: false,
      credentialId: null,
      attachmentStatus: null,
    });
  });

  it('verifies PRODUCT_BATCH VP against on-chain registered credential bindings even after a restart without local Manufacturer alias, and rejects forged issuer SD-JWTs', async () => {
    const f = await createFixture();
    const restartRoot = await mkdtemp(join(tmpdir(), 'tracechain-custody-vp-restart-'));
    try {
      const noAliasDir = join(restartRoot, 'no-alias');
      await mkdir(noAliasDir, { recursive: true });

      // Simulate Render restart with only the authority DID (local Manufacturer alias missing).
      const noAliasSeedAgent = await createTraceChainAgent({
        chainId: CHAIN_ID,
        networkName: 'sepolia',
        kmsSecretKey: '8'.repeat(64),
        rpcUrl: 'https://example.invalid',
        publicStorePath: join(noAliasDir, 'public.json'),
        privateKeyStorePath: join(noAliasDir, 'private.json'),
        resolverOverrides: createEthrResolverOverrides(),
      });
      await createOrGetAuthorityDid(noAliasSeedAgent, 'custody-vp-authority');

      const noAliasAgent = await createTraceChainAgent({
        chainId: CHAIN_ID,
        networkName: 'sepolia',
        kmsSecretKey: '8'.repeat(64),
        rpcUrl: 'https://example.invalid',
        publicStorePath: join(noAliasDir, 'public.json'),
        privateKeyStorePath: join(noAliasDir, 'private.json'),
        resolverOverrides: createEthrResolverOverrides(),
      });
      f.setAgent(noAliasAgent);
      expect(
        await findManufacturerIssuerDid(noAliasAgent, manufacturerWallet.address),
      ).toBeUndefined();

      // 1. Full request -> respond -> verify flow succeeds without a local Manufacturer alias.
      const req = await f.service.createRequest('distributor', {
        resourceType: 'ORDER',
        resourceId: PRODUCT_ORDER_ID,
        holderWallet: manufacturerWallet.address,
        credentialKind: 'PRODUCT_BATCH',
        batchId: PRODUCT_BATCH_ID,
        purpose: 'Verify product batch without local Manufacturer alias',
        requestedClaims: ['category', 'productionLocationName'],
      });
      f.applyTx(distributorWallet.address, req.transaction);
      const material = await f.service.getMaterial('manufacturer', req.requestId);
      const vp = await signWalletPresentation(
        manufacturerWallet,
        material.sdJwt,
        material.walletContext,
      );
      const resp = await f.service.respond('manufacturer', req.requestId, vp);
      f.applyTx(manufacturerWallet.address, resp.transaction);

      const verified = await f.service.verify('distributor', req.requestId);
      expect(verified.status).toBe('VERIFIED');
      expect(verified.disclosedClaims).toMatchObject({
        category: 'Bakery',
        productionLocationName: 'Tampere Secret Mill',
      });
      // Never creates a replacement DID during verification/response.
      expect(
        await findManufacturerIssuerDid(noAliasAgent, manufacturerWallet.address),
      ).toBeUndefined();

      // 2. Security negative test: forged/unregistered SD-JWT with a different issuer DID is rejected.
      const forgedReq = await f.service.createRequest('distributor', {
        resourceType: 'CUSTODY_TRANSFER',
        resourceId: PRODUCT_TRANSFER_ID,
        holderWallet: manufacturerWallet.address,
        credentialKind: 'PRODUCT_BATCH',
        batchId: PRODUCT_BATCH_ID,
        purpose: 'Reject unregistered issuer SD-JWT',
        requestedClaims: ['category'],
      });
      f.applyTx(distributorWallet.address, forgedReq.transaction);
      const forgedMaterial = await f.service.getMaterial('manufacturer', forgedReq.requestId);
      const forgedIssuerDid = await createOrGetManufacturerIssuerDid(
        noAliasAgent,
        Wallet.createRandom().address,
      );
      const forgedSdJwt = await issueBatchSdJwt(noAliasAgent, {
        issuerDid: forgedIssuerDid,
        issuedAt: f.getNow() - 60,
        claims: {
          credentialModel: 'batch-v1',
          ecosystemId: 'tracechain-test',
          chainId: CHAIN_ID,
          credentialRegistry: CREDENTIAL_REGISTRY,
          batchRegistry: PRODUCT_REGISTRY,
          batchKind: 'product',
          batchId: PRODUCT_BATCH_ID,
          credentialId: PRODUCT_CRED_ID,
          issuerWallet: manufacturerWallet.address,
          batchReference: PRODUCT_BATCH_REF,
          name: 'Nordic Oat Loaf',
          totalRegisteredQuantity: '200',
          unit: 'box',
          producedAt: f.getNow() - 3600,
          expiresAt: f.getNow() + 86_400 * 30,
          ingredientLinks: [{ batchId: BATCH_ID, quantity: '10' }],
          category: 'Bakery',
          productionLocationName: 'Tampere Secret Mill',
        },
      });
      const forgedPresentation = await presentBatchSdJwt(noAliasAgent, forgedSdJwt, ['category']);
      const forgedVp = await signWalletPresentation(
        manufacturerWallet,
        forgedPresentation,
        forgedMaterial.walletContext,
      );
      await expect(
        f.service.respond('manufacturer', forgedReq.requestId, forgedVp),
      ).rejects.toMatchObject({
        code: 'PRESENTATION_INVALID',
        message:
          'Presented product batch credential does not match the registered on-chain batch credential.',
      });
    } finally {
      await rm(restartRoot, { recursive: true, force: true });
    }
  });

  it('verifies INGREDIENT_BATCH VP without local Supplier alias, rejects same-issuer unregistered substitution, and returns read-only failures in verify()', async () => {
    const f = await createFixture();
    const restartRoot = await mkdtemp(join(tmpdir(), 'tracechain-custody-ing-restart-'));
    try {
      const noAliasDir = join(restartRoot, 'no-alias');
      await mkdir(noAliasDir, { recursive: true });
      const noAliasSeed = await createTraceChainAgent({
        chainId: CHAIN_ID,
        networkName: 'sepolia',
        kmsSecretKey: '8'.repeat(64),
        rpcUrl: 'https://example.invalid',
        publicStorePath: join(noAliasDir, 'public.json'),
        privateKeyStorePath: join(noAliasDir, 'private.json'),
        resolverOverrides: createEthrResolverOverrides(),
      });
      await createOrGetAuthorityDid(noAliasSeed, 'custody-vp-authority');

      const noAliasAgent = await createTraceChainAgent({
        chainId: CHAIN_ID,
        networkName: 'sepolia',
        kmsSecretKey: '8'.repeat(64),
        rpcUrl: 'https://example.invalid',
        publicStorePath: join(noAliasDir, 'public.json'),
        privateKeyStorePath: join(noAliasDir, 'private.json'),
        resolverOverrides: createEthrResolverOverrides(),
      });
      f.setAgent(noAliasAgent);
      expect(await findSupplierIssuerDid(noAliasAgent, supplierWallet.address)).toBeUndefined();

      // 1. Valid INGREDIENT_BATCH VP succeeds without local Supplier alias (and creates no replacement DID).
      const req = await f.service.createRequest('distributor', {
        resourceType: 'ORDER',
        resourceId: ORDER_ID,
        holderWallet: supplierWallet.address,
        credentialKind: 'INGREDIENT_BATCH',
        batchId: BATCH_ID,
        purpose: 'Verify ingredient origin without local Supplier alias',
        requestedClaims: ['countryOfOrigin'],
      });
      f.applyTx(distributorWallet.address, req.transaction);
      const material = await f.service.getMaterial('supplier', req.requestId);
      const vp = await signWalletPresentation(
        supplierWallet,
        material.sdJwt,
        material.walletContext,
      );
      const resp = await f.service.respond('supplier', req.requestId, vp);
      f.applyTx(supplierWallet.address, resp.transaction);
      const verified = await f.service.verify('distributor', req.requestId);
      expect(verified.status).toBe('VERIFIED');
      expect(verified.disclosedClaims?.countryOfOrigin).toBe('Finland');
      expect(verified.transaction).toBeDefined();
      expect(await findSupplierIssuerDid(noAliasAgent, supplierWallet.address)).toBeUndefined();

      // 2. Substitution attack: new token signed by the SAME Supplier DID changing origin FI -> MY is rejected.
      const subReq = await f.service.createRequest('manufacturer', {
        resourceType: 'ORDER',
        resourceId: ORDER_ID,
        holderWallet: supplierWallet.address,
        credentialKind: 'INGREDIENT_BATCH',
        batchId: BATCH_ID,
        purpose: 'Reject same-issuer unregistered ingredient substitution',
        requestedClaims: ['countryOfOrigin'],
      });
      f.applyTx(manufacturerWallet.address, subReq.transaction);
      const subMaterial = await f.service.getMaterial('supplier', subReq.requestId);
      const supplierDid = (await createOrGetSupplierIssuerDid(agent, supplierWallet.address))
        .identifier.did;
      const forgedIngredientSdJwt = await issueIngredientSdJwt(agent, {
        issuerDid: supplierDid,
        holderWallet: supplierWallet.address,
        issuedAt: f.getNow() - 30,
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
          category: 'Grains',
          countryOfOrigin: 'MY',
          quantity: '100',
          unit: 'kg',
        },
      });
      const forgedIngredientPres = await presentIngredientSdJwt(forgedIngredientSdJwt, [
        'countryOfOrigin',
      ]);
      const forgedSubVp = await signWalletPresentation(
        supplierWallet,
        forgedIngredientPres,
        subMaterial.walletContext,
      );
      await expect(
        f.service.respond('supplier', subReq.requestId, forgedSubVp),
      ).rejects.toMatchObject({
        code: 'PRESENTATION_INVALID',
        message:
          'Presented ingredient batch credential does not match the registered on-chain batch credential.',
      });

      // 3. Failure branches of verify() return read-only results with NO review(requestId, true) transaction.
      const failReq = await f.service.createRequest('distributor', {
        resourceType: 'SHIPMENT',
        resourceId: SHIPMENT_ID,
        holderWallet: supplierWallet.address,
        credentialKind: 'INGREDIENT_BATCH',
        batchId: BATCH_ID,
        purpose: 'Check read-only verify failures',
        requestedClaims: ['countryOfOrigin'],
      });
      f.applyTx(distributorWallet.address, failReq.transaction);
      const failMaterial = await f.service.getMaterial('supplier', failReq.requestId);
      const failVp = await signWalletPresentation(
        supplierWallet,
        failMaterial.sdJwt,
        failMaterial.walletContext,
      );
      const failResp = await f.service.respond('supplier', failReq.requestId, failVp);
      f.applyTx(supplierWallet.address, failResp.transaction);

      // REVOKED
      f.setIngredientValid(false);
      const revokedResult = await f.service.verify('distributor', failReq.requestId);
      expect(revokedResult.status).toBe('REVOKED');
      expect((revokedResult as { transaction?: unknown }).transaction).toBeUndefined();
      f.setIngredientValid(true);

      // EXPIRED
      f.setNow(f.getNow() + 86_400 * 2);
      const expiredResult = await f.service.verify('distributor', failReq.requestId);
      expect(expiredResult.status).toBe('EXPIRED');
      expect((expiredResult as { transaction?: unknown }).transaction).toBeUndefined();
    } finally {
      await rm(restartRoot, { recursive: true, force: true });
    }
  });

  it('fails closed when credentials.getCredential rejects during INGREDIENT_BATCH verification instead of falling back to local records', async () => {
    const f = await createFixture();
    const req = await f.service.createRequest('distributor', {
      resourceType: 'ORDER',
      resourceId: ORDER_ID,
      holderWallet: supplierWallet.address,
      credentialKind: 'INGREDIENT_BATCH',
      batchId: BATCH_ID,
      purpose: 'Verify ingredient fail-closed on getCredential RPC failure',
      requestedClaims: ['countryOfOrigin'],
    });
    f.applyTx(distributorWallet.address, req.transaction);
    const material = await f.service.getMaterial('supplier', req.requestId);
    const vp = await signWalletPresentation(supplierWallet, material.sdJwt, material.walletContext);
    const resp = await f.service.respond('supplier', req.requestId, vp);
    f.applyTx(supplierWallet.address, resp.transaction);

    const prevRead = f.gateway.read.getMockImplementation()!;
    f.gateway.read.mockImplementation(async (c: string, m: string, args: unknown[] = []) => {
      if (c === 'credentials' && m === 'getCredential') {
        throw new Error('RPC timeout');
      }
      return prevRead(c, m, args);
    });

    const result = await f.service.verify('distributor', req.requestId);
    expect(result.status).toBe('VERIFICATION_FAILED');
    expect(result.reason).toBe('Ingredient credential verification is temporarily unavailable.');
    expect((result as { transaction?: unknown }).transaction).toBeUndefined();
  });

  it('lists and duplicate-checks without re-reading or re-verifying an unchanged VP', async () => {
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
    const material = await f.service.getMaterial('supplier', created.requestId);
    const vp = await signWalletPresentation(supplierWallet, material.sdJwt, material.walletContext);
    f.applyTx(
      supplierWallet.address,
      (await f.service.respond('supplier', created.requestId, vp)).transaction,
    );
    clearDisplayVerifications();
    const reads = () => f.gateway.read.mock.calls.length;
    const retrieves = () => f.contentStore.retrieveAndDecrypt.mock.calls.length;
    const r0 = reads();
    const i0 = retrieves();
    const first = await f.service.listRequests('distributor');
    const cost = { reads: reads() - r0, retrieves: retrieves() - i0 };
    expect(cost.reads).toBeGreaterThan(0);
    const r1 = reads();
    const i1 = retrieves();
    const second = await f.service.listRequests('distributor');
    // Warm: the verified response is reused, so only the cheap request reference is read again.
    expect(reads() - r1).toBeLessThan(cost.reads);
    expect(retrieves() - i1).toBeLessThan(cost.retrieves);
    expect(second.requests[0]!.status).toBe(first.requests[0]!.status);
    expect(second.requests[0]!.disclosedClaims?.countryOfOrigin).toBe('Finland');
    // A confirmed event clears the memo, so a later revocation is seen immediately.
    f.setIngredientValid(false);
    expect((await f.service.listRequests('distributor')).requests[0]!.status).toBe('REVOKED');
  });
});
