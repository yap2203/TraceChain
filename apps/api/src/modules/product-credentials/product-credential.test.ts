import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CompanyRole } from '@tracechain/shared';
import {
  createTraceChainAgent,
  PRODUCT_SELECTIVE_CLAIMS,
  productQualitySchema,
  type TraceChainAgent,
} from '@tracechain/ssi';
import { SDJwtInstance } from '@sd-jwt/core';
import { WALLET_VP_FORMAT, walletProofData } from '@tracechain/shared';
import cookieParser from 'cookie-parser';
import { encodeBytes32String, id, Wallet, ZeroHash } from 'ethers';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  CompanyProofReference,
  CompanyProofReferences,
} from '../production-flow/company-proof.gateway.js';
import { productRequestSchema } from '../production-flow/production-flow.schema.js';
import { JsonProductAccessRepository } from './product-access.repository.js';
import { ProductPresentationService } from './product-presentation.service.js';
import type { OrdersGateway } from '../orders/orders.gateway.js';
import { isDeadProductOrder, ProductCredentialGateway } from './product-credential.gateway.js';
import { JsonProductCredentialRepository } from './product-credential.repository.js';
import { createProductCredentialRouter } from './product-credential.routes.js';
import { ProductCredentialService } from './product-credential.service.js';

// Only the wallet transport is replaced; the web signing helper itself is the real one.
const webWallet = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../../web/src/features/auth/metamask-connection.js', () => ({
  getConnectedWalletProvider: () => webWallet.provider,
}));
const buyerWallet = Wallet.createRandom();
const seller = Wallet.createRandom().address,
  buyer = buyerWallet.address,
  outsider = Wallet.createRandom().address,
  carrier = Wallet.createRandom().address,
  otherCarrier = Wallet.createRandom().address;
const orderId = id('order'),
  batchId = id('BAR-1');
let metadata: string;
const namedProduct = JSON.stringify({
  batchReference: 'BAR-1',
  productName: 'Chocolate bar',
  category: 'Food',
  productionLocationName: 'Factory 1',
});
const sha256 = (value: string) => `0x${createHash('sha256').update(value).digest('hex')}`;
const later = Math.floor(Date.now() / 1000) + 3600;

let directory: string,
  agent: TraceChainAgent,
  run = 0;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tc-product-credentials-'));
  agent = await createTraceChainAgent({
    chainId: 11155111,
    networkName: 'sepolia',
    rpcUrl: 'https://example.invalid',
    kmsSecretKey: '5'.repeat(64),
    publicStorePath: join(directory, 'metadata.json'),
    privateKeyStorePath: join(directory, 'keys.json'),
  });
});
afterAll(() => rm(directory, { recursive: true, force: true }));

let chain: ReturnType<typeof fakeChain>;
let contents: string[];
let shared: ReturnType<typeof fakeRegistry>;
let agentDown: boolean;

/** The CompanyProofRegistry rules the product flow relies on, applied as the wallet would. */
function fakeRegistry() {
  const references = new Map<string, CompanyProofReference>();
  const sent: Array<[string, unknown[]]> = [];
  const refs: CompanyProofReferences = {
    domain: { chainId: 31337, verifyingContract: seller },
    get: async (key) => references.get(key),
    list: async () => [...references.keys()],
    binding: async () => ({ cid: '', sourceHash: '', contentHash: '' }),
    prepare: (method, args) => {
      sent.push([method, args]);
      return { chainId: 31337, to: seller, data: String(sent.length - 1), value: '0x0' };
    },
  };
  const apply = (transaction: { data: string }, actor: string) => {
    const [method, args] = sent[Number(transaction.data)] as [string, any[]];
    if (method === 'request')
      references.set(args[0], {
        verifier: actor,
        presenter: args[1],
        challengeHash: args[2],
        expiresAt: args[3],
        requestHash: args[4],
        requestCid: args[5],
        responseHash: '',
        responseCid: '',
        status: 1,
      });
    const current = references.get(args[0])!;
    if (method === 'respond')
      Object.assign(current, { responseHash: args[2], responseCid: args[3], status: 2 });
    if (method === 'review') current.status = args[1] ? 4 : 3;
    if (method === 'reject') current.status = 5;
  };
  return { refs, references, apply };
}
let app: express.Express;
let service: ProductCredentialService;
let repository: JsonProductCredentialRepository;
let encryptAndStore: ReturnType<typeof vi.fn>;
let ecosystem: () => string;

function fakeChain() {
  const state = {
    policy: 1 as number | 'absent' | 'down',
    kind: 2,
    decision: 1,
    stage: 0,
    distributor: carrier,
    deliveredAt: 0,
    suspended: [] as string[],
    events: [] as Array<Record<string, unknown>> | 'down',
    permitted: true,
    orderStatus: 1,
    credentials: new Map<string, Record<string, any>>(),
    takenIds: 0,
    hashTaken: false,
    hashHolder: undefined as undefined | (() => string),
    linked: true,
    transferable: true,
    adminRevoked: false as boolean | 'down',
    adminSuspended: false,
    productStatus: 1,
  };
  const read = async (_contract: string, method: string, args: any[] = []) => {
    if (method === 'productCredentialPolicy') {
      if (state.policy === 'down') throw Object.assign(new Error('rpc'), { code: 'NETWORK_ERROR' });
      if (state.policy === 'absent')
        throw Object.assign(new Error('revert'), { code: 'CALL_EXCEPTION', data: '0x' });
      return state.policy;
    }
    if (method === 'getOrder')
      return {
        seller,
        buyer,
        itemId: id('item'),
        requested: '20',
        dispatched: '0',
        status: state.orderStatus,
        proposedBatch: ZeroHash,
        expiresAt: String(later),
      };
    if (method === 'getItem') return { kind: state.kind };
    if (method === 'requestDecision') return { status: state.decision };
    if (method === 'requestedBatch') return batchId;
    if (method === 'productDeliveryPolicy') return 1;
    if (method === 'get')
      return { stage: state.stage, distributor: state.distributor, deliveredAt: state.deliveredAt };
    if (method === 'isTransferable') return state.transferable;
    if (method === 'administratorSuspension') return state.adminSuspended;
    if (method === 'administratorRevoked') {
      if (state.adminRevoked === 'down')
        throw Object.assign(new Error('rpc'), { code: 'NETWORK_ERROR' });
      return state.adminRevoked;
    }
    if (method === 'getProduct')
      return {
        status: state.productStatus,
        manufacturer: seller,
        metadataHash: sha256(metadata),
        publicCid: 'product-cid',
        unit: encodeBytes32String('each'),
        producedAt: String(later - 7200),
        expiresAt: String(later + 3600),
      };
    if (method === 'getIngredientLinks') return [{ batchId: id('cocoa'), quantity: '5' }];
    if (method === 'isAuthorized') return !state.suspended.includes(args[0]);
    if (method === 'hasPermission') return state.permitted;
    if (method === 'credentialTypeOf') {
      if (state.takenIds > 0) {
        state.takenIds -= 1;
        state.credentials.set(args[0], { issuer: outsider, credentialType: 4, status: 1 });
      }
      return state.credentials.get(args[0])?.credentialType ?? 0;
    }
    if (method === 'getCredential')
      return {
        credentialHash: ZeroHash,
        subject: outsider,
        ...state.credentials.get(args[0]),
      };
    if (method === 'isCredentialValid') return state.credentials.get(args[0])?.status === 1;
    if (method === 'credentialIdByHash')
      return state.hashHolder?.() ?? (state.hashTaken ? id('other') : ZeroHash);
    throw new Error(`Unexpected ${method}`);
  };
  const gateway = {
    chainId: 31337,
    address: seller,
    read,
    events: async (_contract: string, event: string, indexed: unknown[] = []) => {
      if (state.events === 'down') throw new Error('logs');
      const same = (a: unknown, b: unknown) =>
        typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
      return state.events.filter((entry) => {
        if (event === 'OrderRequested') {
          return (
            (!indexed[0] || same(entry.orderId, indexed[0])) &&
            (!indexed[1] || same(entry.buyer, indexed[1])) &&
            (!indexed[2] || same(entry.seller, indexed[2]))
          );
        }
        if (event === 'ProductDeliveryChanged') {
          return (
            (!indexed[0] || same(entry.orderId, indexed[0])) &&
            (!indexed[1] || same(entry.distributor, indexed[1]))
          );
        }
        return true;
      });
    },
    credentialRegistryLinked: async () => state.linked,
    prepare: async (_actor: string, _contract: string, method: string, args: unknown[]) => ({
      chainId: 31337,
      to: seller,
      data: JSON.stringify([method, ...args]),
      value: '0x0',
    }),
  } as unknown as OrdersGateway;
  /** Applies a prepared registration, as the Manufacturer's wallet would. */
  const register = (transaction: { data: string }) => {
    const [, credentialId, credentialHash, , subject, credentialType] = JSON.parse(
      transaction.data,
    );
    state.credentials.set(credentialId, {
      credentialHash,
      issuer: seller,
      subject,
      credentialType,
      status: 1,
    });
  };
  return { state, gateway, register };
}

