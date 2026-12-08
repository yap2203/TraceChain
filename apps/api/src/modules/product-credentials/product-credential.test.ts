import { createHash } from 'node:crypto';

import { CompanyRole } from '@tracechain/shared';
import cookieParser from 'cookie-parser';
import { encodeBytes32String, id, Wallet, ZeroHash } from 'ethers';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  CompanyProofReference,
  CompanyProofReferences,
} from '../production-flow/company-proof.gateway.js';
import { ProductPresentationService } from './product-presentation.service.js';
import type { OrdersGateway } from '../orders/orders.gateway.js';
import { isDeadProductOrder, ProductCredentialGateway } from './product-credential.gateway.js';
import { createProductCredentialRouter } from './product-credential.routes.js';
import { ProductCredentialService } from './product-credential.service.js';
import type { BatchRuntime } from '../order-credentials/batch-runtime.js';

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

let chain: ReturnType<typeof fakeChain>;
let contents: string[];
let shared: ReturnType<typeof fakeRegistry>;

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
let presentations: ProductPresentationService;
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
  metadata = namedProduct;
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
        ? { authenticated: true, authorizationReady: true, address: session[0], role: session[1] }
        : { authenticated: false };
    },
  };
  const runtime = { presentationCandidates: async () => [] } as unknown as BatchRuntime;
  service = new ProductCredentialService(runtime);
  presentations = new ProductPresentationService({
    authService: authService as never,
    contentStore: {
      encryptAndStore: async (value: string) => ({
        cid: `cid-${contents.push(value) - 1}`,
        payload: value,
      }),
      retrieveAndDecrypt: async (cid: string) => contents[Number(cid.slice(4))],
    } as never,
    ecosystemId: () => 'acme-food',
    gateway: () => new ProductCredentialGateway(chain.gateway),
    references: () => shared.refs,
    batchRuntime: runtime,
  });
  app = express()
    .use(cookieParser(), express.json())
    .use(
      '/api/product-credentials',
      createProductCredentialRouter(
        () => service,
        'session',
        () => presentations,
      ),
    );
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

describe('retired Access Grant routes', () => {
  it.each(['seller', 'buyer', 'carrier', 'stranger'])(
    'exposes no grant or shared credential route to %s',
    async (who) => {
      const url = `/api/product-credentials/${orderId}`;
      const cookie = `session=${who}`;
      await request(app).get(`${url}/access-grant`).set('Cookie', cookie).expect(404);
      await request(app)
        .post(`${url}/access-grant`)
        .set('Cookie', cookie)
        .send({ claims: ['productName'] })
        .expect(404);
      await request(app)
        .post(`${url}/access-grant/revoke`)
        .set('Cookie', cookie)
        .send({})
        .expect(404);
      const shared = await request(app).get(`${url}/shared`).set('Cookie', cookie).expect(404);
      expect(shared.body).not.toHaveProperty('credential');
      expect(shared.body).not.toHaveProperty('claims');
    },
  );
});

