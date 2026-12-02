import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CompanyRole } from '@tracechain/shared';
import { createTraceChainAgent, type TraceChainAgent } from '@tracechain/ssi';
import cookieParser from 'cookie-parser';
import { encodeBytes32String, id, Wallet, ZeroHash } from 'ethers';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OrdersGateway } from '../orders/orders.gateway.js';
import { isDeadProductOrder, ProductCredentialGateway } from './product-credential.gateway.js';
import { JsonProductCredentialRepository } from './product-credential.repository.js';
import { createProductCredentialRouter } from './product-credential.routes.js';
import { ProductCredentialService } from './product-credential.service.js';

const seller = Wallet.createRandom().address,
  buyer = Wallet.createRandom().address,
  outsider = Wallet.createRandom().address;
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
    if (method === 'get') return { stage: state.stage };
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
    if (method === 'isAuthorized') return true;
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
  metadata = namedProduct;
  ecosystem = () => 'acme-food';
  encryptAndStore = vi.fn(async (serialized: string) => ({
    cid: 'credential-cid',
    payload: serialized,
  }));
  repository = new JsonProductCredentialRepository(join(directory, `records-${run++}.json`));
  const sessions: Record<string, [string, CompanyRole]> = {
    seller: [seller, CompanyRole.MANUFACTURER],
    buyer: [buyer, CompanyRole.RETAILER],
    outsider: [outsider, CompanyRole.MANUFACTURER],
  };
  const gateway = new ProductCredentialGateway(chain.gateway);
  service = new ProductCredentialService({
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
    contentStore: { encryptAndStore, decrypt: async (payload: any) => payload } as any,
    ecosystemId: () => ecosystem(),
    gateway: () => gateway,
    products: {
      findPrivate: async () => ({ contentHash: sha256(metadata), payload: metadata }),
    } as any,
    repository,
  });
  app = express();
  app.use(cookieParser(), express.json());
  app.use(
    '/api/product-credentials',
    createProductCredentialRouter(() => service, 'session'),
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
    expect(issuer.credential).toBeUndefined();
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
