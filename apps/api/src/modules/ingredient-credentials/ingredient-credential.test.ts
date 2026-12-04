import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CompanyRole } from '@tracechain/shared';
import {
  createOrGetSupplierIssuerDid,
  createTraceChainAgent,
  issueIngredientSdJwt,
  verifyIssuedIngredientOrderSdJwt,
  verifyIssuedIngredientSdJwt,
  type TraceChainAgent,
} from '@tracechain/ssi';
import cookieParser from 'cookie-parser';
import { encodeBytes32String, id, Wallet } from 'ethers';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { OrdersGateway } from '../orders/orders.gateway.js';
import {
  IngredientCredentialGateway,
  isDeadIngredientOrder,
} from './ingredient-credential.gateway.js';
import { JsonIngredientCredentialRepository } from './ingredient-credential.repository.js';
import { createIngredientCredentialRouter } from './ingredient-credential.routes.js';
import { IngredientCredentialService } from './ingredient-credential.service.js';

const supplier = Wallet.createRandom().address,
  manufacturer = Wallet.createRandom().address,
  outsider = Wallet.createRandom().address;
const orderId = id('ingredient-order'),
  batchId = id('COCOA-1'),
  batchCredentialId = id('urn:batch-credential');
const later = Math.floor(Date.now() / 1000) + 3600;
const sha256 = (value: string) => `0x${createHash('sha256').update(value).digest('hex')}`;
const quality = { status: 'Released', tests: [] };
const batchMetadata = {
  batchId: 'COCOA-1',
  category: 'Cocoa',
  certifications: ['Organic'],
  certificationEntries: [
    {
      id: '3b241101-e2bb-4255-8caf-4136c566a962',
      name: 'Organic',
      issuer: 'Certifier',
      reference: 'ORG-1',
      noExpiry: true,
      scope: 'Company',
      documents: [{ cid: 'secret-document' }],
    },
  ],
  ingredientName: 'Cocoa beans',
  origin: 'Ghana',
  originDetails: { countryCode: 'GH', countryName: 'Ghana', privateAddress: 'secret-address' },
  price: '99',
  quality,
  supplierWallet: supplier,
};

let directory: string,
  agent: TraceChainAgent,
  run = 0;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tc-ingredient-credentials-'));
  agent = await createTraceChainAgent({
    chainId: 11155111,
    networkName: 'sepolia',
    rpcUrl: 'https://example.invalid',
    kmsSecretKey: '7'.repeat(64),
    publicStorePath: join(directory, 'metadata.json'),
    privateKeyStorePath: join(directory, 'keys.json'),
  });
});
afterAll(() => rm(directory, { recursive: true, force: true }));

let state: ReturnType<typeof initialState>;
const initialState = () => ({
  policy: 1 as 1 | 'absent',
  decision: 1,
  stage: 3,
  permitted: true,
  usable: true as boolean | 'unreadable',
  adminRevoked: false,
  metadata: batchMetadata as Record<string, unknown>,
  served: JSON.stringify({ metadata: batchMetadata }),
  order: { status: '1', dispatched: '0', expiresAt: String(later) } as Record<string, string>,
  custodyDispatched: '0',
  received: '0',
  credentials: new Map<string, Record<string, any>>(),
  takenIds: 0,
});

