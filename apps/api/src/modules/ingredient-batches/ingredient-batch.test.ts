import { createHash, randomUUID } from 'node:crypto';
import { BatchRuntime } from '../order-credentials/batch-runtime.js';
import { JsonProductionFlowRepository } from '../production-flow/production-flow.repository.js';
import { ingredientBatchRequestSchema } from './ingredient-batch.schema.js';
import {
  certificationClaim,
  certificationDocumentsClaim,
  visibleIngredientClaims,
} from '@tracechain/shared';
import {
  verifyIngredientSdJwtPresentation,
  readIngredientSdJwtClaims,
  issueIngredientSdJwt,
  canonicalIngredientMetadata,
} from '@tracechain/ssi';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTraceChainAgent, type TraceChainAgent } from '@tracechain/ssi';
import { CompanyRole } from '@tracechain/shared';
import type { DIDResolver } from 'did-resolver';
import { Interface, computeAddress, encodeBytes32String, getAddress, id, isAddress } from 'ethers';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../app.js';
import { AuthError, type AuthService } from '../auth/auth.service.js';
import type { EncryptedCredentialPayload } from '../ssi/encrypted-credential.store.js';
import { IpfsEncryptedCredentialStore } from '../ssi/encrypted-credential.store.js';
import type {
  ChainIngredientBatch,
  ChainIngredientCredential,
  IngredientBatchGateway,
} from './ingredient-batch.gateway.js';
import { EthersIngredientBatchGateway } from './ingredient-batch.gateway.js';
import type {
  IngredientBatchWorkflowRecord,
  IngredientBatchWorkflowRepository,
} from './ingredient-batch.repository.js';
import { JsonIngredientBatchWorkflowRepository } from './ingredient-batch.repository.js';
import { IngredientBatchService } from './ingredient-batch.service.js';

const CHAIN_ID = 31_337;
const SUPPLIER = '0x2000000000000000000000000000000000000002';
const NOW = new Date('2026-11-06T08:00:00.000Z');
const STAKEHOLDER_ADDRESS = '0x1000000000000000000000000000000000000001';
const CREDENTIAL_ADDRESS = '0x3000000000000000000000000000000000000003';
const INGREDIENT_ADDRESS = '0x4000000000000000000000000000000000000004';
const BODY = {
  allergenInformation: 'None',
  batchReference: 'COCOA-2026-001',
  category: 'cocoa',
  certifications: ['Organic'],
  expiryDate: '2030-01-01T00:00:00.000Z',
  ingredientName: 'Cocoa Powder',
  origin: 'Ghana',
  productionDate: '2026-10-01T00:00:00.000Z',
  quantity: '500',
  unit: 'kg',
};

const localEthrResolver: DIDResolver = async (did, parsed) => {
  const identifier = parsed.id.split(':').at(-1) ?? parsed.id;
  const address = isAddress(identifier) ? getAddress(identifier) : computeAddress(identifier);
  const methodId = `${did}#controller`;
  const controllerKeyId = `${did}#controllerKey`;
  return {
    didDocument: {
      '@context': ['https://www.w3.org/ns/did/v1'],
      assertionMethod: [methodId, controllerKeyId],
      authentication: [methodId, controllerKeyId],
      id: did,
      verificationMethod: [
        {
          blockchainAccountId: `eip155:11155111:${address}`,
          controller: did,
          id: methodId,
          type: 'EcdsaSecp256k1RecoveryMethod2020',
        },
        {
          controller: did,
          id: controllerKeyId,
          publicKeyHex: identifier.slice(2),
          type: 'EcdsaSecp256k1VerificationKey2019',
        },
      ],
    },
    didDocumentMetadata: {},
    didResolutionMetadata: { contentType: 'application/did+ld+json' },
  };
};