beforeEach(() => {
  chain = fakeChain();
  contents = [];
  shared = fakeRegistry();
  agentDown = false;
  metadata = namedProduct;
  ecosystem = () => 'acme-food';
  encryptAndStore = vi.fn(async (serialized: string) => ({
    cid: `cid-${contents.push(serialized) - 1}`,
    payload: serialized,
  }));
  repository = new JsonProductCredentialRepository(join(directory, `records-${run++}.json`));
  const sessions: Record<string, [string, CompanyRole]> = {
    seller: [seller, CompanyRole.MANUFACTURER],
    buyer: [buyer, CompanyRole.RETAILER],
    outsider: [outsider, CompanyRole.MANUFACTURER],
    carrier: [carrier, CompanyRole.DISTRIBUTOR],
    otherCarrier: [otherCarrier, CompanyRole.DISTRIBUTOR],
  };
  const authService = {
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
  };
  const gateway = new ProductCredentialGateway(chain.gateway);
  service = new ProductCredentialService({
    agentProvider: async () => agent,
    authService: authService as any,
    contentStore: { encryptAndStore, decrypt: async (payload: any) => payload } as any,
    ecosystemId: () => ecosystem(),
    gateway: () => gateway,
    products: {
      findPrivate: async () => ({ contentHash: sha256(metadata), payload: metadata }),
    } as any,
    repository,
    grants: new JsonProductAccessRepository(join(directory, `grants-${run}.json`)),
  });
  const presentations = new ProductPresentationService({
    agentProvider: async () => {
      if (agentDown) throw new Error('agent');
      return agent;
    },
    authService: authService as any,
    contentStore: {
      encryptAndStore: async (value: string) => ({
        cid: `cid-${contents.push(value) - 1}`,
        payload: value,
      }),
      retrieveAndDecrypt: async (cid: string) => contents[Number(cid.slice(4))],
      decrypt: async (payload: any) => payload,
    } as any,
    ecosystemId: () => ecosystem(),
    gateway: () => gateway,
    references: () => shared.refs,
    repository,
  });
  app = express();
  app.use(cookieParser(), express.json());
  app.use(
    '/api/product-credentials',
    createProductCredentialRouter(
      () => service,
      'session',
      () => presentations,
    ),
  );
});

const url = `/api/product-credentials/${orderId}`;
const prepare = (who = 'seller') =>
  request(app).post(`${url}/prepare`).set('Cookie', `session=${who}`);
const detail = (who: string) => request(app).get(url).set('Cookie', `session=${who}`);
const records = async () => Object.values(await repository.list());