const chainGateway = {
  chainId: 31337,
  address: supplier,
  credentialRegistryLinked: async () => true,
  prepare: async (_actor: string, _contract: string, method: string, args: unknown[]) => ({
    chainId: 31337,
    to: supplier,
    data: JSON.stringify([method, ...args]),
    value: '0x0',
  }),
  read: async (_contract: string, method: string, args: any[] = []) => {
    switch (method) {
      case 'productCredentialPolicy':
        if (state.policy === 'absent')
          throw Object.assign(new Error('revert'), { code: 'CALL_EXCEPTION', data: '0x' });
        return 1;
      case 'getOrder':
        return {
          seller: supplier,
          buyer: manufacturer,
          itemId: id('item'),
          requested: '20',
          ...state.order,
        };
      case 'getItem':
        return { kind: '1' };
      case 'requestDecision':
        return { status: state.decision };
      case 'requestedBatch':
        return batchId;
      case 'ingredientDeliveryPolicy':
        return 1;
      case 'approvedReceivedQuantity':
        return state.received;
      case 'get':
        return { stage: state.stage };
      case 'custodyOrders':
        return { dispatched: state.custodyDispatched };
      case 'getBatch':
        return {
          supplier,
          credentialId: batchCredentialId,
          metadataHash: sha256(JSON.stringify(state.metadata)),
          encryptedCid: 'batch-cid',
          unit: encodeBytes32String('kg'),
          producedAt: String(later - 7200),
          expiresAt: String(later + 3600),
        };
      case 'isValidTraceabilitySource':
        if (state.usable === 'unreadable') throw new Error('unreadable');
        return state.usable;
      case 'isAuthorized':
        return true;
      case 'hasPermission':
        return state.permitted;
      case 'credentialTypeOf':
        if (state.takenIds > 0) {
          state.takenIds -= 1;
          state.credentials.set(args[0], { issuer: outsider, credentialType: 2, status: 1 });
        }
        return state.credentials.get(args[0])?.credentialType ?? 0;
      case 'getCredential':
        return {
          credentialHash: id(''),
          subject: outsider,
          ...state.credentials.get(args[0]),
        };
      case 'isCredentialValid':
        return state.credentials.get(args[0])?.status === 1;
      case 'credentialIdByHash':
        return `0x${'0'.repeat(64)}`;
      case 'administratorRevoked':
        return state.adminRevoked;
      case 'administratorSuspension':
        return false;
      default:
        throw new Error(`Unexpected ${method}`);
    }
  },
} as unknown as OrdersGateway;

/** Applies a prepared registration, as the Supplier's wallet would. */
function register(transaction: { data: string }, subject?: string) {
  const [, credentialId, credentialHash, , holder, credentialType] = JSON.parse(transaction.data);
  state.credentials.set(credentialId, {
    credentialHash,
    issuer: supplier,
    subject: subject ?? holder,
    credentialType,
    status: 1,
  });
}

let service: IngredientCredentialService;
let repository: JsonIngredientCredentialRepository;
let stored: string[];
let app: express.Express;
beforeEach(() => {
  state = initialState();
  stored = [];
  repository = new JsonIngredientCredentialRepository(join(directory, `records-${run++}.json`));
  const sessions: Record<string, [string, CompanyRole]> = {
    supplier: [supplier, CompanyRole.SUPPLIER],
    manufacturer: [manufacturer, CompanyRole.MANUFACTURER],
    outsider: [outsider, CompanyRole.SUPPLIER],
  };
  const gateway = new IngredientCredentialGateway(chainGateway);
  service = new IngredientCredentialService({
    agentProvider: async () => agent,
    authService: {
      getSession: async (sessionId?: string) => {
        const session = sessions[sessionId ?? ''];
        return session
          ? {
              authenticated: true,
              authorizationReady: true,
              address: session[0],
              role: session[1],
            }
          : { authenticated: false };
      },
    } as any,
    batches: { find: async () => undefined },
    contentStore: {
      encryptAndStore: async (value: string) => ({
        cid: `cid-${stored.push(value) - 1}`,
        payload: value,
      }),
      decrypt: async (payload: any) => payload,
      retrieveAndDecrypt: async () => state.served,
    } as any,
    ecosystemId: () => 'acme-food',
    gateway: () => gateway,
    repository,
  });
  app = express();
  app.use(cookieParser(), express.json());
  app.use(
    '/api/ingredient-credentials',
    createIngredientCredentialRouter(() => service, 'session'),
  );
});

const url = `/api/ingredient-credentials/${orderId}`;
const prepare = (who = 'supplier') =>
  request(app).post(`${url}/prepare`).set('Cookie', `session=${who}`);
const detail = (who: string) => request(app).get(url).set('Cookie', `session=${who}`);
const records = async () => Object.values(await repository.list());
const gate = () => service.dispatchState(orderId, { seller: supplier, buyer: manufacturer });