describe('Supplier ingredient-batch API', () => {
  let agent: TraceChainAgent;
  let directory: string;
  let credential: ChainIngredientCredential | null;
  let batch: ChainIngredientBatch | null;
  let records: Map<string, IngredientBatchWorkflowRecord>;
  let serialized: string;
  let gateway: IngredientBatchGateway;
  let service: IngredientBatchService;
  let dependencies: ConstructorParameters<typeof IngredientBatchService>[0];

  function parsedBody() {
    return ingredientBatchRequestSchema.parse(BODY);
  }

  /** Mines the credential registration transaction the API prepared. */
  function anchor(workflow: { transaction?: { data: string } }) {
    const call = new Interface([
      'function registerCredential(bytes32,bytes32,string,address,uint8,uint64)',
    ]).decodeFunctionData('registerCredential', workflow.transaction!.data);
    credential = {
      credentialHash: call[1],
      credentialType: 2,
      encryptedCid: call[2],
      expiresAt: Number(call[5]),
      issuer: SUPPLIER,
      status: 1,
      subject: SUPPLIER,
    };
  }

  async function prepareAndAnchor(
    issuer: IngredientBatchService,
    input: Parameters<IngredientBatchService['prepare']>[1],
  ) {
    anchor(await issuer.prepare('session', input));
    return issuer.prepare('session', input);
  }

  it('reports an unavailable authorization read as 503 before accessing batches', async () => {
    vi.spyOn(dependencies.authService, 'requireSession').mockResolvedValueOnce({
      address: getAddress(SUPPLIER),
      onChainAuthorization: { checkedAt: NOW, status: 'UNAVAILABLE' },
    } as any);
    await expect(service.list('session')).rejects.toMatchObject({
      status: 503,
      code: 'BLOCKCHAIN_AUTHORIZATION_UNAVAILABLE',
    });
    expect(gateway.listBatchIds).not.toHaveBeenCalled();
  });

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'tracechain-ingredient-api-'));
    agent = await createTraceChainAgent({
      chainId: 11_155_111,
      kmsSecretKey: 'c'.repeat(64),
      networkName: 'sepolia',
      privateKeyStorePath: join(directory, 'private.json'),
      publicStorePath: join(directory, 'public.json'),
      resolverOverrides: { ethr: localEthrResolver },
      rpcUrl: 'https://example.invalid',
    });
  });

  afterAll(async () => {
    await rm(directory, { force: true, recursive: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    credential = null;
    batch = null;
    records = new Map();
    serialized = '';
    const transactionGateway = new EthersIngredientBatchGateway(
      CHAIN_ID,
      'http://127.0.0.1:8545',
      STAKEHOLDER_ADDRESS,
      CREDENTIAL_ADDRESS,
      INGREDIENT_ADDRESS,
    );
    gateway = {
      assertDeployment: vi.fn().mockResolvedValue(undefined),
      getBatch: vi.fn(async () => batch),
      getCredential: vi.fn(async () => credential),
      getSupplierAccess: vi.fn().mockResolvedValue({
        credentialAuthorized: true,
        issuePermission: true,
        registerPermission: true,
        role: 2,
        status: 1,
      }),
      listBatchIds: vi.fn().mockResolvedValue([]),
      listIngredientCredentialIds: vi.fn(async () =>
        [...records.values()].map((record) => record.credentialId),
      ),
      prepareBatchRegistration: (input) => transactionGateway.prepareBatchRegistration(input),
      prepareIngredientCredentialRegistration: (input) =>
        transactionGateway.prepareIngredientCredentialRegistration(input),
    };
    const repository: IngredientBatchWorkflowRepository = {
      find: async (batchId) => records.get(batchId.toLowerCase()),
      listForSupplier: async (wallet) =>
        [...records.values()].filter(
          (record) => record.supplierWallet.toLowerCase() === wallet.toLowerCase(),
        ),
      save: async (record) => {
        records.set(record.batchId.toLowerCase(), record);
      },
    };
    const payload: EncryptedCredentialPayload = {
      algorithm: 'aes-256-gcm',
      authTag: 'test-tag',
      ciphertext: 'test-ciphertext',
      iv: 'test-iv',
      version: 1,
    };
    const contents = new Map<string, string>();
    dependencies = {
      agentProvider: async () => agent,
      authService: authorizedAuthService(),
      clock: () => NOW,
      contentStore: {
        decrypt: async (stored) => contents.get(stored.ciphertext) ?? serialized,
        retrieveAndDecrypt: async (cid) => {
          const value = contents.get(cid);
          if (!value) throw new Error('IPFS object unavailable');
          return value;
        },
        retrieveEnvelope: async (cid) => ({ ...payload, ciphertext: cid }),
        encryptAndStore: vi.fn(async (value: string) => {
          serialized = value;
          const cid = 'bafy-encrypted-ingredient-test' + (contents.size || '');
          contents.set(cid, value);
          return { cid, payload: { ...payload, ciphertext: cid } };
        }),
      },
      gateway,
      repository,
    };
    service = new IngredientBatchService(dependencies);
  });

  it('recovers a confirmed ingredient on a second API with an empty data directory', async () => {
    const batchId = id(BODY.batchReference);
    const operationId = randomUUID();
    const certificationId = randomUUID();
    const documentId = randomUUID();
    const documentData =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDfsAAAAASUVORK5CYII=';
    const document = {
      cid: 'bafy-portable-certification',
      fileName: 'organic-certificate.png',
      id: documentId,
      mimeType: 'image/png',
      sha256: createHash('sha256').update(Buffer.from(documentData, 'base64')).digest('hex'),
      size: Buffer.from(documentData, 'base64').length,
    };
    const encryptedDocument = {
      id: documentId,
      operationId,
      certificationId,
      fileName: document.fileName,
      mimeType: document.mimeType,
      data: documentData,
    };
    const metadata = {
      batchId: BODY.batchReference,
      ingredientName: BODY.ingredientName,
      category: BODY.category,
      countryOfOrigin: BODY.origin,
      certificationEntries: [{ id: certificationId, documents: [document] }],
    };
    const envelope = JSON.stringify({ metadata, version: 2 });
    const metadataHash = `0x${createHash('sha256').update(JSON.stringify(metadata)).digest('hex')}`;
    const payload: EncryptedCredentialPayload = {
      algorithm: 'aes-256-gcm',
      authTag: 'portable-test-tag',
      ciphertext: Buffer.from(envelope).toString('base64'),
      iv: 'portable-test-iv',
      version: 1,
    };
    const deviceA = new JsonIngredientBatchWorkflowRepository(
      join(directory, 'device-a', 'issuance', 'ingredient-batches.json'),
    );
    const deviceB = new JsonIngredientBatchWorkflowRepository(
      join(directory, 'device-b', 'issuance', 'ingredient-batches.json'),
    );
    await deviceA.save({
      operationId,
      certificationDocumentIds: [documentId],
      batchId,
      credentialHash: `0x${'11'.repeat(32)}`,
      credentialId: `0x${'22'.repeat(32)}`,
      encryptedCid: 'bafy-portable-ingredient',
      encryptedPayload: payload,
      expiresAt: 1_900_000_000,
      issuerDid: 'did:example:issuer',
      metadataHash,
      producedAt: 1_790_000_000,
      quantity: '500',
      supplierWallet: getAddress(SUPPLIER),
      unit: 'kg',
    });
    await deviceA.saveAttachment({
      id: documentId,
      operationId,
      certificationId,
      supplierWallet: getAddress(SUPPLIER),
      sha256: document.sha256,
      cid: document.cid,
      payload: {
        algorithm: 'aes-256-gcm',
        authTag: 'portable-document-tag',
        ciphertext: Buffer.from(JSON.stringify(encryptedDocument)).toString('base64'),
        iv: 'portable-document-iv',
        version: 1,
      },
    });
    batch = {
      availableQuantity: '500',
      credentialId: `0x${'22'.repeat(32)}`,
      encryptedCid: 'bafy-portable-ingredient',
      expiresAt: 1_900_000_000,
      metadataHash,
      producedAt: 1_790_000_000,
      status: 1,
      supplier: getAddress(SUPPLIER),
      totalQuantity: '500',
      unit: encodeBytes32String('kg'),
    };
    vi.mocked(gateway.listBatchIds).mockResolvedValue([batchId]);
    const sharedContent = {
      decrypt: async () => envelope,
      encryptAndStore: dependencies.contentStore.encryptAndStore,
      retrieveAndDecrypt: vi.fn(async (cid: string) => {
        if (cid === 'bafy-portable-ingredient') return envelope;
        if (cid === document.cid) return JSON.stringify(encryptedDocument);
        throw new Error('IPFS object unavailable');
      }),
    };
    const fromDeviceA = new IngredientBatchService({
      ...dependencies,
      contentStore: sharedContent,
      repository: deviceA,
    });
    const fromDeviceB = new IngredientBatchService({
      ...dependencies,
      contentStore: sharedContent,
      repository: deviceB,
    });

    expect(await deviceA.find(batchId)).toBeDefined();
    expect(await deviceA.findAttachment(documentId)).toBeDefined();
    expect(await deviceB.find(batchId)).toBeUndefined();
    expect(await deviceB.findAttachment(documentId)).toBeUndefined();
    expect((await fromDeviceA.list('session')).batches[0]?.ingredientName).toBe('Cocoa Powder');
    expect((await fromDeviceB.list('session')).batches[0]?.ingredientName).toBe('Cocoa Powder');
    await expect(
      fromDeviceB.certificationDocument('session', batchId, document.id),
    ).resolves.toMatchObject({ fileName: document.fileName, data: documentData });
    expect(sharedContent.retrieveAndDecrypt).toHaveBeenCalledWith('bafy-portable-ingredient');
    expect(sharedContent.retrieveAndDecrypt).toHaveBeenCalledWith(document.cid);
    expect(await deviceB.find(batchId)).toBeUndefined();
    expect(await deviceB.findAttachment(documentId)).toBeUndefined();
  });

  it('issues one deployment-bound batch VC and attaches that same credential to two ingredient orders', async () => {
    service.configureBatchContext(async () => ({
      ecosystemId: 'test-food',
      chainId: CHAIN_ID,
      credentialRegistry: CREDENTIAL_ADDRESS,
      batchRegistry: INGREDIENT_ADDRESS,
    }));
    const store = vi.spyOn(dependencies.contentStore, 'encryptAndStore');
    const input = ingredientBatchRequestSchema.parse(BODY);
    const prepared = await prepareAndAnchor(service, input),
      record = [...records.values()][0];
    await service.prepare('session', input);
    expect(store).toHaveBeenCalledTimes(1);
    const payload = await readIngredientSdJwtClaims(JSON.parse(serialized).sdJwt);
    expect(payload).toMatchObject({
      credentialModel: 'batch-v1',
      ecosystemId: 'test-food',
      chainId: CHAIN_ID,
      credentialRegistry: CREDENTIAL_ADDRESS,
      batchRegistry: INGREDIENT_ADDRESS,
    });
    const chainBatch = {
      supplier: SUPPLIER,
      credentialId: record.credentialId,
      metadataHash: record.metadataHash,
      encryptedCid: record.encryptedCid,
      totalQuantity: record.quantity,
      availableQuantity: record.quantity,
      unit: encodeBytes32String(record.unit),
      producedAt: record.producedAt,
      expiresAt: record.expiresAt,
      status: 1,
    };
    const a = id('ingredient-order-A'),
      b = id('ingredient-order-B');
    let cancelled = false;
    let deliveryStage = 0;
    let orderExpiresAt = record.expiresAt;
    const chain: any = {
      chainId: CHAIN_ID,
      address: STAKEHOLDER_ADDRESS,
      assertDeployment: async () => {},
      prepare: vi.fn(),
      events: async (_c: string, _e: string, args: string[]) => [
        { requestId: args[0], status: 1, transactionHash: id('approval:' + args[0]) },
      ],
      read: async (_c: string, method: string, args: any[] = []) => {
        if (method === 'ingredients') return INGREDIENT_ADDRESS;
        if (method === 'credentials') return CREDENTIAL_ADDRESS;
        if (method === 'getBatch') return chainBatch;
        if (method === 'credentialTypeOf') return 2;
        if (method === 'getCredential')
          return {
            issuer: SUPPLIER,
            subject: SUPPLIER,
            credentialType: 2,
            credentialHash: record.credentialHash,
            encryptedCid: record.encryptedCid,
            expiresAt: record.expiresAt,
            status: 1,
          };
        if (method === 'getOrder')
          return {
            seller: SUPPLIER,
            buyer: '0x6000000000000000000000000000000000000006',
            itemId: id('item'),
            status: (cancelled && args[0] === a) || deliveryStage === 5 ? 3 : 1,
            requested: '2',
            dispatched: '0',
            expiresAt: orderExpiresAt,
          };
        if (_c === 'delivery' && method === 'get') return { stage: deliveryStage };
        if (method === 'getItem') return { kind: 1 };
        if (method === 'requestedBatch') return record.batchId;
        if (method === 'requestDecision') return { status: 1 };
        if (['isCredentialValid', 'isAuthorized', 'isValidTraceabilitySource'].includes(method))
          return true;
        throw new Error('Unexpected read ' + method);
      },
    };
    const runtime = new BatchRuntime({
      gateway: () => chain,
      agentProvider: async () => agent,
      authService: {
        getSession: async () => ({
          authenticated: true,
          authorizationReady: true,
          address: SUPPLIER,
          role: CompanyRole.SUPPLIER,
        }),
      } as any,
      contentStore: { ...dependencies.contentStore, retrieveAndDecrypt: async () => serialized },
      repository: new JsonProductionFlowRepository(join(directory, 'batch-runtime-empty.json')),
      ecosystemId: () => 'test-food',
      clock: () => NOW.getTime() / 1000,
    });
    const first = await runtime.detail('session', a),
      second = await runtime.detail('session', b);
    expect(first.credentialId).toBe(prepared.credentialId);
    expect(second.credentialId).toBe(first.credentialId);
    expect(first.attached && second.attached).toBe(true);
    expect(first.verification.verified && second.verification.verified).toBe(true);
    cancelled = true;
    expect(
      await runtime.dispatch(a, {
        seller: SUPPLIER,
        buyer: '0x6000000000000000000000000000000000000006',
      }),
    ).toBe('REQUIRED');
    expect((await runtime.detail('session', b)).verification.verified).toBe(true);
    cancelled = false;
    orderExpiresAt = NOW.getTime() / 1000 - 1;
    for (deliveryStage of [4, 5]) {
      const history = await runtime.detail('session', a);
      expect(history.orderDead).toBe(false);
      expect(history.verification.verified).toBe(true);
    }
    deliveryStage = 6;
    expect((await runtime.detail('session', a)).orderDead).toBe(true);
    expect(store).toHaveBeenCalledTimes(1);
    expect(chain.prepare).not.toHaveBeenCalled();
  });

  it.each([0, 1, 3])(
    'issues %i structured certifications without inventing optional values',
    async (count) => {
      const repository = dependencies.repository;
      const attachments = new Map<string, any>();
      const content = new Map<string, string>();
      repository.findAttachment = async (id) => attachments.get(id);
      repository.saveAttachment = async (record) => {
        attachments.set(record.id, record);
      };
      dependencies.contentStore = {
        encryptAndStore: async (value, key) => {
          content.set(key, value);
          return {
            cid: 'bafy-' + key,
            payload: {
              algorithm: 'aes-256-gcm',
              version: 1,
              ciphertext: key,
              iv: 'test',
              authTag: 'test',
            },
          };
        },
        decrypt: async (payload) => content.get(payload.ciphertext)!,
        retrieveEnvelope: async (cid) => ({
          algorithm: 'aes-256-gcm',
          version: 1,
          ciphertext: cid.slice('bafy-'.length),
          iv: 'test',
          authTag: 'test',
        }),
      };
      const issuer = new IngredientBatchService(dependencies);
      const operationId = randomUUID();
      const entries = [];
      for (let index = 0; index < count; index++) {
        const entryId = randomUUID();
        const document = await issuer.uploadCertificationDocument('session', {
          id: randomUUID(),
          operationId,
          certificationId: entryId,
          fileName: 'cert.png',
          mimeType: 'image/png',
          data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDfsAAAAASUVORK5CYII=',
        });
        entries.push({
          id: entryId,
          name: 'Organic',
          issuer: 'Stated organization',
          reference: 'CERT-' + index,
          noExpiry: true,
          scope: 'Company',
          documents: [document],
        });
      }
      const input = ingredientBatchRequestSchema.parse({
        ...BODY,
        operationId,
        originDetails: {
          countryCode: 'GH',
          countryName: 'Ghana',
        },
        allergen: { kind: 'declaresNone' },
        certificationEntries: entries,
        description: 'Optional supplier listing description.',
      });
      const prepared = await prepareAndAnchor(issuer, input);
      const record = await repository.find(prepared.batchId);
      const envelope = JSON.parse(
        await dependencies.contentStore.decrypt(record!.encryptedPayload),
      );
      const claims = await readIngredientSdJwtClaims(envelope.sdJwt);
      expect(envelope.metadata.description).toBe('Optional supplier listing description.');
      expect(claims).not.toHaveProperty('description');
      expect(claims.vct).toBe('urn:tracechain:credential:ingredient:sd-jwt:v3');
      expect(
        Object.keys(claims).filter((key) => /^certification_[a-f0-9]{32}$/.test(key)),
      ).toHaveLength(count);
      expect(claims).not.toHaveProperty('processingLocation');
      expect(claims).not.toHaveProperty('qualityTests');
      expect(claims).not.toHaveProperty('internalQualityRemarks');
    },
  );
  it('normalizes new decimals while leaving legacy whole litre records unchanged', () => {
    const originDetails = { countryCode: 'GH', countryName: 'Ghana' };
    const modern = ingredientBatchRequestSchema.parse({
      ...BODY,
      operationId: randomUUID(),
      originDetails,
      allergen: { kind: 'unknown' },
      quantity: '1.25',
      unit: 'litre',
    });
    expect(modern.quantity).toBe('1250');
    expect(modern.unit).toBe('mL');
    expect(ingredientBatchRequestSchema.parse({ ...BODY, unit: 'litre' }).unit).toBe('litre');
    for (const patch of [
      { quantity: '0.0001' },
      { quantity: '0' },
      { originDetails: { countryCode: 'EU', countryName: 'European Union' } },
      { allergen: { kind: 'contains' } },
    ])
      expect(
        ingredientBatchRequestSchema.safeParse({
          ...BODY,
          operationId: randomUUID(),
          originDetails,
          allergen: { kind: 'unknown' },
          ...patch,
        }).success,
      ).toBe(false);
  });
  it('rejects a certification issued in the future', () => {
    const certification = (issueDate: string) => ({
      ...BODY,
      operationId: randomUUID(),
      originDetails: { countryCode: 'GH', countryName: 'Ghana' },
      allergen: { kind: 'unknown' },
      certificationEntries: [
        {
          id: randomUUID(),
          name: 'Halal',
          issuer: 'Certifier',
          reference: 'REF-1',
          issueDate,
          noExpiry: true,
          scope: 'Company',
          documents: [
            {
              id: randomUUID(),
              fileName: 'certificate.pdf',
              mimeType: 'application/pdf',
              size: 10,
              sha256: 'ab'.repeat(32),
              cid: 'bafy-test',
            },
          ],
        },
      ],
    });
    const day = (offset: number) =>
      new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    expect(ingredientBatchRequestSchema.safeParse(certification(day(0))).success).toBe(true);
    const future = ingredientBatchRequestSchema.safeParse(certification(day(2)));
    expect(future.error?.issues.map((issue) => issue.message)).toEqual([
      'Issue date cannot be in the future.',
    ]);
  });
  it('rejects removed processing and quality fields from new registrations', () => {
    const modern = {
      ...BODY,
      operationId: randomUUID(),
      originDetails: { countryCode: 'GH', countryName: 'Ghana' },
      allergen: { kind: 'unknown' },
    };
    for (const removed of [
      { productionDateMeaning: 'processing' },
      { internalQualityRemarks: 'Legacy internal note' },
      { qualityTests: [] },
      {
        originDetails: {
          countryCode: 'GH',
          countryName: 'Ghana',
          processingLocation: 'Legacy processing site',
        },
      },
    ])
      expect(ingredientBatchRequestSchema.safeParse({ ...modern, ...removed }).success).toBe(false);
  });
  it('accepts one optional quality group, without documents, and covers it with the hash', () => {
    const modern = {
      ...BODY,
      operationId: randomUUID(),
      originDetails: { countryCode: 'GH', countryName: 'Ghana' },
      allergen: { kind: 'unknown' },
    };
    const entry = {
      id: randomUUID(),
      laboratoryName: 'Lab',
      reportNumber: 'R-1',
      testDate: '2026-10-01',
      sampleReference: 'S-1',
      testedBatchReference: 'B-1',
      results: 'Pass',
    };
    const parse = (quality: unknown) =>
      ingredientBatchRequestSchema.safeParse({ ...modern, quality }).success;
    expect(parse({ status: 'Released', tests: [entry] })).toBe(true);
    expect(parse({ status: 'Released', tests: Array(11).fill(entry) })).toBe(false);
    expect(parse({ status: 'Released', tests: [{ ...entry, documents: [] }] })).toBe(false);
    expect(
      parse({ status: 'x', tests: Array(10).fill({ ...entry, results: 'é'.repeat(4000) }) }),
    ).toBe(false);
    const base = {
      allergenInformation: '',
      batchId: 'B-1',
      category: 'cocoa',
      certifications: [],
      expiryDate: new Date(0),
      ingredientName: 'Cocoa',
      origin: 'Ghana',
      productionDate: new Date(0),
      quantity: '1',
      supplierWallet: SUPPLIER,
      unit: 'kg',
    };
    const quality = { status: 'Released', tests: [] };
    const hashed = canonicalIngredientMetadata({ ...base, quality });
    expect(JSON.parse(hashed).quality).toEqual(quality);
    expect(JSON.parse(canonicalIngredientMetadata(base))).not.toHaveProperty('quality');
    expect(visibleIngredientClaims(JSON.parse(hashed)).quality).toEqual(quality);
  });
  it('loads legacy metadata while omitting retired fields from the ingredient response', async () => {
    const batchId = id('LEGACY-001');
    const credentialId = `0x${'72'.repeat(32)}`;
    let metadataHash = '';
    const encryptedCid = 'bafy-legacy-ingredient';
    serialized = JSON.stringify({
      metadata: {
        allergenInformation: 'None declared',
        batchId: 'LEGACY-001',
        category: 'cocoa',
        certifications: ['Organic'],
        expiryDate: '2030-01-01T00:00:00.000Z',
        ingredientName: 'Legacy Cocoa',
        internalQualityRemarks: 'Do not expose this old note',
        origin: 'Ghana',
        originDetails: {
          countryCode: 'GH',
          countryName: 'Ghana',
          region: 'Ashanti',
          processingCountry: 'MY',
          processingLocation: 'Old processing site',
        },
        productionDate: '2026-10-01T00:00:00.000Z',
        productionDateMeaning: 'processing',
        qualityTests: [{ id: randomUUID(), results: 'Old laboratory result' }],
        quantity: '500',
        supplierWallet: SUPPLIER,
        unit: 'kg',
      },
    });
    metadataHash = `0x${createHash('sha256')
      .update(JSON.stringify(JSON.parse(serialized).metadata))
      .digest('hex')}`;
    Object.assign(dependencies.contentStore, { retrieveAndDecrypt: async () => serialized });
    await dependencies.repository.save({
      batchId,
      credentialHash: `0x${'74'.repeat(32)}`,
      credentialId,
      encryptedCid,
      encryptedPayload: {
        algorithm: 'aes-256-gcm',
        authTag: 'test-tag',
        ciphertext: 'test-ciphertext',
        iv: 'test-iv',
        version: 1,
      },
      expiresAt: 1_893_456_000,
      issuerDid: 'did:ethr:sepolia:0x02',
      metadataHash,
      producedAt: 1_759_276_800,
      quantity: '500',
      supplierWallet: SUPPLIER,
      unit: 'kg',
    });
    batch = {
      availableQuantity: '500',
      credentialId,
      encryptedCid,
      expiresAt: 1_893_456_000,
      metadataHash,
      producedAt: 1_759_276_800,
      status: 1,
      supplier: SUPPLIER,
      totalQuantity: '500',
      unit: 'kg',
    };
    vi.mocked(gateway.listBatchIds).mockResolvedValue([batchId]);

    const result = await service.list('session');
    expect(result.batches).toHaveLength(1);
    expect(result.batches[0]).toMatchObject({
      ingredientName: 'Legacy Cocoa',
      originDetails: { countryCode: 'GH', countryName: 'Ghana', region: 'Ashanti' },
    });
    expect(result.batches[0]).not.toHaveProperty('qualityTests');
    expect(result.batches[0]).not.toHaveProperty('internalQualityRemarks');
    expect(result.batches[0]).not.toHaveProperty('productionDateMeaning');
    expect(result.batches[0]?.originDetails).not.toHaveProperty('processingCountry');
    expect(result.batches[0]?.originDetails).not.toHaveProperty('processingLocation');
  });
  it('stores multiple certification files encrypted, binds references and discloses only one complete entry', async () => {
    const browser = await import(
      new URL('../../../test/helpers/legacy-holder.ts', import.meta.url).href
    );
    const holder = await browser.createMessagingAgent();
    const documents = new Map<string, any>(),
      contents = new Map<string, string>();
    const repo = {
      ...dependencies.repository,
      findAttachment: async (key: string) => documents.get(key),
      saveAttachment: async (record: any) => {
        documents.set(record.id, record);
      },
    };
    const store = {
      encryptAndStore: vi.fn(async (value: string, key: string) => {
        contents.set(key, value);
        return {
          cid: 'bafy-' + key,
          payload: {
            algorithm: 'aes-256-gcm' as const,
            version: 1 as const,
            iv: 'test',
            authTag: 'test',
            ciphertext: key,
          },
        };
      }),
      decrypt: async (payload: any) => contents.get(payload.ciphertext)!,
      retrieveAndDecrypt: async (cid: string) => contents.get(cid.slice('bafy-'.length))!,
      retrieveEnvelope: async (cid: string) => ({
        algorithm: 'aes-256-gcm' as const,
        version: 1 as const,
        iv: 'test',
        authTag: 'test',
        ciphertext: cid.slice('bafy-'.length),
      }),
    };
    const issuing = new IngredientBatchService({
      ...dependencies,
      repository: repo,
      contentStore: store,
      messagingIdentityResolver: { findIdentityByWallet: async () => ({ did: holder.did }) },
    });
    const operationId = randomUUID(),
      entryId = randomUUID(),
      otherId = randomUUID();
    const data =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDfsAAAAASUVORK5CYII=';
    const upload = (id: string, certificationId = entryId) =>
      issuing.uploadCertificationDocument('session', {
        id,
        operationId,
        certificationId,
        fileName: 'certification.png',
        mimeType: 'image/png',
        data,
      });
    const first = await upload(randomUUID()),
      second = await upload(randomUUID());
    const otherDocument = await upload(randomUUID(), otherId);
    const before = store.encryptAndStore.mock.calls.length;
    await upload(first.id);
    expect(store.encryptAndStore).toHaveBeenCalledTimes(before);
    const certification = {
      id: entryId,
      name: 'Organic',
      issuer: 'Supplier-stated certifier',
      reference: 'CERT-42',
      scope: 'This batch' as const,
      scopeReference: BODY.batchReference,
      noExpiry: true,
      documents: [first, second],
    };
    const input = ingredientBatchRequestSchema.parse({
      ...BODY,
      operationId,
      originDetails: {
        countryCode: 'GH',
        countryName: 'Ghana',
        region: 'Ashanti',
        privateAddress: 'Private source farm address',
      },
      allergen: { kind: 'unknown' },
      certificationEntries: [
        certification,
        { ...certification, id: otherId, reference: 'OTHER', documents: [otherDocument] },
      ],
    });
    // A "This batch" certification naming another batch is rejected before issuance.
    expect(
      ingredientBatchRequestSchema.safeParse({
        ...input,
        certificationEntries: [{ ...certification, scopeReference: 'WRONG-BATCH' }],
      }).success,
    ).toBe(false);
    const result = await prepareAndAnchor(issuing, input);
    const record = [...records.values()][0]!;
    const envelope = JSON.parse(
      record.encryptedPayload
        ? await store.decrypt(record.encryptedPayload)
        : await store.retrieveAndDecrypt(record.encryptedCid),
    );
    expect(record.certificationDocumentIds).toEqual([first.id, second.id, otherDocument.id]);
    expect((await issuing.drafts('session')).workflows[0]?.input).not.toHaveProperty(
      'supplierWallet',
    );
    batch = {
      supplier: SUPPLIER,
      credentialId: record.credentialId,
      metadataHash: record.metadataHash,
      encryptedCid: record.encryptedCid,
    } as ChainIngredientBatch;
    expect((await issuing.certificationDocument('session', result.batchId, first.id)).data).toBe(
      data,
    );
    await expect(
      issuing.prepare('session', {
        ...input,
        certificationEntries: [
          { ...certification, documents: [{ ...first, sha256: '0'.repeat(64) }] },
        ],
      }),
    ).rejects.toMatchObject({ code: 'DOCUMENT_BINDING_MISMATCH' });
    // Preserve explicit coverage of the legacy Ed25519 disclosure format.
    const decoded = await readIngredientSdJwtClaims(envelope.sdJwt);
    envelope.sdJwt = await issueIngredientSdJwt(agent, {
      holderDid: holder.did,
      issuerDid: record.issuerDid,
      issuedAt: Math.floor(NOW.getTime() / 1000),
      expiresAt: record.expiresAt,
      claims: Object.fromEntries(
        Object.entries(decoded).filter(
          ([key]) => !['iss', 'sub', 'vct', 'cnf', 'iat', 'exp'].includes(key),
        ),
      ) as any,
    });
    const audience = 'manufacturer',
      nonce = 'fresh-request';
    const now = Math.floor(Date.now() / 1000);
    const context = {
      requestId: 'exact-request',
      purpose: 'Origin verification',
      batchId: record.batchId,
      expiresAt: now + 240,
    };
    const contextPresentation = await browser.createSelectiveIngredientPresentation(
      holder,
      envelope.sdJwt,
      {
        audience,
        nonce,
        context,
        claims: ['countryOfOrigin'],
      },
    );
    const expected = {
      audience,
      nonce,
      now,
      context,
      requiredClaims: ['countryOfOrigin'],
      supplierWallet: SUPPLIER,
      issuerDid: record.issuerDid,
      batchId: record.batchId,
    };
    const contextVerified = await verifyIngredientSdJwtPresentation(
      agent,
      contextPresentation,
      expected,
    );
    expect(contextVerified.payload).toHaveProperty('countryOfOrigin', 'Ghana');
    expect(contextVerified.payload).not.toHaveProperty(certificationClaim(entryId));
    expect(contextVerified.payload).not.toHaveProperty('privateOriginAddress');
    for (const change of [
      { requestId: 'wrong-request' },
      { purpose: 'wrong-purpose' },
      { expiresAt: now - 1 },
    ])
      await expect(
        verifyIngredientSdJwtPresentation(agent, contextPresentation, {
          ...expected,
          context: { ...context, ...change },
        }),
      ).rejects.toThrow(/binding/);
    const selected = await browser.createSelectiveIngredientPresentation(holder, envelope.sdJwt, {
      audience,
      nonce,
      claims: ['countryOfOrigin', certificationClaim(entryId)],
    });
    const verified = await verifyIngredientSdJwtPresentation(agent, selected, {
      audience,
      nonce,
      now: Math.floor(Date.now() / 1000),
      requiredClaims: ['certifications'],
      supplierWallet: SUPPLIER,
      issuerDid: record.issuerDid,
      batchId: record.batchId,
    });
    expect(verified.payload[certificationClaim(entryId)]).toMatchObject({
      reference: 'CERT-42',
      scope: 'This batch',
    });
    expect(verified.payload).not.toHaveProperty(certificationClaim(otherId));
    expect(verified.payload).toMatchObject({
      category: input.category,
      quantity: input.quantity,
      unit: input.unit,
    });
    expect(verified.payload).not.toHaveProperty('privateOriginAddress');
    expect(verified.payload).not.toHaveProperty(certificationDocumentsClaim(first.id));
    const docsOnly = await browser.createSelectiveIngredientPresentation(holder, envelope.sdJwt, {
      audience,
      nonce,
      claims: [certificationDocumentsClaim(first.id)],
    });
    await expect(
      verifyIngredientSdJwtPresentation(agent, docsOnly, {
        audience,
        nonce,
        now: Math.floor(Date.now() / 1000),
        requiredClaims: [],
        supplierWallet: SUPPLIER,
        issuerDid: record.issuerDid,
        batchId: record.batchId,
      }),
    ).rejects.toThrow(/complete certification/);
    const sharedFiles = await browser.createSelectiveIngredientPresentation(
      holder,
      envelope.sdJwt,
      {
        audience,
        nonce,
        claims: [certificationClaim(entryId), certificationDocumentsClaim(first.id)],
      },
    );
    expect(
      (
        await verifyIngredientSdJwtPresentation(agent, sharedFiles, {
          audience,
          nonce,
          now: Math.floor(Date.now() / 1000),
          requiredClaims: ['certificationDocuments'],
          supplierWallet: SUPPLIER,
          issuerDid: record.issuerDid,
          batchId: record.batchId,
        })
      ).payload[certificationDocumentsClaim(first.id)],
    ).toMatchObject({ documents: [{ id: first.id }] });
    const tampered = sharedFiles
      .split('~')
      .map((part: string) => {
        try {
          const disclosure = JSON.parse(Buffer.from(part, 'base64url').toString());
          if (
            Array.isArray(disclosure) &&
            disclosure[1] === certificationDocumentsClaim(first.id)
          ) {
            disclosure[2].documents[0].sha256 = '0'.repeat(64);
            return Buffer.from(JSON.stringify(disclosure)).toString('base64url');
          }
        } catch {}
        return part;
      })
      .join('~');
    await expect(
      verifyIngredientSdJwtPresentation(agent, tampered, {
        audience,
        nonce,
        now: Math.floor(Date.now() / 1000),
        requiredClaims: ['certificationDocuments'],
        supplierWallet: SUPPLIER,
        issuerDid: record.issuerDid,
        batchId: record.batchId,
      }),
    ).rejects.toBeDefined();
    expect(await browser.readSelectiveIngredientClaims(sharedFiles)).not.toHaveProperty(
      certificationDocumentsClaim(second.id),
    );
    const foreign = new IngredientBatchService({
      ...dependencies,
      repository: repo,
      contentStore: store,
      authService: {
        requireSession: async () => ({
          ...(await authorizedAuthService().requireSession('session')),
          address: '0x5000000000000000000000000000000000000005',
        }),
      } as any,
    });
    await expect(
      foreign.certificationDocument('session', record.batchId, first.id),
    ).rejects.toMatchObject({ code: 'DOCUMENT_ACCESS_DENIED' });
  });
  it('rejects corrupt and unsupported uploads before storage and supports a stable retry after storage failure', async () => {
    const documents = new Map<string, any>(),
      repo = {
        ...dependencies.repository,
        findAttachment: async (key: string) => documents.get(key),
        saveAttachment: async (record: any) => {
          documents.set(record.id, record);
        },
      };
    const encryptAndStore = vi
      .fn()
      .mockRejectedValueOnce(new Error('Pinning failed'))
      .mockResolvedValue({
        cid: 'bafy-test',
        payload: { algorithm: 'aes-256-gcm', version: 1, iv: '', authTag: '', ciphertext: 'test' },
      });
    const uploader = new IngredientBatchService({
      ...dependencies,
      repository: repo,
      contentStore: { ...dependencies.contentStore, encryptAndStore },
    });
    const file = {
      id: randomUUID(),
      operationId: randomUUID(),
      certificationId: randomUUID(),
      fileName: 'cert.png',
      mimeType: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDfsAAAAASUVORK5CYII=',
    };
    for (const patch of [
      { data: Buffer.from('not an image').toString('base64') },
      { mimeType: 'text/html' },
      { data: Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64') },
      {
        fileName: 'bad.pdf',
        mimeType: 'application/pdf',
        data: Buffer.from('%PDF-1.7 fake %%EOF').toString('base64'),
      },
    ])
      await expect(
        uploader.uploadCertificationDocument('session', { ...file, ...patch }),
      ).rejects.toBeDefined();
    expect(encryptAndStore).not.toHaveBeenCalled();
    await expect(uploader.uploadCertificationDocument('session', file)).rejects.toMatchObject({
      code: 'DOCUMENT_STORAGE_UNAVAILABLE',
    });
    expect((await uploader.uploadCertificationDocument('session', file)).id).toBe(file.id);
  });
  it('filters a foreign Supplier batch from management reads before decryption', async () => {
    vi.mocked(gateway.listBatchIds).mockResolvedValue([`0x${'11'.repeat(32)}`]);
    batch = { supplier: '0x5000000000000000000000000000000000000005' } as ChainIngredientBatch;
    const decrypt = vi.fn();
    const reader = new IngredientBatchService({
      ...dependencies,
      contentStore: { ...dependencies.contentStore, decrypt },
    });
    expect((await reader.list('session')).batches).toEqual([]);
    expect(decrypt).not.toHaveBeenCalled();
  });

  it('stores quality in the hashed metadata and keeps it out of the batch credential', async () => {
    const quality = { status: 'Released', tests: [] };
    await prepareAndAnchor(service, { ...parsedBody(), quality });
    const envelope = JSON.parse(serialized);
    expect(envelope.metadata.quality).toEqual(quality);
    const record = await dependencies.repository.find(id(BODY.batchReference));
    expect(record!.metadataHash).toBe(
      `0x${createHash('sha256').update(JSON.stringify(envelope.metadata)).digest('hex')}`,
    );
    expect(await readIngredientSdJwtClaims(envelope.sdJwt)).not.toHaveProperty('quality');
  });

  it('uses confirmed remote metadata even when another Supplier has a local record', async () => {
    await prepareAndAnchor(service, parsedBody());
    const record = [...records.values()][0]!;
    record.supplierWallet = '0x5000000000000000000000000000000000000005';
    batch = {
      supplier: SUPPLIER,
      credentialId: record.credentialId,
      metadataHash: record.metadataHash,
      encryptedCid: record.encryptedCid,
    } as ChainIngredientBatch;
    vi.mocked(gateway.listBatchIds).mockResolvedValue([record.batchId]);
    const decrypt = vi.fn();
    const reader = new IngredientBatchService({
      ...dependencies,
      contentStore: { ...dependencies.contentStore, decrypt },
    });
    const result = await reader.list('session');
    expect(result.batches[0].ingredientName).toBe(BODY.ingredientName);
    expect(decrypt).not.toHaveBeenCalled();
  });

  it('fails closed when confirmed metadata is unavailable despite a matching local record', async () => {
    await prepareAndAnchor(service, parsedBody());
    const record = [...records.values()][0]!;
    batch = {
      supplier: SUPPLIER,
      credentialId: record.credentialId,
      metadataHash: record.metadataHash,
      encryptedCid: record.encryptedCid,
    } as ChainIngredientBatch;
    vi.mocked(gateway.listBatchIds).mockResolvedValue([record.batchId]);
    const decrypt = vi.fn();
    const reader = new IngredientBatchService({
      ...dependencies,
      contentStore: {
        ...dependencies.contentStore,
        decrypt,
        retrieveAndDecrypt: async () => {
          throw new Error('IPFS unavailable');
        },
      },
    });
    await expect(reader.list('session')).rejects.toMatchObject({
      code: 'INGREDIENT_METADATA_UNAVAILABLE',
    });
    expect(decrypt).not.toHaveBeenCalled();
  });

  it('re-reads one batch as the list shows it, and answers 404 for missing and foreign alike', async () => {
    await prepareAndAnchor(service, parsedBody());
    const record = [...records.values()][0]!;

    batch = {
      supplier: SUPPLIER,
      status: 1,
      availableQuantity: '5',
      totalQuantity: '5',
      credentialId: record.credentialId,
      metadataHash: record.metadataHash,
      encryptedCid: record.encryptedCid,
    } as ChainIngredientBatch;
    vi.mocked(gateway.listBatchIds).mockResolvedValue([record.batchId]);
    const app = createApp({ ingredientBatchService: service });
    const get = (path: string) =>
      request(app)
        .get(`/api/ingredient-batches${path}`)
        .set('Cookie', 'tracechain_session=test-session');
    const read = () => get(`/${record.batchId}`);
    const own = await read().expect(200);
    expect(own.body.batch).toEqual((await get('')).body.batches[0]);

    batch = { ...batch!, supplier: '0x5000000000000000000000000000000000000005' };
    const foreign = await read().expect(404);
    batch = null;
    const missing = await read().expect(404);
    expect(foreign.body).toEqual(missing.body);
    await get('/not-an-id').expect(400);
  });

  it('bounds concurrent registry reads when a Supplier has many batches', async () => {
    const ids = Array.from({ length: 17 }, (_, index) => id(`supplier-batch-${index}`));
    vi.mocked(gateway.listBatchIds).mockResolvedValue(ids);
    let active = 0;
    let peak = 0;
    vi.mocked(gateway.getBatch).mockImplementation(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      return null;
    });
    expect((await service.list('session')).batches).toEqual([]);
    expect(peak).toBe(8);
  });

  it('requires an authenticated SIWE session and authorized Supplier credential', async () => {
    const unauthenticated = new IngredientBatchService({
      ...dependencies,
      authService: {
        requireSession: async () => {
          throw new AuthError('AUTHENTICATION_REQUIRED', 'Authentication is required.', 401);
        },
      } as unknown as AuthService,
    });
    const app = createApp({ ingredientBatchService: unauthenticated });
    const response = await request(app).post('/api/ingredient-batches/prepare').send(BODY);
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('AUTHENTICATION_REQUIRED');
  });

  it('rejects a non-Supplier credential and missing on-chain permissions', async () => {
    const wrongRole = new IngredientBatchService({
      ...dependencies,
      authService: {
        requireSession: async () => ({
          address: SUPPLIER,
          onChainAuthorization: {
            checkedAt: new Date(),
            credentialHash: 'a'.repeat(64),
            role: CompanyRole.DISTRIBUTOR,
            status: 'AUTHORIZED',
          },
          credentialVerification: {
            authorizationReady: true,
            credentialHash: 'a'.repeat(64),
            role: CompanyRole.DISTRIBUTOR,
          },
          id: 'test-session',
        }),
      } as unknown as AuthService,
    });
    await expect(
      wrongRole.prepare('test-session', {
        ...BODY,
        expiryDate: new Date(BODY.expiryDate),
        productionDate: new Date(BODY.productionDate),
      }),
    ).rejects.toMatchObject({ code: 'SUPPLIER_AUTHORIZATION_REQUIRED', status: 403 });

    vi.mocked(gateway.getSupplierAccess).mockResolvedValue({
      credentialAuthorized: true,
      issuePermission: true,
      registerPermission: false,
      role: 2,
      status: 1,
    });
    await expect(
      service.prepare('test-session', {
        ...BODY,
        expiryDate: new Date(BODY.expiryDate),
        productionDate: new Date(BODY.productionDate),
      }),
    ).rejects.toMatchObject({ code: 'SUPPLIER_PERMISSION_REQUIRED', status: 403 });
  });

  it('prepares exact credential and batch calldata sequentially, then verifies completion', async () => {
    const app = createApp({ ingredientBatchService: service });
    const client = request(app);
    const first = await client
      .post('/api/ingredient-batches/prepare')
      .set('Cookie', 'tracechain_session=test-session')
      .send(BODY)
      .expect(200);
    expect(first.body.state).toBe('CREDENTIAL_REGISTRATION_REQUIRED');
    expect(first.body.transaction).toMatchObject({ chainId: CHAIN_ID, to: CREDENTIAL_ADDRESS });
    const credentialCall = new Interface([
      'function registerCredential(bytes32,bytes32,string,address,uint8,uint64)',
    ]).decodeFunctionData('registerCredential', first.body.transaction.data);
    expect(credentialCall[0]).toBe(first.body.credentialId);
    expect(credentialCall[2]).toBe('bafy-encrypted-ingredient-test');
    expect(getAddress(credentialCall[3])).toBe(getAddress(SUPPLIER));
    expect(Number(credentialCall[4])).toBe(2);
    expect(records.size).toBe(0);
    credential = {
      credentialHash: credentialCall[1],
      credentialType: 2,
      encryptedCid: credentialCall[2],
      expiresAt: Number(credentialCall[5]),
      issuer: SUPPLIER,
      status: 1,
      subject: SUPPLIER,
    };

    const second = await client
      .post('/api/ingredient-batches/prepare')
      .set('Cookie', 'tracechain_session=test-session')
      .send(BODY)
      .expect(200);
    expect(second.body.state).toBe('BATCH_REGISTRATION_REQUIRED');
    const record = [...records.values()][0]!;
    expect(second.body.transaction.to).toBe(INGREDIENT_ADDRESS);
    const batchCall = new Interface([
      'function registerBatch(bytes32,bytes32,string,bytes32,uint256,bytes32,uint64,uint64)',
    ]).decodeFunctionData('registerBatch', second.body.transaction.data);
    expect(batchCall[0]).toBe(record.batchId);
    expect(batchCall[1]).toBe(record.metadataHash);
    expect(batchCall[2]).toBe(record.encryptedCid);
    expect(batchCall[3]).toBe(record.credentialId);
    expect(batchCall[4].toString()).toBe('500');

    batch = {
      availableQuantity: '500',
      credentialId: record.credentialId,
      encryptedCid: record.encryptedCid,
      expiresAt: record.expiresAt,
      metadataHash: record.metadataHash,
      producedAt: record.producedAt,
      status: 1,
      supplier: SUPPLIER,
      totalQuantity: '500',
      unit: batchCall[5],
    };
    const completed = await client
      .post('/api/ingredient-batches/prepare')
      .set('Cookie', 'tracechain_session=test-session')
      .send(BODY)
      .expect(200);
    expect(completed.body).toMatchObject({
      batchId: record.batchId,
      credentialId: record.credentialId,
      state: 'COMPLETE',
      supplierWallet: getAddress(SUPPLIER),
    });
    expect(records.size).toBe(1);

    vi.mocked(gateway.listBatchIds).mockResolvedValue([record.batchId]);
    const listed = await client
      .get('/api/ingredient-batches')
      .set('Cookie', 'tracechain_session=test-session')
      .expect(200);
    expect(listed.body.batches).toEqual([
      expect.objectContaining({
        batchId: record.batchId,
        batchReference: BODY.batchReference,
        credentialId: record.credentialId,
        ingredientName: BODY.ingredientName,
        quantity: BODY.quantity,
      }),
    ]);
  });

  it('rebuilds confirmed credential metadata from IPFS despite a modified local issuer', async () => {
    const input = {
      ...BODY,
      expiryDate: new Date(BODY.expiryDate),
      productionDate: new Date(BODY.productionDate),
    };
    await prepareAndAnchor(service, input);
    const record = [...records.values()][0]!;
    records.set(record.batchId, { ...record, issuerDid: 'did:example:other' });
    expect((await service.prepare('test-session', input)).state).toBe(
      'BATCH_REGISTRATION_REQUIRED',
    );
  });

  it('does not accept edited registration metadata from a local confirmed-credential cache', async () => {
    const input = parsedBody();
    await prepareAndAnchor(service, input);
    const record = [...records.values()][0]!;
    const edited = { ...input, ingredientName: 'Edited after signing' };
    const envelope = JSON.parse(
      record.encryptedPayload
        ? await dependencies.contentStore.decrypt(record.encryptedPayload)
        : await dependencies.contentStore.retrieveAndDecrypt!(record.encryptedCid),
    );
    records.set(record.batchId, {
      ...record,
      metadataHash: `0x${createHash('sha256')
        .update(JSON.stringify({ ...envelope.metadata, ingredientName: edited.ingredientName }))
        .digest('hex')}`,
    });
    await expect(service.prepare('session', edited)).rejects.toMatchObject({
      code: 'WORKFLOW_CONFLICT',
    });
  });

  it.each(['deleted', 'empty', 'malformed'])(
    'rebuilds confirmed drafts from encrypted IPFS when the local cache is %s',
    async (cacheState) => {
      const first = await service.prepare('session', parsedBody());
      anchor(first);
      await service.prepare('session', parsedBody());
      const record = [...records.values()][0]!;
      const filePath = join(directory, 'recovery-' + cacheState, 'ingredient-batches.json');
      const repository = new JsonIngredientBatchWorkflowRepository(filePath);
      await repository.save(record);
      if (cacheState === 'deleted') await rm(filePath);
      else await writeFile(filePath, cacheState === 'empty' ? '' : '{truncated');

      vi.mocked(gateway.listIngredientCredentialIds).mockResolvedValue([record.credentialId]);
      const recovered = new IngredientBatchService({ ...dependencies, repository });

      await expect(recovered.drafts('session')).resolves.toMatchObject({
        workflows: [
          expect.objectContaining({
            batchId: record.batchId,
            input: expect.objectContaining({ batchReference: BODY.batchReference }),
          }),
        ],
      });
      if (cacheState === 'deleted' || cacheState === 'empty') {
        await expect(repository.listForSupplier(SUPPLIER)).resolves.toHaveLength(1);
      } else {
        await expect(repository.listForSupplier(SUPPLIER)).rejects.toMatchObject({
          code: 'LOCAL_CACHE_CORRUPTED',
        });
        await expect(readFile(filePath)).resolves.toEqual(Buffer.from('{truncated'));
        const files = await readdir(join(directory, 'recovery-' + cacheState));
        const backup = files.find((name) => name.endsWith('.bak'));
        expect(backup).toBeDefined();
        await expect(readFile(join(directory, 'recovery-' + cacheState, backup!))).resolves.toEqual(
          Buffer.from('{truncated'),
        );
      }
    },
  );

  it('recovers a confirmed credential when the local workflow journal is unreadable', async () => {
    const input = parsedBody();
    await prepareAndAnchor(service, input);
    dependencies.repository.find = async () => {
      throw new Error('corrupt local journal');
    };
    dependencies.repository.save = async () => {
      throw new Error('local cache must not be written');
    };
    expect((await service.prepare('session', input)).state).toBe('BATCH_REGISTRATION_REQUIRED');
  });

  it('starts a fresh registration after a cancelled and edited first transaction', async () => {
    const first = await service.prepare('session', parsedBody());
    const edited = await service.prepare('session', { ...parsedBody(), ingredientName: 'Edited' });
    expect(edited.state).toBe('CREDENTIAL_REGISTRATION_REQUIRED');
    expect(edited.transaction!.data).not.toBe(first.transaction!.data);
    expect(records.size).toBe(0);
    expect((await service.drafts('session')).workflows).toEqual([]);
  });

  it('resumes from the confirmed credential even when an earlier pending attempt mines', async () => {
    const pending = await service.prepare('session', parsedBody());
    await service.prepare('session', parsedBody()); // retry while the first is still pending
    anchor(pending);
    const resumed = await service.prepare('session', parsedBody());
    expect(resumed.state).toBe('BATCH_REGISTRATION_REQUIRED');
    expect([...records.values()][0]).toMatchObject({
      credentialHash: credential!.credentialHash,
      encryptedCid: credential!.encryptedCid,
    });
    expect((await service.drafts('session')).workflows).toHaveLength(1);
  });

  it('holds the reference when details differ from the confirmed credential', async () => {
    anchor(await service.prepare('session', parsedBody()));
    await expect(
      service.prepare('session', { ...parsedBody(), ingredientName: 'Different' }),
    ).rejects.toMatchObject({
      code: 'WORKFLOW_CONFLICT',
      status: 409,
      message: expect.stringContaining('Enter the original details to resume'),
    });
    expect(records.size).toBe(0);
  });

  it('resumes a draft made with quality when quality is no longer sent', async () => {
    const first = await service.prepare('session', {
      ...parsedBody(),
      quality: { status: 'Released', tests: [] },
    });
    anchor(first);
    const resumed = await service.prepare('session', parsedBody());
    expect(resumed.metadataHash).toBe(first.metadataHash);
  });

  it('refuses another Supplier reference without reading its content', async () => {
    anchor(await service.prepare('session', parsedBody()));
    const other = '0x5000000000000000000000000000000000000005';
    credential = { ...credential!, issuer: other, subject: other };
    const retrieve = vi.spyOn(dependencies.contentStore, 'retrieveEnvelope');
    await expect(service.prepare('session', parsedBody())).rejects.toMatchObject({
      code: 'DUPLICATE_BATCH',
    });
    expect(retrieve).not.toHaveBeenCalled();
    expect(records.size).toBe(0);
  });

  it('ignores a stale unconfirmed record in prepare and drafts', async () => {
    anchor(await service.prepare('session', parsedBody()));
    await service.prepare('session', parsedBody());
    credential = null; // the saved record is now one the chain does not confirm
    expect((await service.drafts('session')).workflows).toEqual([]);
    const fresh = await service.prepare('session', { ...parsedBody(), ingredientName: 'New' });
    expect(fresh.state).toBe('CREDENTIAL_REGISTRATION_REQUIRED');
  });

  it('rebuilds a registered batch with no local record and rejects another owner', async () => {
    anchor(await service.prepare('session', parsedBody()));
    await service.prepare('session', parsedBody());
    const record = [...records.values()][0]!;
    records.clear();
    batch = {
      availableQuantity: record.quantity,
      credentialId: record.credentialId,
      encryptedCid: record.encryptedCid,
      expiresAt: record.expiresAt,
      metadataHash: record.metadataHash,
      producedAt: record.producedAt,
      status: 1,
      supplier: SUPPLIER,
      totalQuantity: record.quantity,
      unit: encodeBytes32String(record.unit),
    };
    expect((await service.prepare('session', parsedBody())).state).toBe('COMPLETE');
    expect(records.size).toBe(1);

    records.clear();
    batch = { ...batch, supplier: '0x5000000000000000000000000000000000000005' };
    const retrieve = vi.spyOn(dependencies.contentStore, 'retrieveEnvelope');
    await expect(service.prepare('session', parsedBody())).rejects.toMatchObject({
      code: 'DUPLICATE_BATCH',
    });
    expect(retrieve).not.toHaveBeenCalled();
    expect(records.size).toBe(0);
  });

  it('replaces an older unconfirmed record that used a different credential ID', async () => {
    const repository = new JsonIngredientBatchWorkflowRepository(
      join(directory, 'stale', 'ingredient-batches.json'),
    );
    const issuer = new IngredientBatchService({ ...dependencies, repository });
    const first = await issuer.prepare('session', parsedBody());
    anchor(first);
    await issuer.prepare('session', parsedBody());
    const confirmed = (await repository.find(first.batchId))!;
    await repository.save(
      {
        ...confirmed,
        credentialId: id('urn:uuid:old'),
        credentialHash: id('old'),
        encryptedCid: 'bafy-old',
      },
      first.credentialId,
    );
    expect((await issuer.prepare('session', parsedBody())).state).toBe(
      'BATCH_REGISTRATION_REQUIRED',
    );
    expect((await repository.find(first.batchId))?.credentialId).toBe(first.credentialId);
  });

  it('serializes read-modify-write updates across repository instances', async () => {
    await prepareAndAnchor(service, parsedBody());
    const first = [...records.values()][0]!;
    const second = {
      ...first,
      batchId: id('concurrent-batch'),
      credentialId: id('concurrent-credential'),
      credentialHash: id('concurrent-hash'),
    };
    const filePath = join(directory, 'concurrent', 'ingredient-batches.json');
    const firstRepository = new JsonIngredientBatchWorkflowRepository(filePath);
    const secondRepository = new JsonIngredientBatchWorkflowRepository(filePath);

    await Promise.all([firstRepository.save(first), secondRepository.save(second)]);

    await expect(firstRepository.listForSupplier(SUPPLIER)).resolves.toHaveLength(2);
  });

  it('preserves a corrupt attachment journal instead of overwriting pending uploads', async () => {
    const filePath = join(directory, 'attachments', 'ingredient-batches.json');
    await mkdir(join(directory, 'attachments'), { recursive: true });
    const original = Buffer.from('{pending upload metadata truncated');
    await writeFile(filePath + '.attachments', original);
    const repository = new JsonIngredientBatchWorkflowRepository(filePath);

    await expect(
      repository.saveAttachment!({
        id: randomUUID(),
        operationId: randomUUID(),
        certificationId: randomUUID(),
        supplierWallet: getAddress(SUPPLIER),
        sha256: 'a'.repeat(64),
        cid: 'bafy-pending-document',
        payload: {
          algorithm: 'aes-256-gcm',
          authTag: 'test-tag',
          ciphertext: 'encrypted-payload',
          iv: 'test-iv',
          version: 1,
        },
      }),
    ).rejects.toMatchObject({ code: 'LOCAL_CACHE_CORRUPTED' });
    await expect(readFile(filePath + '.attachments')).resolves.toEqual(original);
    const backups = await readdir(join(directory, 'attachments'));
    const backup = backups.find((name) => name.endsWith('.bak'));
    expect(backup).toBeDefined();
    await expect(readFile(join(directory, 'attachments', backup!))).resolves.toEqual(original);
  });

  it('reports corrupt workflow storage separately from blockchain outages while initializing empty files cleanly', async () => {
    const emptyDirectory = join(directory, 'http-empty');
    const emptyFilePath = join(emptyDirectory, 'ingredient-batches.json');
    await mkdir(emptyDirectory, { recursive: true });
    await writeFile(emptyFilePath, '');
    const emptyRepository = new JsonIngredientBatchWorkflowRepository(emptyFilePath);
    const emptyApp = createApp({
      ingredientBatchService: new IngredientBatchService({
        ...dependencies,
        repository: emptyRepository,
      }),
    });
    const emptyResponse = await request(emptyApp)
      .post('/api/ingredient-batches/prepare')
      .set('Cookie', 'tracechain_session=test-session')
      .send(BODY)
      .expect(200);
    expect(emptyResponse.body.state).toBe('CREDENTIAL_REGISTRATION_REQUIRED');
    const emptyDirFiles = await readdir(emptyDirectory);
    expect(emptyDirFiles.some((name) => name.endsWith('.bak'))).toBe(false);

    const directoryPath = join(directory, 'http-corruption');
    const filePath = join(directoryPath, 'ingredient-batches.json');
    await mkdir(directoryPath, { recursive: true });
    await writeFile(filePath, '{corrupt');
    const repository = new JsonIngredientBatchWorkflowRepository(filePath);
    const app = createApp({
      ingredientBatchService: new IngredientBatchService({ ...dependencies, repository }),
    });

    const response = await request(app)
      .post('/api/ingredient-batches/prepare')
      .set('Cookie', 'tracechain_session=test-session')
      .send(BODY)
      .expect(503);

    expect(response.body.error.code).toBe('LOCAL_CACHE_CORRUPTED');
    await expect(readFile(filePath)).resolves.toEqual(Buffer.from('{corrupt'));
    const backups = await readdir(directoryPath);
    expect(backups.some((name) => name.endsWith('.bak'))).toBe(true);
  });

  it('never treats an unreadable chain as an empty one', async () => {
    vi.mocked(gateway.getCredential).mockRejectedValue(new Error('rpc down'));
    await expect(service.prepare('session', parsedBody())).rejects.toMatchObject({ status: 503 });
    expect(dependencies.contentStore.encryptAndStore).not.toHaveBeenCalled();
  });

  it('does not prepare a transaction when encrypted IPFS storage fails', async () => {
    const unavailable = new IngredientBatchService({
      ...dependencies,
      contentStore: {
        decrypt: vi.fn(),
        encryptAndStore: vi.fn().mockRejectedValue(new Error('pinning unavailable')),
      },
    });
    await expect(
      unavailable.prepare('test-session', {
        ...BODY,
        expiryDate: new Date(BODY.expiryDate),
        productionDate: new Date(BODY.productionDate),
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTED_STORAGE_UNAVAILABLE', status: 503 });
  });

  it('uploads only an AES-GCM encrypted credential envelope to the pinning service', async () => {
    const plaintext = JSON.stringify({ credential: { proof: { jwt: 'sensitive-jwt' } } });
    let uploaded = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = init.body as FormData;
        uploaded = await (body.get('file') as Blob).text();
        return {
          json: async () => ({ IpfsHash: 'bafy-encrypted-ingredient' }),
          ok: true,
          status: 200,
        };
      }),
    );
    const store = new IpfsEncryptedCredentialStore(
      Buffer.alloc(32, 7),
      'https://example.invalid/pinning',
      'test-token',
    );

    const stored = await store.encryptAndStore(plaintext, `0x${'12'.repeat(32)}`);

    expect(stored.cid).toBe('bafy-encrypted-ingredient');
    expect(uploaded).not.toContain('sensitive-jwt');
    expect(uploaded).not.toContain('credential');
    expect(await store.decrypt(stored.payload)).toBe(plaintext);
  });

  it('verifies certification attachments from encrypted IPFS when local attachment index is absent', async () => {
    const operationId = randomUUID();
    const certificationId = randomUUID();
    const documentId = randomUUID();
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDfsAAAAASUVORK5CYII=';
    const uploadPayload = {
      id: documentId,
      operationId,
      certificationId,
      fileName: 'cert.png',
      mimeType: 'image/png',
      data: pngBase64,
    };
    const sha256 = createHash('sha256').update(Buffer.from(pngBase64, 'base64')).digest('hex');
    const remoteCid = 'bafy-remote-attachment';
    const remoteService = new IngredientBatchService({
      ...dependencies,
      repository: {
        ...dependencies.repository,
        findAttachment: async () => undefined,
      },
      contentStore: {
        ...dependencies.contentStore,
        retrieveAndDecrypt: async (cid: string) => {
          if (cid === remoteCid) return JSON.stringify(uploadPayload);
          throw new Error('Unexpected CID');
        },
      },
    });

    const prepared = await remoteService.prepare('session', {
      ...parsedBody(),
      operationId,
      certificationEntries: [
        {
          id: certificationId,
          name: 'GMP',
          issuer: 'SGS',
          reference: 'CERT-1',
          noExpiry: true,
          scope: 'Company',
          documents: [
            {
              id: documentId,
              fileName: 'cert.png',
              mimeType: 'image/png',
              size: Buffer.from(pngBase64, 'base64').length,
              sha256,
              cid: remoteCid,
            },
          ],
        },
      ],
    });
    expect(prepared.state).toBe('CREDENTIAL_REGISTRATION_REQUIRED');
    expect(prepared.credentialId).toMatch(/^0x/);
  });
});

function authorizedAuthService() {
  return {
    requireSession: async (sessionId: string | undefined) => {
      if (!sessionId)
        throw new AuthError('AUTHENTICATION_REQUIRED', 'Authentication is required.', 401);
      return {
        address: getAddress(SUPPLIER),
        onChainAuthorization: {
          checkedAt: new Date(),
          credentialHash: 'a'.repeat(64),
          role: CompanyRole.SUPPLIER,
          status: 'AUTHORIZED',
        },
        credentialVerification: {
          authorizationReady: true,
          credentialHash: 'a'.repeat(64),
          role: CompanyRole.SUPPLIER,
        },
        id: sessionId,
      };
    },
  } as unknown as AuthService;
}