describe('Product Credential workflow', () => {
  it('saves before the transaction and reuses the same credential on retry', async () => {
    const first = (await prepare().expect(200)).body;
    expect(first.state).toBe('REGISTRATION_REQUIRED');
    expect(await records()).toMatchObject([
      { credentialId: first.credentialId, status: 'PENDING' },
    ]);
    const retry = (await prepare().expect(200)).body;
    expect(retry).toEqual(first);
    expect(encryptAndStore).toHaveBeenCalledTimes(1);
  });

  it('creates one record under concurrent preparation', async () => {
    const [first, second] = await Promise.all([prepare().expect(200), prepare().expect(200)]);
    expect(second.body.credentialId).toBe(first.body.credentialId);
    expect(await records()).toHaveLength(1);
    expect(encryptAndStore).toHaveBeenCalledTimes(1);
  });
  it('resumes preparation with the same credential and original expiry rather than issuing again', async () => {
    const initial = (await prepare().expect(200)).body;
    const original = (await records())[0];
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 60_000);
    try {
      const resumed = (await prepare().expect(200)).body;
      expect(resumed.credentialId).toBe(initial.credentialId);
      expect((await records())[0].expiresAt).toBe(original.expiresAt);
      expect(encryptAndStore).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('confirms from the chain and separates what each participant reads', async () => {
    const prepared = (await prepare().expect(200)).body;
    expect((await detail('buyer').expect(200)).body).toMatchObject({
      status: 'PENDING',
      verification: null,
    });
    await expect(service.dispatchState(orderId, { seller, buyer })).resolves.toBe('REQUIRED');
    chain.register(prepared.transaction);
    await expect(service.dispatchState(orderId, { seller, buyer })).resolves.toBe('ALLOWED');

    const holder = (await detail('buyer').expect(200)).body;
    expect(holder.verification).toEqual({
      verified: true,
      checks: {
        hashMatches: true,
        credentialValid: true,
        signedClaimsValid: true,
        orderActive: true,
      },
    });
    expect(holder.credential.claims).toMatchObject({
      productName: 'Chocolate bar',
      quantity: '20',
      unit: 'each',
      ecosystemId: 'acme-food',
      ingredientBatchIds: [id('cocoa')],
    });
    const issuer = (await detail('seller').expect(200)).body;
    expect(issuer).toMatchObject({ status: 'REGISTERED', verification: { verified: true } });
    expect(issuer.credential.claims.productName).toBe('Chocolate bar');
    expect(issuer.credential).not.toHaveProperty('sdJwt');
    expect(holder.credential).not.toHaveProperty('sdJwt');
    await detail('outsider').expect(404);
    expect((await prepare().expect(200)).body.state).toBe('REGISTERED');
    expect(await service.statuses([orderId])).toEqual(new Map([[orderId, 'REGISTERED']]));
  });

  it('fails verification under another ecosystem', async () => {
    chain.register((await prepare().expect(200)).body.transaction);
    ecosystem = () => 'another';
    const result = (await detail('buyer').expect(200)).body;
    expect(result.verification.checks.signedClaimsValid).toBe(false);
    expect(result.credential).toBeUndefined();
    await expect(service.dispatchState(orderId, { seller, buyer })).resolves.toBe('REQUIRED');
  });

  it.each([
    'missing',
    'suspended',
    'revoked',
    'bad-signature',
    'wrong-holder',
    'expired',
    'recalled',
    'product-suspended',
  ])('blocks dispatch for %s evidence without another issuance or transaction', async (reason) => {
    if (reason !== 'missing') chain.register((await prepare().expect(200)).body.transaction);
    const [record] = await records();
    if (reason === 'suspended') chain.state.credentials.get(record.credentialId)!.status = 2;
    if (reason === 'revoked') chain.state.credentials.get(record.credentialId)!.status = 3;
    if (reason === 'wrong-holder')
      chain.state.credentials.get(record.credentialId)!.subject = outsider;
    if (reason === 'recalled' || reason === 'product-suspended')
      Object.assign(chain.state, {
        productStatus: reason === 'recalled' ? 3 : 2,
        transferable: false,
      });
    if (reason === 'bad-signature') {
      const [key] = Object.keys(await repository.list());
      const { sdJwt } = JSON.parse(record.encryptedPayload as never);
      const parts = sdJwt.split('.');
      parts[2] = `${parts[2][0] === 'A' ? 'B' : 'A'}${parts[2].slice(1)}`;
      await repository.update(key, record.credentialId, {
        ...record,
        encryptedPayload: JSON.stringify({ sdJwt: parts.join('.') }) as never,
      });
    }
    if (reason === 'expired') {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime((later + 7200) * 1000);
    }
    try {
      await expect(service.dispatchState(orderId, { seller, buyer })).resolves.toBe(
        reason === 'suspended' ? 'SUSPENDED' : 'REQUIRED',
      );
      expect(encryptAndStore).toHaveBeenCalledTimes(reason === 'missing' ? 0 : 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('issues one fresh credential for a taken ID and then fails loudly', async () => {
    const first = (await prepare().expect(200)).body;
    chain.state.takenIds = 1;
    const second = (await prepare().expect(200)).body;
    expect(second.credentialId).not.toBe(first.credentialId);
    expect(await records()).toMatchObject([{ replacedCredentialId: first.credentialId }]);
    chain.state.takenIds = 1;
    expect((await prepare().expect(409)).body.error.code).toBe('CREDENTIAL_ID_CONFLICT');
    expect(encryptAndStore).toHaveBeenCalledTimes(2);
  });

  it('treats a taken hash like a taken ID', async () => {
    const first = (await prepare().expect(200)).body;
    chain.state.hashTaken = true;
    const second = (await prepare().expect(200)).body;
    expect(second.credentialId).not.toBe(first.credentialId);
    expect(await records()).toMatchObject([{ replacedCredentialId: first.credentialId }]);
    expect((await prepare().expect(409)).body.error.code).toBe('CREDENTIAL_ID_CONFLICT');
  });

  it('never signs a product without a recorded name', async () => {
    metadata = JSON.stringify({ batchReference: 'BAR-1' });
    expect((await prepare().expect(409)).body.error.code).toBe('PRODUCT_METADATA_INCOMPLETE');
    expect(await records()).toHaveLength(0);
  });

  it('refuses callers who may not issue', async () => {
    expect((await prepare('nobody').expect(403)).body.error.code).toBe('AUTHORIZATION_REQUIRED');
    expect((await prepare('buyer').expect(403)).body.error.code).toBe('MANUFACTURER_REQUIRED');
    await prepare('outsider').expect(404);
    chain.state.permitted = false;
    expect((await prepare().expect(403)).body.error.code).toBe(
      'PRODUCT_CREDENTIAL_PERMISSION_REQUIRED',
    );
    expect(await records()).toHaveLength(0);
  });

  it('rejects ingredient orders, unapproved orders and submitted values', async () => {
    await prepare()
      .send({ credentialId: id('chosen') })
      .expect(400);
    chain.state.decision = 0;
    expect((await prepare().expect(409)).body.error.code).toBe('ORDER_NOT_APPROVED');
    chain.state.kind = 1;
    await prepare().expect(404);
  });

  it('stores nothing without an ecosystem or encrypted storage', async () => {
    ecosystem = () => {
      throw new Error('unset');
    };
    expect((await prepare().expect(503)).body.error.code).toBe('ECOSYSTEM_NOT_CONFIGURED');
    ecosystem = () => 'acme-food';
    encryptAndStore.mockRejectedValueOnce(new Error('offline'));
    expect((await prepare().expect(503)).body.error.code).toBe('ENCRYPTED_STORAGE_UNAVAILABLE');
    expect(await records()).toHaveLength(0);
  });

  it('keeps old deployments ungated but never skips gating on an RPC failure', async () => {
    chain.state.policy = 'absent';
    expect((await prepare().expect(409)).body.error.code).toBe(
      'PRODUCT_CREDENTIAL_UPGRADE_REQUIRED',
    );
    await expect(service.dispatchState(orderId, { seller, buyer })).resolves.toBe('ALLOWED');
    chain.state.policy = 'down';
    await expect(service.dispatchState(orderId, { seller, buyer })).rejects.toThrow('rpc');
    expect((await prepare().expect(503)).body.error.code).toBe('PRODUCT_CREDENTIAL_UNAVAILABLE');
  });

  it('offers revocation only for a dead order and stops verifying it', async () => {
    chain.register((await prepare().expect(200)).body.transaction);
    const revoke = () => request(app).post(`${url}/revoke/prepare`).set('Cookie', 'session=seller');
    expect((await revoke().expect(409)).body.error.code).toBe('ORDER_STILL_ACTIVE');
    chain.state.orderStatus = 3;
    expect((await detail('buyer').expect(200)).body).toMatchObject({
      orderDead: true,
      revocationRequired: true,
      verification: { verified: false, checks: { orderActive: false } },
    });
    expect((await revoke().expect(200)).body).toMatchObject({ state: 'REVOCATION_REQUIRED' });
  });

  it('recognises its own registration mined between the two reads', async () => {
    const first = (await prepare().expect(200)).body;
    const before = await records();
    chain.state.hashHolder = () => {
      chain.register(first.transaction);
      return first.credentialId;
    };
    expect((await prepare().expect(200)).body).toEqual({
      state: 'REGISTERED',
      credentialId: first.credentialId,
    });
    expect(await records()).toEqual([{ ...before[0], status: 'REGISTERED' }]);
    expect(encryptAndStore).toHaveBeenCalledTimes(1);
  });

  it('loads the detail on an older deployment whose batch state cannot be read', async () => {
    chain.state.policy = 'absent';
    const read = chain.gateway.read.bind(chain.gateway);
    chain.gateway.read = (async (contract: string, method: string, args?: unknown[]) => {
      if (method === 'getProduct' || method === 'isTransferable') throw new Error('unreadable');
      return read(contract, method, args ?? []);
    }) as typeof chain.gateway.read;
    expect((await detail('seller').expect(200)).body).toMatchObject({ supported: false });
    chain.state.policy = 1;
    await detail('seller').expect(503);
  });
  it('never treats an unconfirmed empty policy response as an older deployment', async () => {
    chain.state.policy = 'absent';
    chain.state.linked = false;
    await expect(service.dispatchState(orderId, { seller, buyer })).rejects.toThrow('registry');
    await expect(service.supported()).rejects.toThrow('registry');
  });

  it('reports suspension, blocks dispatch and never reissues a revoked credential', async () => {
    const prepared = (await prepare().expect(200)).body;
    chain.register(prepared.transaction);
    const stored = chain.state.credentials.get(prepared.credentialId)!;
    stored.status = 2;
    await expect(service.dispatchState(orderId, { seller, buyer })).resolves.toBe('SUSPENDED');
    expect((await detail('buyer').expect(200)).body).toMatchObject({
      status: 'SUSPENDED',
      verification: { verified: false, checks: { credentialValid: false } },
    });
    expect((await prepare().expect(200)).body.state).toBe('SUSPENDED');
    expect(encryptAndStore).toHaveBeenCalledTimes(1);
  });

  const registerThenRevoke = async () => {
    const first = (await prepare().expect(200)).body;
    chain.register(first.transaction);
    chain.state.credentials.get(first.credentialId)!.status = 3;
    return first.credentialId as string;
  };

  it('replaces a revoked credential on a live order and gates until it registers', async () => {
    const revoked = await registerThenRevoke();
    expect((await detail('seller').expect(200)).body).toMatchObject({
      status: 'REVOKED',
      orderDead: false,
      revocationRequired: false,
      replacementAvailable: true,
      verification: { verified: false },
    });
    const next = (await prepare().expect(200)).body;
    expect(next.state).toBe('REGISTRATION_REQUIRED');
    expect(next.credentialId).not.toBe(revoked);
    expect((await prepare().expect(200)).body).toEqual(next);
    expect(await records()).toMatchObject([
      { credentialId: next.credentialId, status: 'PENDING', revokedCredentialIds: [revoked] },
    ]);
    expect(encryptAndStore).toHaveBeenCalledTimes(2);
    await expect(service.dispatchState(orderId, { seller, buyer })).resolves.toBe('REQUIRED');
    chain.register(next.transaction);
    await expect(service.dispatchState(orderId, { seller, buyer })).resolves.toBe('ALLOWED');
  });

  it('issues one replacement under concurrent preparation', async () => {
    const revoked = await registerThenRevoke();
    const [first, second] = await Promise.all([prepare().expect(200), prepare().expect(200)]);
    expect(second.body.credentialId).toBe(first.body.credentialId);
    expect(first.body.credentialId).not.toBe(revoked);
    expect((await records())[0]).toMatchObject({ revokedCredentialIds: [revoked] });
    expect(encryptAndStore).toHaveBeenCalledTimes(2);
  });

  it('keeps the revoked record when a replacement precondition fails', async () => {
    await registerThenRevoke();
    const before = await records();
    chain.state.transferable = false;
    expect((await prepare().expect(409)).body.error.code).toBe('PRODUCT_NOT_TRANSFERABLE');
    expect(await records()).toEqual([{ ...before[0], status: 'REVOKED' }]);
    expect(encryptAndStore).toHaveBeenCalledTimes(1);
  });

  it('never replaces a credential the administrator revoked, however often retried', async () => {
    await registerThenRevoke();
    chain.state.adminRevoked = true;
    for (let attempt = 0; attempt < 2; attempt += 1)
      expect((await prepare().expect(409)).body.error.code).toBe(
        'PRODUCT_CREDENTIAL_REVOKED_BY_ADMINISTRATOR',
      );
    expect(await records()).toHaveLength(1);
    expect((await records())[0].revokedCredentialIds).toBeUndefined();
    expect((await detail('seller').expect(200)).body.replacementAvailable).toBe(false);
    expect(encryptAndStore).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the administrator revocation cannot be read', async () => {
    await registerThenRevoke();
    chain.state.adminRevoked = 'down';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await prepare().expect(503);
    expect((await detail('seller').expect(200)).body.replacementAvailable).toBe(false);
    expect(encryptAndStore).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('offers no revocation of an administrator-suspended credential', async () => {
    const prepared = (await prepare().expect(200)).body;
    chain.register(prepared.transaction);
    chain.state.credentials.get(prepared.credentialId)!.status = 2;
    chain.state.adminSuspended = true;
    chain.state.decision = 2;
    expect((await detail('seller').expect(200)).body.revocationRequired).toBe(false);
    const refused = await request(app)
      .post(`${url}/revoke/prepare`)
      .set('Cookie', 'session=seller')
      .expect(409);
    expect(refused.body.error.code).toBe('PRODUCT_CREDENTIAL_ADMINISTRATOR_SUSPENDED');
  });

  it('allows one collision replacement per order, even across a revocation', async () => {
    const first = (await prepare().expect(200)).body;
    chain.state.takenIds = 1;
    const second = (await prepare().expect(200)).body;
    chain.register(second.transaction);
    chain.state.credentials.get(second.credentialId)!.status = 3;
    const third = (await prepare().expect(200)).body;
    expect((await records())[0]).toMatchObject({
      credentialId: third.credentialId,
      replacedCredentialId: first.credentialId,
      revokedCredentialIds: [second.credentialId],
    });
    chain.state.takenIds = 1;
    expect((await prepare().expect(409)).body.error.code).toBe('CREDENTIAL_ID_CONFLICT');
  });

  it('never replaces the revoked credential of a dead order', async () => {
    const revoked = await registerThenRevoke();
    chain.state.decision = 2;
    expect((await prepare().expect(200)).body).toEqual({ state: 'REVOKED', credentialId: revoked });
    expect((await detail('seller').expect(200)).body.replacementAvailable).toBe(false);
    expect(encryptAndStore).toHaveBeenCalledTimes(1);
  });

  it('refuses a non-transferable product and reports its state apart from verification', async () => {
    chain.state.transferable = false;
    expect((await prepare().expect(409)).body.error.code).toBe('PRODUCT_NOT_TRANSFERABLE');
    expect(await records()).toHaveLength(0);
    chain.state.transferable = true;
    chain.register((await prepare().expect(200)).body.transaction);
    chain.state.transferable = false;
    chain.state.productStatus = 3;
    expect((await detail('buyer').expect(200)).body).toMatchObject({
      productStatus: 'RECALLED',
      productTransferable: false,
      verification: { verified: true },
    });
  });

  it('degrades only the display when status cannot be saved or read', async () => {
    chain.register((await prepare().expect(200)).body.transaction);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(repository, 'update').mockRejectedValue(new Error('disk full'));
    await expect(service.dispatchState(orderId, { seller, buyer })).resolves.toBe('ALLOWED');
    expect((await detail('buyer').expect(200)).body.status).toBe('REGISTERED');
    vi.spyOn(repository, 'list').mockRejectedValue(new Error('unreadable'));
    await expect(service.statuses([orderId])).resolves.toEqual(new Map());
    await expect(service.dispatchState(orderId, { seller, buyer })).rejects.toThrow('unreadable');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('is behind the same origin check as the order routes', async () => {
    const { createApp } = await import('../../app.js');
    const server = createApp();
    for (const path of [`${url}/prepare`, `${url}/revoke/prepare`, '/api/orders/prepare']) {
      const response = await request(server).post(path).set('Origin', 'https://evil.example');
      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('UNTRUSTED_ORIGIN');
    }
    // Positive control: a trusted origin reaches the mounted router's own refusal.
    const { env } = await import('../../config/env.js');
    const trusted = await request(server).post(`${url}/prepare`).set('Origin', env.FRONTEND_URL);
    expect(trusted.body.error.code).toBe('AUTHORIZATION_REQUIRED');
  });

  it.each([
    ['rejected', { decision: 2 }, true],
    ['cancelled delivery', { deliveryStage: 6 }, true],
    ['closed before dispatch', { order: { status: 3 } }, true],
    ['expired before dispatch', { order: { expiresAt: 1 } }, true],
    ['in transit after expiry', { deliveryStage: 4, order: { expiresAt: 1 } }, false],
    ['delivered then closed', { deliveryStage: 5, order: { status: 3 } }, false],
    ['open', {}, false],
  ])('treats a %s order correctly', (_name, change: any, dead) => {
    const order = { status: 1, dispatched: '0', expiresAt: later, ...change.order };
    expect(
      isDeadProductOrder(
        { decision: 1, deliveryStage: 0, batchId, ...change, order },
        Math.floor(Date.now() / 1000),
      ),
    ).toBe(dead);
  });
});

describe('Delivered product orders past expiry', () => {
  // ProductDelivery never changes order.dispatched or order.status; only its stage moves.
  it.each([
    ['direct carrier, in transit', 4, 1],
    ['direct carrier, delivered', 5, 1],
    ['Manufacturer custody, in transit', 4, 2],
    ['Manufacturer custody, delivered', 5, 2],
    ['pre-ProductDelivery shipment', 0, 0],
  ])('keeps a %s order alive', async (_name, stage, mode) => {
    const read = chain.gateway.read.bind(chain.gateway);
    const gateway = new ProductCredentialGateway({
      ...chain.gateway,
      read: async (contract: string, method: string, args?: unknown[]) => {
        if (method === 'getItem') return { kind: '2' };
        if (method === 'productDeliveryPolicy') return 1;
        if (contract === 'productDelivery') return { stage, mode };
        return read(contract, method, args ?? []);
      },
    } as unknown as OrdersGateway);
    const value = await gateway.productOrder(orderId, {
      itemId: id('item'),
      status: '1',
      dispatched: stage ? '0' : '5',
      expiresAt: 1,
      proposedBatch: batchId,
    });
    expect(isDeadProductOrder(value!, Math.floor(Date.now() / 1000))).toBe(false);
  });
  it('treats a reconciled cancellation as dead', () => {
    const order = { status: 1, dispatched: '0', expiresAt: 4_000_000_000 };
    expect(isDeadProductOrder({ order, batchId, decision: 1, deliveryStage: 6 }, 1)).toBe(true);
  });
});

describe('Product Credential presentation', () => {
  const base = '/api/product-credentials/presentation-requests';
  const call = (who: string, path: string, body?: object) =>
    request(app).post(`${base}${path}`).set('Cookie', `session=${who}`).send(body);
  const read = (who: string, path: string) =>
    request(app).get(`${base}${path}`).set('Cookie', `session=${who}`);

  async function registered() {
    const prepared = (await prepare().expect(200)).body;
    chain.register(prepared.transaction);
    return prepared.credentialId as string;
  }
  async function requested(extra: object = {}) {
    const created = (
      await call('seller', '', {
        retailerWallet: buyer,
        productBatchId: batchId,
        requiredClaims: ['productName'],
        optionalClaims: ['quantity'],
        ...extra,
      }).expect(200)
    ).body;
    shared.apply(created.transaction, seller);
    return created.requestId as string;
  }
  async function candidate(key: string) {
    return (await read('buyer', `/${key}/material`).expect(200)).body.credentials[0];
  }
  it('rejects product evidence requests from an unrelated organisation', async () => {
    await registered();
    const res = await call('outsider', '', {
      retailerWallet: buyer,
      productBatchId: batchId,
      requiredClaims: ['productName'],
      optionalClaims: [],
    }).expect(403);
    expect(res.body.error.code).toBe('REQUESTER_NOT_PARTICIPANT');
  });
  it('sends only requested signing disclosures to the holder and no full credential in display responses', async () => {
    await registered();
    const key = await requested({ optionalClaims: [] });
    const held = await candidate(key);
    const full = JSON.parse((await records())[0].encryptedPayload as never).sdJwt;
    expect(held.sdJwt).not.toBe(full);
    expect(held.claims.productName).toBe('Chocolate bar');
    for (const hidden of ['quantity', 'quality', 'batchReference', 'ingredientBatchIds'])
      expect(held.claims).not.toHaveProperty(hidden);
    await read('outsider', `/${key}/material`).expect(404);
    expect((await detail('buyer').expect(200)).body.credential).not.toHaveProperty('sdJwt');
  });
  async function sign(held: any, disclosed: string[], signer = buyerWallet) {
    const instance = new SDJwtInstance<Record<string, unknown>>({
      hashAlg: 'sha-256',
      hasher: async (value) =>
        Uint8Array.from(
          createHash('sha256')
            .update(typeof value === 'string' ? value : Buffer.from(value))
            .digest(),
        ),
    });
    const presentation = await instance.present(
      held.sdJwt,
      Object.fromEntries(disclosed.map((claim) => [claim, true])) as never,
    );
    const data = walletProofData(presentation, held.walletContext);
    return JSON.stringify({
      format: WALLET_VP_FORMAT,
      presentation,
      proof: {
        context: held.walletContext,
        signature: await signer.signTypedData(data.domain, data.types, data.value),
      },
    });
  }
  const present = (key: string, presentation: string) =>
    call('buyer', `/${key}/present`, { presentation });

  it('presents selected fields once, verifies them and accepts separately', async () => {
    await registered();
    const key = await requested();
    await read('outsider', `/${key}`).expect(404);
    await read('outsider', `/${key}/material`).expect(404);
    const presentation = await sign(await candidate(key), ['productName']);
    const sent = (await present(key, presentation).expect(200)).body;
    shared.apply(sent.transaction, buyer);
    expect((await present(key, presentation).expect(200)).body).toEqual({ state: 'COMPLETE' });
    expect((await present(key, `${presentation} `).expect(409)).body.error.code).toBe(
      'PRESENTATION_REQUEST_ANSWERED',
    );
    await call('buyer', `/${key}/verify`).expect(404);
    const checked = (await call('seller', `/${key}/verify`).expect(200)).body;
    expect(checked).toMatchObject({
      status: 'PRESENTED',
      verified: true,
      productStatus: 'ACTIVE',
      claims: { productName: 'Chocolate bar' },
    });
    expect(checked.claims).not.toHaveProperty('quantity');
    shared.apply(checked.transaction, seller);
    expect((await read('buyer', `/${key}`).expect(200)).body.status).toBe('VERIFIED');
  });

  it('accepts what the web signing helper builds, and returns only the chosen fields', async () => {
    const { createWalletPresentation } = await import(
      new URL(
        '../../../../web/src/features/production-flow/wallet-presentation.ts',
        import.meta.url,
      ).href
    );
    webWallet.provider = {
      request: async ({ method, params }: { method: string; params?: string[] }) => {
        if (method === 'eth_chainId') return '0x7a69';
        if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [buyer];
        if (method === 'eth_signTypedData_v4') {
          const { domain, types, message } = JSON.parse(params![1]!);
          delete types.EIP712Domain;
          return buyerWallet.signTypedData(domain, types, message);
        }
        throw new Error(`Unexpected ${method}`);
      },
    };
    await registered();
    const key = await requested({ optionalClaims: ['quantity', 'unit', 'category'] });
    const held = await candidate(key);
    expect(held.claims).toHaveProperty('quantity', '20');
    // The selection ProductPresentation makes: every required field, then the ticked optional ones.
    const selected = [
      'productName',
      ...['quantity', 'unit', 'category'].filter(
        (claim) => ['quantity'].includes(claim) && held.claims[claim] !== undefined,
      ),
    ];
    const build = (claims: string[]) =>
      createWalletPresentation(held.sdJwt, claims, held.walletContext) as Promise<string>;

    const full = JSON.parse((await records())[0].encryptedPayload as never).sdJwt;
    const unrequested = await present(
      key,
      await createWalletPresentation(full, [...selected, 'batchReference'], held.walletContext),
    );
    expect(unrequested.body.error.code).toBe('UNREQUESTED_CLAIM_DISCLOSED');

    const signed = await build(selected);
    const { presentation, proof } = JSON.parse(signed);
    const [jwt, ...disclosures] = presentation.split('~');
    const altered = await Promise.all(
      ['productName', 'quantity'].map(async (target) => {
        const changed = disclosures.map((part: string) => {
          if (!part) return part;
          const [salt, name, value] = JSON.parse(Buffer.from(part, 'base64url').toString());
          return name === target
            ? Buffer.from(JSON.stringify([salt, name, `${value}9`])).toString('base64url')
            : part;
        });
        // Re-signed by the holder, so only the issuer's disclosure digest can catch the change.
        const content = [jwt, ...changed].join('~');
        const data = walletProofData(content, proof.context);
        return JSON.stringify({
          format: WALLET_VP_FORMAT,
          presentation: content,
          proof: {
            context: proof.context,
            signature: await buyerWallet.signTypedData(data.domain, data.types, data.value),
          },
        });
      }),
    );
    for (const forged of altered) {
      const refused = await present(key, forged);
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe('PRODUCT_PRESENTATION_INVALID');
    }

    shared.apply((await present(key, signed).expect(200)).body.transaction, buyer);
    const checked = (await call('seller', `/${key}/verify`).expect(200)).body;
    expect(checked.verified).toBe(true);
    expect(PRODUCT_SELECTIVE_CLAIMS.filter((claim) => claim in checked.claims).sort()).toEqual([
      'productName',
      'quantity',
    ]);
    expect(checked.claims).toMatchObject({ productName: 'Chocolate bar', quantity: '20' });
  });

  it('refuses missing, unrequested and wrongly signed disclosures', async () => {
    await registered();
    const key = await requested();
    const held = await candidate(key);
    const code = async (presentation: string) =>
      (await present(key, presentation).expect(409)).body.error.code;
    expect(await code(await sign(held, []))).toBe('REQUIRED_CLAIM_MISSING');
    const full = JSON.parse((await records())[0].encryptedPayload as never).sdJwt;
    expect(await code(await sign({ ...held, sdJwt: full }, ['productName', 'category']))).toBe(
      'UNREQUESTED_CLAIM_DISCLOSED',
    );
    expect(await code(await sign(held, ['productName'], Wallet.createRandom() as never))).toBe(
      'PRODUCT_PRESENTATION_INVALID',
    );
  });

  it('hides claims once revoked and refuses the replaced credential', async () => {
    const first = await registered();
    const key = await requested();
    const old = await sign(await candidate(key), ['productName']);
    shared.apply((await present(key, old).expect(200)).body.transaction, buyer);
    shared.apply((await call('seller', `/${key}/verify`).expect(200)).body.transaction, seller);
    chain.state.credentials.get(first)!.status = 3;
    const after = (await call('seller', `/${key}/verify`).expect(200)).body;
    expect(after).toMatchObject({
      status: 'VERIFIED',
      verified: false,
      checks: { credentialValid: false },
    });
    expect(after).not.toHaveProperty('claims');
    expect(after).not.toHaveProperty('transaction');
    expect((await detail('buyer').expect(200)).body).not.toHaveProperty('credential');
    const next = await requested();
    expect((await read('buyer', `/${next}/material`).expect(200)).body.credentials).toEqual([]);
    const stale = JSON.parse(old);
    const { challenge } = JSON.parse(contents.at(-1)!);
    const replay = async () =>
      (
        await present(
          next,
          await sign(
            {
              sdJwt: stale.presentation,
              walletContext: {
                ...stale.proof.context,
                requestId: next,
                challenge,
              },
            },
            ['productName'],
          ),
        ).expect(409)
      ).body.error.code;
    expect(await replay()).toBe('PRODUCT_CREDENTIAL_NOT_VALID');
    chain.register((await prepare().expect(200)).body.transaction);
    expect(await replay()).toBe('PRODUCT_CREDENTIAL_SUPERSEDED');
  });

  it('does not verify a response sent past the API without the required field', async () => {
    await registered();
    const key = await requested();
    const withheld = await sign(await candidate(key), []);
    const cid = `cid-${contents.push(withheld) - 1}`;
    Object.assign(shared.references.get(key)!, {
      responseCid: cid,
      responseHash: sha256(withheld),
      status: 2,
    });
    const checked = (await call('seller', `/${key}/verify`).expect(200)).body;
    expect(checked).toMatchObject({
      verified: false,
      checks: { disclosureMatchesRequest: false },
    });
    expect(checked).not.toHaveProperty('claims');
  });

  it('refuses and withholds a credential whose earlier ID the administrator revoked', async () => {
    const first = await registered();
    chain.state.credentials.get(first)!.status = 3;
    chain.register((await prepare().expect(200)).body.transaction);
    const key = await requested();
    const held = await candidate(key);
    const presentation = await sign(held, ['productName']);
    chain.state.adminRevoked = true;
    expect((await read('buyer', `/${key}/material`).expect(200)).body.credentials).toEqual([]);
    expect((await present(key, presentation).expect(409)).body.error.code).toBe(
      'PRODUCT_CREDENTIAL_NOT_VALID',
    );
  });

  it('skips and reports one unreadable record instead of failing the material', async () => {
    await registered();
    const key = await requested();
    const [stored] = Object.entries(await repository.list());
    const broken = id('broken-order');
    await repository.create(stored![0].replace(orderId, broken), {
      ...stored![1],
      encryptedPayload: 'not json' as never,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const body = (await read('buyer', `/${key}/material`).expect(200)).body;
    expect(body.credentials).toHaveLength(1);
    expect(body.skippedCredentials).toEqual([
      { orderId: broken, credentialId: stored![1].credentialId },
    ]);
    warn.mockRestore();
  });

  it('fails the material on a chain outage instead of reporting records as skipped', async () => {
    const first = await registered();
    chain.state.credentials.get(first)!.status = 3;
    chain.register((await prepare().expect(200)).body.transaction);
    const key = await requested();
    chain.state.adminRevoked = 'down';
    const body = (await read('buyer', `/${key}/material`).expect(503)).body;
    expect(body.error.code).toBe('PRODUCT_CREDENTIAL_UNAVAILABLE');
    expect(body).not.toHaveProperty('skippedCredentials');
  });

  it('fails the material with 503 when the issuer agent is down', async () => {
    await registered();
    const key = await requested();
    agentDown = true;
    const body = (await read('buyer', `/${key}/material`).expect(503)).body;
    expect(body.error.code).toBe('ISSUER_SERVICE_UNAVAILABLE');
  });

  it('reports malformed presentations and missing configuration by name', async () => {
    await registered();
    const key = await requested();
    const malformed = JSON.stringify({ format: WALLET_VP_FORMAT, extra: true });
    for (const value of ['not a presentation', malformed, '{']) {
      expect((await present(key, value).expect(409)).body.error.code).toBe(
        'PRODUCT_PRESENTATION_INVALID',
      );
      const cid = `cid-${contents.push(value) - 1}`;
      Object.assign(shared.references.get(key)!, {
        responseCid: cid,
        responseHash: sha256(value),
        status: 2,
      });
      expect((await call('seller', `/${key}/verify`).expect(409)).body.error.code).toBe(
        'PRODUCT_PRESENTATION_INVALID',
      );
      shared.references.get(key)!.status = 1;
    }
    ecosystem = () => {
      throw new Error('missing');
    };
    expect((await read('buyer', `/${key}/material`).expect(503)).body.error.code).toBe(
      'ECOSYSTEM_NOT_CONFIGURED',
    );
  });

  it('stops returning claims once the requester has rejected', async () => {
    await registered();
    const key = await requested();
    const presentation = await sign(await candidate(key), ['productName']);
    shared.apply((await present(key, presentation).expect(200)).body.transaction, buyer);
    shared.references.get(key)!.status = 5;
    const checked = (await call('seller', `/${key}/verify`).expect(200)).body;
    expect(checked.status).toBe('REJECTED');
    expect(checked).not.toHaveProperty('claims');
  });

  it('withholds claims after the request deadline, keeping the accepted status', async () => {
    await registered();
    const expiresAt = Math.floor(Date.now() / 1000) + 60;
    const key = await requested({ expiresAt });
    const presentation = await sign(await candidate(key), ['productName']);
    shared.apply((await present(key, presentation).expect(200)).body.transaction, buyer);
    const open = (await call('seller', `/${key}/verify`).expect(200)).body;
    expect(open.claims).toBeDefined();
    shared.apply(open.transaction, seller);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime((expiresAt + 1) * 1000);
    try {
      const closed = (await call('seller', `/${key}/verify`).expect(200)).body;
      expect(closed).toMatchObject({ status: 'VERIFIED', verified: true, expiresAt });
      expect(closed).toHaveProperty('checks');
      expect(closed).not.toHaveProperty('claims');
      expect(closed).not.toHaveProperty('transaction');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the largest accepted quality presentable, including non-Latin text', async () => {
    const test = (n: number, results: string) => ({
      id: `00000000-0000-4000-8000-00000000000${n}`,
      laboratoryName: '實驗室',
      reportNumber: 'R',
      testDate: '2026-11-01',
      sampleReference: 'S',
      testedBatchReference: 'BAR-1',
      results,
    });
    const build = (length: number) => ({
      status: '合格',
      tests: [0, 1].map((n) => test(n, '好'.repeat(length))),
    });
    let length = 4000;
    while (!productQualitySchema.safeParse(build(length)).success) length -= 1;
    const quality = build(length);
    expect(Buffer.byteLength(JSON.stringify(quality))).toBeGreaterThan(23_900);
    expect(productQualitySchema.safeParse(build(length + 1)).success).toBe(false);
    // The same limit applies at product registration, which answers 400 INVALID_REQUEST.
    expect(
      productRequestSchema.shape.quality.safeParse(build(length + 1)).error?.issues[0]?.message,
    ).toBe('Quality details exceed 24000 bytes.');
    metadata = JSON.stringify({
      ...JSON.parse(namedProduct),
      productName: '品'.repeat(160),
      category: '類'.repeat(100),
      productionLocationName: '廠'.repeat(160),
      quality,
    });
    await registered();
    const key = await requested({
      requiredClaims: ['quality'],
      optionalClaims: PRODUCT_SELECTIVE_CLAIMS.filter((claim) => claim !== 'quality'),
    });
    const held = await candidate(key);
    const presentation = await sign(
      held,
      PRODUCT_SELECTIVE_CLAIMS.filter((claim) => claim in held.claims),
    );
    // Room left for the 50 ingredient batch IDs a product may list (the fixture has one).
    expect(presentation.length).toBeLessThan(60_000 - 6_000);
    expect(Buffer.byteLength(JSON.stringify({ presentation }))).toBeLessThan(65_536 - 6_000);
    await present(key, presentation).expect(200);
  });

  it('checks the administrator flag of the current ID only when the registration is ours', async () => {
    const first = (await prepare().expect(200)).body;
    chain.state.credentials.set(first.credentialId, {
      issuer: outsider,
      credentialType: 4,
      status: 3,
    });
    chain.state.adminRevoked = true;
    const next = (await prepare().expect(200)).body;
    expect(next.state).toBe('REGISTRATION_REQUIRED');
    expect(next.credentialId).not.toBe(first.credentialId);
  });

  it('declines, rejects and bounds the request', async () => {
    await registered();
    const key = await requested();
    shared.apply((await call('buyer', `/${key}/decline`).expect(200)).body.transaction, buyer);
    expect((await read('seller', `/${key}`).expect(200)).body.status).toBe('DECLINED');
    const second = await requested();
    const presentation = await sign(await candidate(second), ['productName']);
    shared.apply((await present(second, presentation).expect(200)).body.transaction, buyer);
    const rejected = await call('seller', `/${second}/reject`, { reason: 'Wrong lot' });
    shared.apply(rejected.body.transaction, seller);
    expect((await read('buyer', `/${second}`).expect(200)).body.status).toBe('REJECTED');
    const input = { retailerWallet: buyer, productBatchId: batchId, requiredClaims: ['quantity'] };
    const late = Math.floor(Date.now() / 1000) + 8 * 86_400;
    expect((await call('seller', '', { ...input, expiresAt: late })).body.error.code).toBe(
      'PRESENTATION_DEADLINE_INVALID',
    );
    chain.state.policy = 'absent';
    expect((await call('seller', '', input).expect(409)).body.error.code).toBe(
      'PRODUCT_CREDENTIAL_UPGRADE_REQUIRED',
    );
  });

  it('blocks dispatch and replacement when any credential of the order was admin-revoked', async () => {
    const first = await registered();
    chain.state.credentials.get(first)!.status = 3;
    expect((await detail('seller').expect(200)).body.replacementBlockedReason).toBeNull();
    chain.register((await prepare().expect(200)).body.transaction);
    chain.state.adminRevoked = true;
    await expect(service.dispatchState(orderId, { seller, buyer })).resolves.toBe(
      'ADMINISTRATOR_REVOKED',
    );
    expect((await prepare().expect(200)).body.state).toBe('REGISTERED');
    const [record] = await records();
    chain.state.credentials.get(record.credentialId)!.status = 3;
    expect((await prepare().expect(409)).body.error.code).toBe(
      'PRODUCT_CREDENTIAL_REVOKED_BY_ADMINISTRATOR',
    );
    expect((await detail('seller').expect(200)).body).toMatchObject({
      replacementAvailable: false,
      replacementBlockedReason: 'ADMINISTRATOR_REVOKED',
    });
  });

  it('carries recorded quality into the credential only as a selective claim', async () => {
    const quality = {
      status: 'Released',
      tests: [
        {
          id: '00000000-0000-4000-8000-000000000001',
          laboratoryName: 'Lab',
          reportNumber: 'R-1',
          testDate: '2026-11-01',
          sampleReference: 'S-1',
          testedBatchReference: 'BAR-1',
          results: 'Pass',
        },
      ],
    };
    expect(productRequestSchema.shape.quality.parse(quality)).toEqual(quality);
    expect(
      productQualitySchema.safeParse({
        ...quality,
        tests: [{ ...quality.tests[0], documents: [] }],
      }).success,
    ).toBe(false);
    metadata = JSON.stringify({ ...JSON.parse(namedProduct), quality });
    await registered();
    expect((await detail('buyer').expect(200)).body.credential.claims.quality).toEqual(quality);
    const key = await requested();
    const shown = await sign(await candidate(key), ['productName']);
    shared.apply((await present(key, shown).expect(200)).body.transaction, buyer);
    expect((await call('seller', `/${key}/verify`)).body.claims).not.toHaveProperty('quality');
  });

  it('raises the body limit on the present route only', async () => {
    const { createApp } = await import('../../app.js');
    const { env } = await import('../../config/env.js');
    const server = createApp();
    const post = (path: string, size: number) =>
      request(server)
        .post(`${base}${path}`)
        .set('Origin', env.FRONTEND_URL)
        .send({ presentation: 'x'.repeat(size) });
    expect((await post(`/${id('r')}/present`, 20_000)).body.error.code).toBe(
      'AUTHORIZATION_REQUIRED',
    );
    expect((await post(`/${id('r')}/present`, 70_000)).status).toBe(413);
    expect((await post(`/${id('r')}/reject`, 2_000)).status).toBe(413);
    expect((await post('', 2_000)).status).not.toBe(413);
    expect((await post('', 5_000)).status).toBe(413);
  });
});

describe('Distributor access grant', () => {
  const DAY = 24 * 60 * 60;
  const now = () => Math.floor(Date.now() / 1000);
  const get = (who: string, path: string) =>
    request(app).get(`/api/product-credentials/${path}`).set('Cookie', `session=${who}`);
  const post = (who: string, path: string, body: object = {}) =>
    request(app)
      .post(`/api/product-credentials/${path}`)
      .set('Cookie', `session=${who}`)
      .send(body);
  const grantPath = `${orderId}/access-grant`;
  const save = (claims: string[] = [], who = 'seller') => post(who, grantPath, { claims });
  const shared = (who = 'carrier', order = orderId) => get(who, `${order}/shared`);
  const refused = async (code = 'ACCESS_ENDED', who = 'carrier', order = orderId) => {
    const status = code === 'ACCESS_ENDED' ? 403 : 404;
    expect((await shared(who, order).expect(status)).body.error.code).toBe(code);
  };

  /** ProductDeliveryChanged as the contract emits it; mode 1 is the direct carrier. */
  const changed = (stage: number, distributor = chain.state.distributor) => {
    const events = chain.state.events as Array<Record<string, unknown>>;
    Object.assign(chain.state, { stage, distributor });
    events.push({
      orderId,
      distributor,
      mode: '1',
      stage: String(stage),
      transactionHash: id(`tx-${events.length}`),
    });
  };
  const assign = (distributor = carrier) => changed(2, distributor);

  async function assigned() {
    const prepared = (await prepare().expect(200)).body;
    chain.register(prepared.transaction);
    assign();
    changed(3);
    return prepared.credentialId as string;
  }

  it('shows nothing before a grant, then only the chosen disclosures', async () => {
    await assigned();
    expect((await get('seller', grantPath).expect(200)).body).toEqual({
      available: true,
      assignedDistributorWallet: carrier,
      grant: null,
    });
    await refused('ACCESS_NOT_SHARED');
    const saved = (await save().expect(200)).body;
    expect(saved).toMatchObject({
      available: true,
      grant: {
        distributorWallet: carrier,
        claims: ['quantity', 'unit'],
        active: true,
        revokedAt: null,
      },
    });

    const response = await shared().expect(200);
    expect(response.body).toMatchObject({
      orderId,
      productBatchId: batchId,
      status: 'REGISTERED',
      verification: {
        verified: true,
        checks: {
          hashMatches: true,
          credentialValid: true,
          signedClaimsValid: true,
          orderActive: true,
        },
      },
      credential: { claims: { quantity: '20', unit: 'each' } },
    });
    expect(
      PRODUCT_SELECTIVE_CLAIMS.filter((claim) => claim in response.body.credential.claims),
    ).toEqual(['quantity', 'unit']);

    const full: string = JSON.parse((await records())[0].encryptedPayload as never).sdJwt;
    const [issuerPart, ...disclosures] = full.split('~').filter(Boolean);
    expect(response.body.credential).not.toHaveProperty('sdJwt');
    expect(response.text).not.toContain(full);
    expect(response.text).not.toContain(issuerPart);
    for (const part of disclosures) expect(response.text).not.toContain(part);
    for (const value of ['Chocolate bar', 'Factory 1', 'Food', 'BAR-1', id('cocoa')])
      expect(response.text).not.toContain(value);
  });

  it('refuses other callers, other orders and wrong roles', async () => {
    await assigned();
    await save().expect(200);
    await refused('ACCESS_NOT_SHARED', 'otherCarrier');
    await refused('ACCESS_NOT_SHARED', 'carrier', id('another-order'));
    expect((await shared('nobody').expect(403)).body.error.code).toBe('AUTHORIZATION_REQUIRED');
    for (const who of ['seller', 'buyer', 'outsider'])
      expect((await shared(who).expect(403)).body.error.code).toBe('DISTRIBUTOR_REQUIRED');
    expect((await save([], 'nobody').expect(403)).body.error.code).toBe('AUTHORIZATION_REQUIRED');
    expect((await save([], 'buyer').expect(403)).body.error.code).toBe('MANUFACTURER_REQUIRED');
    await save([], 'carrier').expect(404);
    await save([], 'outsider').expect(404);
    await get('carrier', grantPath).expect(404);
    await post('buyer', `${grantPath}/revoke`).expect(403);
    await save(['orderId']).expect(400);
    await post('seller', grantPath).expect(400);
    await post('seller', grantPath, { claims: [], distributorWallet: otherCarrier }).expect(400);
  });

  it('needs a registered credential and an assigned Distributor', async () => {
    chain.state.stage = 3;
    expect((await save().expect(409)).body.error.code).toBe('PRODUCT_CREDENTIAL_NOT_REGISTERED');
    await assigned();
    chain.state.stage = 1;
    expect((await get('seller', grantPath).expect(200)).body.available).toBe(false);
    expect((await save().expect(409)).body.error.code).toBe('DISTRIBUTOR_NOT_ASSIGNED');
    expect((await post('seller', `${grantPath}/revoke`).expect(404)).body.error.code).toBe(
      'ACCESS_GRANT_NOT_FOUND',
    );
  });

  it('ends access when the carrier is replaced, cancelled or suspended', async () => {
    await assigned();
    await save().expect(200);
    changed(1);
    assign(otherCarrier);
    await refused();
    // The new carrier has no grant until the Manufacturer saves one.
    await refused('ACCESS_NOT_SHARED', 'otherCarrier');
    expect((await get('seller', grantPath).expect(200)).body.grant.active).toBe(false);
    await save().expect(200);
    await shared('otherCarrier').expect(200);
    await refused('ACCESS_NOT_SHARED');
    for (const change of [{ stage: 6 }, { stage: 1 }, { decision: 2 }, { orderStatus: 3 }]) {
      const before = { ...chain.state };
      Object.assign(chain.state, change);
      await refused('ACCESS_ENDED', 'otherCarrier');
      Object.assign(chain.state, before);
    }
    chain.state.suspended = [otherCarrier];
    await refused('ACCESS_ENDED', 'otherCarrier');
  });

  it('does not revive a grant when the same carrier is selected again', async () => {
    await assigned();
    await save().expect(200);
    // A normal accept and dispatch keep the assignment.
    changed(4);
    await shared().expect(200);
    for (const replacements of [[], [otherCarrier]]) {
      changed(1);
      for (const other of replacements) {
        assign(other);
        changed(1);
      }
      // The decline is indexed before any re-selection: no current assignment.
      chain.state.stage = 2;
      chain.state.distributor = carrier;
      await refused();
      assign();
      await refused();
      expect((await get('seller', grantPath).expect(200)).body.grant.active).toBe(false);
      await save().expect(200);
      await shared().expect(200);
    }
  });

  it('fails closed on an unreadable or lagging event log', async () => {
    await assigned();
    await save().expect(200);
    const events = chain.state.events;
    chain.state.events = 'down';
    expect((await shared().expect(503)).body.error.code).toBe('PRODUCT_CREDENTIAL_UNAVAILABLE');
    await save().expect(503);
    // Revoking must still work.
    await post('seller', `${grantPath}/revoke`).expect(200);
    chain.state.events = [];
    expect((await save().expect(409)).body.error.code).toBe('ASSIGNMENT_NOT_CONFIRMED');
    chain.state.events = events;
    await save().expect(200);
  });

  it('refuses to grant to an unauthorized Distributor', async () => {
    await assigned();
    chain.state.suspended = [carrier];
    expect((await save().expect(409)).body.error.code).toBe('DISTRIBUTOR_NOT_AUTHORIZED');
    expect((await get('seller', grantPath).expect(200)).body.grant).toBeNull();
  });

  it('sends no credential when the stored copy differs from the registered hash', async () => {
    await assigned();
    await save().expect(200);
    const [[key, record]] = Object.entries(await repository.list());
    const parts = JSON.parse(record.encryptedPayload as never)
      .sdJwt.split('~')
      .filter(Boolean);
    await repository.update(key, record.credentialId, {
      ...record,
      encryptedPayload: JSON.stringify({ sdJwt: `${parts.slice(0, -1).join('~')}~` }) as never,
    });
    const body = (await shared().expect(200)).body;
    expect(body.verification).toMatchObject({ verified: false, checks: { hashMatches: false } });
    expect(body).not.toHaveProperty('credential');
  });

  it('returns checks but no claims for an expired product within 30 days', async () => {
    await assigned();
    await save().expect(200);
    const afterExpiry = later + 2 * 3600;
    Object.assign(chain.state, { stage: 5, deliveredAt: afterExpiry - DAY });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(afterExpiry * 1000);
    try {
      const body = (await shared().expect(200)).body;
      expect(body.verification).toMatchObject({
        verified: false,
        checks: { hashMatches: true, signedClaimsValid: false, orderActive: true },
      });
      expect(body).not.toHaveProperty('credential');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps access for 30 days after delivery only', async () => {
    await assigned();
    await save().expect(200);
    Object.assign(chain.state, { stage: 5, deliveredAt: now() - 29 * DAY });
    await shared().expect(200);
    chain.state.deliveredAt = now() - 31 * DAY;
    await refused();
    expect((await get('seller', grantPath).expect(200)).body).toMatchObject({
      available: false,
      grant: { active: false },
    });
    expect((await save().expect(409)).body.error.code).toBe('DISTRIBUTOR_NOT_ASSIGNED');
  });

  it('revokes the grant without touching the credential', async () => {
    await assigned();
    await save().expect(200);
    const first = (await post('seller', `${grantPath}/revoke`).expect(200)).body.grant;
    expect(first).toMatchObject({ active: false, revokedAt: expect.any(Number) });
    expect((await post('seller', `${grantPath}/revoke`).expect(200)).body.grant).toEqual(first);
    await refused();
    expect((await detail('buyer').expect(200)).body.verification.verified).toBe(true);
    expect((await save().expect(200)).body.grant.grantId).not.toBe(first.grantId);
    await shared().expect(200);
  });

  it('sends no claims for a revoked credential and drops the grant once it is replaced', async () => {
    const first = await assigned();
    await save().expect(200);
    chain.state.credentials.get(first)!.status = 3;
    expect((await get('seller', grantPath).expect(200)).body.grant.active).toBe(false);
    const revoked = (await shared().expect(200)).body;
    expect(revoked).toMatchObject({ status: 'REVOKED', verification: { verified: false } });
    expect(revoked).not.toHaveProperty('credential');
    chain.register((await prepare().expect(200)).body.transaction);
    await refused();
    expect((await get('seller', grantPath).expect(200)).body.grant.active).toBe(false);
  });
});

describe('Product Credential batch participant check', () => {
  const base = '/api/product-credentials/presentation-requests';
  const createAs = (who: string, presenterWallet = buyer) =>
    request(app)
      .post(base)
      .set('Cookie', `session=${who}`)
      .send({
        presenterWallet,
        productBatchId: batchId,
        requiredClaims: ['productName'],
        optionalClaims: [],
      });

  function withUnrelatedOrders(extra: Array<Record<string, unknown>> = []) {
    const unrelated = Array.from({ length: 20 }, (_, i) => ({
      orderId: id(`unrelated-${i}`),
      buyer: Wallet.createRandom().address,
      seller: Wallet.createRandom().address,
    }));
    chain.state.events = [...unrelated, ...extra];
  }

  function spyParticipantReads(manufacturer = seller) {
    const read = vi.fn(chain.gateway.read);
    const events = vi.fn(chain.gateway.events);
    const underlyingRead = chain.gateway.read;
    const underlyingEvents = chain.gateway.events;
    read.mockImplementation(async (contract, method, args) => {
      if (method === 'getProduct') {
        const product = await underlyingRead(contract, method, args);
        return { ...product, manufacturer };
      }
      return underlyingRead(contract, method, args);
    });
    const gateway = new ProductCredentialGateway({
      ...chain.gateway,
      read,
      events,
    });
    return { gateway, read, events, restore: () => ({ underlyingRead, underlyingEvents }) };
  }

  it('accepts the manufacturer with 1 read and 0 event queries', async () => {
    withUnrelatedOrders();
    const { gateway, read, events } = spyParticipantReads(seller);
    expect(await gateway.isBatchParticipant(seller, batchId)).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(events).toHaveBeenCalledTimes(0);

    await createAs('seller', buyer).expect(200);
  });

  it('accepts the buyer using indexed OrderRequested without reading unrelated orders', async () => {
    const otherManufacturer = Wallet.createRandom().address;
    withUnrelatedOrders([{ orderId, buyer, seller: otherManufacturer }]);
    const { gateway, read, events } = spyParticipantReads(otherManufacturer);

    expect(await gateway.isBatchParticipant(buyer, batchId)).toBe(true);
    expect(events).toHaveBeenCalledTimes(3);
    expect(read).toHaveBeenCalledTimes(2); // getProduct + requestedBatch(orderId)

    await createAs('buyer', seller).expect(200);
  });

  it('accepts the seller using indexed OrderRequested without reading unrelated orders', async () => {
    const otherManufacturer = Wallet.createRandom().address;
    const otherBuyer = Wallet.createRandom().address;
    withUnrelatedOrders([{ orderId, buyer: otherBuyer, seller }]);
    const { gateway, read, events } = spyParticipantReads(otherManufacturer);

    expect(await gateway.isBatchParticipant(seller, batchId)).toBe(true);
    expect(events).toHaveBeenCalledTimes(3);
    expect(read).toHaveBeenCalledTimes(2); // getProduct + requestedBatch(orderId)

    await createAs('seller', buyer).expect(200);
  });

  it('accepts the assigned delivery distributor and rejects a replaced distributor', async () => {
    const otherManufacturer = Wallet.createRandom().address;
    const otherBuyer = Wallet.createRandom().address;
    withUnrelatedOrders([{ orderId, distributor: carrier, mode: 1, stage: 2 }]);
    const { gateway, read, events } = spyParticipantReads(otherManufacturer);

    expect(await gateway.isBatchParticipant(carrier, batchId)).toBe(true);
    expect(events).toHaveBeenCalledTimes(3);
    expect(read).toHaveBeenCalledTimes(3); // getProduct + requestedBatch(orderId) + productDelivery.get

    await createAs('carrier', buyer).expect(200);

    chain.state.distributor = otherCarrier;
    expect(await gateway.isBatchParticipant(carrier, batchId)).toBe(false);
    const rejected = await createAs('carrier', buyer).expect(403);
    expect(rejected.body.error.code).toBe('REQUESTER_NOT_PARTICIPANT');
    void otherBuyer;
  });

  it('rejects an outsider with 403 and 0 order reads', async () => {
    withUnrelatedOrders([
      { orderId, buyer, seller },
      { orderId, distributor: carrier, mode: 1, stage: 2 },
    ]);
    const { gateway, read, events } = spyParticipantReads(seller);

    expect(await gateway.isBatchParticipant(outsider, batchId)).toBe(false);
    expect(events).toHaveBeenCalledTimes(3);
    expect(read).toHaveBeenCalledTimes(1); // getProduct only

    const res = await createAs('outsider', buyer).expect(403);
    expect(res.body.error.code).toBe('REQUESTER_NOT_PARTICIPANT');
  });

  it('surfaces RPC failures as 503 instead of returning not-a-participant', async () => {
    chain.state.events = 'down';
    const eventsDown = await createAs('buyer', seller).expect(503);
    expect(eventsDown.body.error.code).toBe('PRODUCT_CREDENTIAL_UNAVAILABLE');

    chain.state.events = [{ orderId, buyer, seller }];
    const baseRead = chain.gateway.read;
    const failOn = (targetMethod: string) => {
      vi.spyOn(chain.gateway, 'read').mockImplementation(async (contract, method, args) => {
        if (method === targetMethod) {
          throw Object.assign(new Error('rpc down'), { code: 'NETWORK_ERROR' });
        }
        return baseRead(contract, method, args);
      });
    };

    try {
      failOn('getProduct');
      expect((await createAs('buyer', seller).expect(503)).body.error.code).toBe(
        'PRODUCT_CREDENTIAL_UNAVAILABLE',
      );

      failOn('requestedBatch');
      expect((await createAs('buyer', seller).expect(503)).body.error.code).toBe(
        'PRODUCT_CREDENTIAL_UNAVAILABLE',
      );

      chain.state.events = [{ orderId, distributor: carrier, mode: 1, stage: 2 }];
      failOn('get');
      expect((await createAs('carrier', buyer).expect(503)).body.error.code).toBe(
        'PRODUCT_CREDENTIAL_UNAVAILABLE',
      );
    } finally {
      vi.restoreAllMocks();
    }
  });
});