describe('Per-order Ingredient Credential', () => {
  it('reuses one credential on retry and verifies for the Manufacturer only', async () => {
    const first = (await prepare().expect(200)).body;
    expect(first.state).toBe('REGISTRATION_REQUIRED');
    expect((await prepare().expect(200)).body).toEqual(first);
    expect(await records()).toHaveLength(1);
    expect(stored).toHaveLength(1);
    await expect(gate()).resolves.toBe('REQUIRED');
    register(first.transaction);
    await expect(gate()).resolves.toBe('ALLOWED');
    expect((await prepare().expect(200)).body).toEqual({
      state: 'REGISTERED',
      credentialId: first.credentialId,
    });

    const held = (await detail('manufacturer').expect(200)).body;
    expect(held.verification).toMatchObject({ verified: true });
    expect(held.credential.claims).toMatchObject({
      ecosystemId: 'acme-food',
      orderId,
      batchId,
      supplierWallet: supplier,
      manufacturerWallet: manufacturer,
      batchCredentialId,
      batchReference: 'COCOA-1',
      ingredientName: 'Cocoa beans',
      allocatedQuantity: '20',
      unit: 'kg',
      origin: 'Ghana',
      certificationDetails: ['Organic'],
      quality,
    });
    expect(JSON.stringify(held.credential.claims)).not.toMatch(/secret-|"price"/);
    // Only the credential ID and ecosystem are in the clear; the rest travel as disclosures.
    const signed = JSON.parse(
      Buffer.from(held.credential.sdJwt.split('.')[1], 'base64url').toString(),
    );
    expect(signed).toMatchObject({ ecosystemId: 'acme-food', credentialId: first.credentialId });
    for (const hidden of [
      'orderId',
      'batchId',
      'supplierWallet',
      'ingredientName',
      'quality',
      'manufacturerWallet',
      'batchCredentialId',
    ])
      expect(signed).not.toHaveProperty(hidden);

    const seller = (await detail('supplier').expect(200)).body;
    expect(seller).toMatchObject({ status: 'REGISTERED', ingredientSourceValid: true });
    expect(seller).not.toHaveProperty('credential');
    await detail('outsider').expect(404);
  });

  it('never verifies a stored copy that withholds a binding claim', async () => {
    register((await prepare().expect(200)).body.transaction);
    const [[key, record]] = Object.entries(await repository.list()) as [[string, any]];
    const envelope = JSON.parse(record.encryptedPayload);
    envelope.sdJwt = envelope.sdJwt
      .split('~')
      .filter(
        (part: string, index: number) =>
          !index || !part || JSON.parse(Buffer.from(part, 'base64url').toString())[1] !== 'orderId',
      )
      .join('~');
    await repository.update(key, record.credentialId, {
      ...record,
      encryptedPayload: JSON.stringify(envelope),
    });
    const body = (await detail('manufacturer').expect(200)).body;
    expect(body.verification).toMatchObject({
      verified: false,
      checks: { signedClaimsValid: false },
    });
    expect(body).not.toHaveProperty('credential');
  });

  it('is never accepted as the batch credential, nor the reverse', async () => {
    const prepared = (await prepare().expect(200)).body;
    register(prepared.transaction);
    const now = Math.floor(Date.now() / 1000);
    const perOrder = (await detail('manufacturer').expect(200)).body.credential.sdJwt;
    const issuerDid = (await createOrGetSupplierIssuerDid(agent, supplier)).identifier.did;
    await expect(
      verifyIssuedIngredientSdJwt(agent, perOrder, { issuerDid, now, supplierWallet: supplier }),
    ).rejects.toThrow();
    const batch = await issueIngredientSdJwt(agent, {
      claims: {
        credentialId: 'urn:batch',
        batchId,
        ingredientName: 'Cocoa beans',
        supplierWallet: supplier,
      },
      holderWallet: supplier,
      issuerDid,
      issuedAt: now,
      expiresAt: later,
    });
    await expect(
      verifyIssuedIngredientOrderSdJwt(agent, batch, {
        issuerDid,
        ecosystemId: 'acme-food',
        orderId,
        batchId,
        holderWallet: manufacturer,
        now,
      }),
    ).rejects.toThrow();
    // Same on-chain type 2: a record whose subject is not the buyer is not this order's credential.
    register(prepared.transaction, supplier);
    await expect(gate()).resolves.toBe('REQUIRED');
  });

  it('issues from an older batch without quality, origin details or certification entries', async () => {
    const { quality: _q, originDetails: _o, certificationEntries: _c, ...old } = batchMetadata;
    state.metadata = old;
    state.served = JSON.stringify({ metadata: old });
    register((await prepare().expect(200)).body.transaction);
    const { claims } = (await detail('manufacturer').expect(200)).body.credential;
    expect(claims).toMatchObject({ origin: 'Ghana', certificationDetails: ['Organic'] });
    expect(claims).not.toHaveProperty('quality');
    expect(claims).not.toHaveProperty('certificationEntries');
  });

  it('keeps unreadable or mismatching batch metadata retryable', async () => {
    const good = state.served;
    for (const served of [
      'not json',
      JSON.stringify({ metadata: { ...batchMetadata, ingredientName: 'Altered' } }),
    ]) {
      state.served = served;
      const failed = await prepare().expect(503);
      expect(failed.body.error.code).toBe('INGREDIENT_METADATA_UNAVAILABLE');
    }
    expect(await records()).toHaveLength(0);
    state.served = good;
    await prepare().expect(200);
  });

  it('waits for the on-chain approval and refuses other callers', async () => {
    state.decision = 0;
    state.stage = 0;
    expect((await prepare().expect(409)).body.error.code).toBe('ORDER_NOT_APPROVED');
    state.decision = 1;
    expect((await prepare('manufacturer').expect(403)).body.error.code).toBe('SUPPLIER_REQUIRED');
    state.permitted = false;
    expect((await prepare().expect(403)).body.error.code).toBe(
      'INGREDIENT_CREDENTIAL_PERMISSION_REQUIRED',
    );
    state.permitted = true;
    state.usable = false;
    expect((await prepare().expect(409)).body.error.code).toBe('INGREDIENT_NOT_USABLE');
    await request(app)
      .post(`${url}/prepare`)
      .set('Cookie', 'session=supplier')
      .send({ quantity: '1' })
      .expect(400);
    expect(await records()).toHaveLength(0);
  });

  it('replaces a taken ID once and a revoked credential, unless the administrator revoked', async () => {
    state.takenIds = 0;
    const first = (await prepare().expect(200)).body;
    state.takenIds = 1;
    const second = (await prepare().expect(200)).body;
    expect(second.credentialId).not.toBe(first.credentialId);
    register(second.transaction);
    state.credentials.get(second.credentialId)!.status = 3;
    const third = (await prepare().expect(200)).body;
    expect(third.credentialId).not.toBe(second.credentialId);
    register(third.transaction);
    state.credentials.get(third.credentialId)!.status = 3;
    state.adminRevoked = true;
    expect((await prepare().expect(409)).body.error.code).toBe(
      'INGREDIENT_CREDENTIAL_REVOKED_BY_ADMINISTRATOR',
    );
  });

  it('offers revocation for a cancelled order only', async () => {
    const prepared = (await prepare().expect(200)).body;
    register(prepared.transaction);
    const revoke = () =>
      request(app).post(`${url}/revoke/prepare`).set('Cookie', 'session=supplier');
    expect((await revoke().expect(409)).body.error.code).toBe('ORDER_STILL_ACTIVE');
    state.order.status = '3';
    state.stage = 6;
    expect((await revoke().expect(200)).body.state).toBe('REVOCATION_REQUIRED');
    expect((await detail('manufacturer').expect(200)).body).toMatchObject({
      orderDead: true,
      revocationRequired: true,
      verification: { verified: false, checks: { orderActive: false } },
    });
  });

  it('loads the detail on an older deployment whose batch state cannot be read', async () => {
    state.policy = 'absent';
    state.usable = 'unreadable';
    expect((await detail('supplier').expect(200)).body).toMatchObject({ supported: false });
    state.policy = 1;
    await detail('supplier').expect(503);
  });

  it('does not gate an older deployment', async () => {
    state.policy = 'absent';
    await expect(gate()).resolves.toBe('ALLOWED');
    expect((await prepare().expect(409)).body.error.code).toBe(
      'INGREDIENT_CREDENTIAL_UPGRADE_REQUIRED',
    );
  });
});