describe('Product Credential batch participant check', () => {
  const base = '/api/product-credentials/presentation-requests';
  const createAs = (who: string, presenterWallet = seller) =>
    request(app)
      .post(base)
      .set('Cookie', `session=${who}`)
      .send({
        presenterWallet,
        productBatchId: batchId,
        requiredClaims: ['productName'],
        optionalClaims: [],
      });

  it('requires the original holder and rechecks participant membership on direct-chain requests', async () => {
    await createAs('seller', buyer).expect(403);
    chain.state.events = [{ orderId, buyer, seller }];
    const created = (await createAs('buyer', seller).expect(200)).body;
    shared.apply(created.transaction, buyer);
    await request(app)
      .get(`${base}/${created.requestId}/material`)
      .set('Cookie', 'session=seller')
      .expect(200);
    chain.state.events = 'down'; // Recurring reads must not consult history again.
    await request(app)
      .get(`${base}/${created.requestId}/material`)
      .set('Cookie', 'session=seller')
      .expect(200);
    const read = chain.gateway.read;
    chain.gateway.read = async (contract, method, args) =>
      method === 'getOrder'
        ? { ...(await read(contract, method, args)), buyer: outsider }
        : read(contract, method, args);
    await request(app)
      .get(`${base}/${created.requestId}/material`)
      .set('Cookie', 'session=seller')
      .expect(404);
  });

  it('lets an involved Retailer request evidence from the actual Product Manufacturer', async () => {
    chain.state.events = [{ orderId, buyer, seller }];
    const read = chain.gateway.read;
    chain.gateway.read = async (contract, method, args) => {
      if (method === 'isAuthorized' && args?.[0] === seller && args?.[1] === 5) return false;
      return read(contract, method, args);
    };
    await createAs('buyer', seller).expect(200);
  });

  it('validates a bound process with constant reads and no history scan, including carrier replacement', async () => {
    chain.state.events = 'down';
    chain.state.stage = 3;
    const read = vi.fn(chain.gateway.read),
      events = vi.fn(chain.gateway.events);
    const gateway = new ProductCredentialGateway({ ...chain.gateway, read, events });
    expect(await gateway.isOrderParticipant(buyer, batchId, orderId, seller)).toBe(true);
    expect(read).toHaveBeenCalledTimes(3);
    read.mockClear();
    expect(await gateway.isOrderParticipant(carrier, batchId, orderId, seller)).toBe(true);
    expect(read).toHaveBeenCalledTimes(4);
    chain.state.distributor = otherCarrier;
    read.mockClear();
    expect(await gateway.isOrderParticipant(carrier, batchId, orderId, seller)).toBe(false);
    expect(read).toHaveBeenCalledTimes(4);
    expect(await gateway.isOrderParticipant(otherCarrier, batchId, orderId, seller)).toBe(true);
    chain.state.stage = 6;
    expect(await gateway.isOrderParticipant(otherCarrier, batchId, orderId, seller)).toBe(false);
    expect(await gateway.isOrderParticipant(buyer, id('unrelated-batch'), orderId, seller)).toBe(
      false,
    );
    chain.state.kind = 1;
    expect(await gateway.isOrderParticipant(buyer, batchId, orderId, seller)).toBe(false);
    chain.state.kind = 2;
    expect(await gateway.isOrderParticipant(buyer, batchId, orderId, outsider)).toBe(false);
    expect(events).not.toHaveBeenCalled();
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
      if (method === 'getOrder') {
        return { ...(await underlyingRead(contract, method, args)), seller: manufacturer };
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
  });

  it('accepts the buyer using indexed OrderRequested without reading unrelated orders', async () => {
    const otherManufacturer = Wallet.createRandom().address;
    withUnrelatedOrders([{ orderId, buyer, seller: otherManufacturer }]);
    const { gateway, read, events } = spyParticipantReads(otherManufacturer);

    expect(await gateway.isBatchParticipant(buyer, batchId)).toBe(true);
    expect(events).toHaveBeenCalledTimes(3);
    expect(read).toHaveBeenCalledTimes(4); // Product, requested batch, order and item kind

    await createAs('buyer', seller).expect(200);
  });

  it('rejects a seller event that disagrees with current Product order ownership', async () => {
    const otherManufacturer = Wallet.createRandom().address;
    const otherBuyer = Wallet.createRandom().address;
    withUnrelatedOrders([{ orderId, buyer: otherBuyer, seller }]);
    const { gateway, read, events } = spyParticipantReads(otherManufacturer);

    expect(await gateway.isBatchParticipant(seller, batchId)).toBe(false);
    expect(events).toHaveBeenCalledTimes(3);
    expect(read).toHaveBeenCalledTimes(4); // Product, requested batch, order and item kind
  });

  it('accepts the assigned delivery distributor and rejects a replaced distributor', async () => {
    chain.state.stage = 3;
    const otherManufacturer = Wallet.createRandom().address;
    const otherBuyer = Wallet.createRandom().address;
    withUnrelatedOrders([{ orderId, distributor: carrier, mode: 1, stage: 2 }]);
    const { gateway, read, events } = spyParticipantReads(otherManufacturer);

    expect(await gateway.isBatchParticipant(carrier, batchId)).toBe(true);
    expect(events).toHaveBeenCalledTimes(3);
    expect(read).toHaveBeenCalledTimes(5); // Exact Product order plus current carrier

    await createAs('carrier', seller).expect(200);

    chain.state.distributor = otherCarrier;
    expect(await gateway.isBatchParticipant(carrier, batchId)).toBe(false);
    const rejected = await createAs('carrier', seller).expect(403);
    expect(rejected.body.error.code).toBe('REQUESTER_NOT_PARTICIPANT');
    void otherBuyer;
  });

  it('binds a carrier request to its active process instead of an earlier cancelled delivery', async () => {
    const cancelled = id('cancelled-delivery'),
      active = id('active-delivery');
    chain.state.events = [
      { orderId: cancelled, distributor: carrier },
      { orderId: active, distributor: carrier },
    ];
    const original = chain.gateway.read;
    chain.gateway.read = async (contract, method, args) =>
      method === 'get'
        ? { stage: args?.[0] === cancelled ? 6 : 3, distributor: carrier }
        : original(contract, method, args);
    const gateway = new ProductCredentialGateway(chain.gateway);
    expect(await gateway.findBatchOrder(carrier, batchId)).toBe(active);
    expect(await gateway.isOrderParticipant(carrier, batchId, active, seller)).toBe(true);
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

    const res = await createAs('outsider', seller).expect(403);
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
      expect((await createAs('carrier', seller).expect(503)).body.error.code).toBe(
        'PRODUCT_CREDENTIAL_UNAVAILABLE',
      );
    } finally {
      vi.restoreAllMocks();
    }
  });
});