describe('Dead ingredient orders', () => {
  const past = { status: '1', dispatched: '0', expiresAt: '1' };
  it.each([
    ['delivered from a warehouse', 5, '20', '20', '3', false],
    ['partly dispatched from a warehouse', 4, '5', '0', '1', false],
    ['received without delivery', 0, '0', '5', '1', false],
    ['fully received without delivery', 0, '0', '20', '3', false],
    ['cancelled', 6, '0', '0', '3', true],
    ['closed before anything moved', 0, '0', '0', '3', true],
    ['expired before anything moved', 0, '0', '0', '1', true],
  ])('past expiry: %s', async (_name, stage, custodyDispatched, received, status, dead) => {
    Object.assign(state, { stage, custodyDispatched, received });
    const value = await new IngredientCredentialGateway(chainGateway).ingredientOrder(orderId, {
      ...past,
      status,
      itemId: id('item'),
    });
    expect(isDeadIngredientOrder(value!, Math.floor(Date.now() / 1000))).toBe(dead);
  });
  it('treats a rejected request as dead before expiry', async () => {
    state.decision = 2;
    const value = await new IngredientCredentialGateway(chainGateway).ingredientOrder(orderId, {
      ...past,
      expiresAt: String(later),
      itemId: id('item'),
    });
    expect(isDeadIngredientOrder(value!, 1)).toBe(true);
  });
});
