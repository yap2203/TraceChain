import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { Wallet, id, encodeBytes32String } from 'ethers';
import { CompanyRole } from '@tracechain/shared';
import { createTraceChainAgent, type TraceChainAgent } from '@tracechain/ssi';
import { BatchRuntime, BATCH_ORDER_PROOF } from './batch-runtime.js';
import { JsonProductionFlowRepository } from '../production-flow/production-flow.repository.js';
import { ProductionFlowService } from '../production-flow/production-flow.service.js';
import { RepositoryTraceabilityMetadataReader } from '../product-traceability/product-traceability.metadata.js';
import type { ProductProofRequest } from '../product-credentials/product-presentation.request.js';
const webWallet = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../../web/src/features/auth/metamask-connection.js', () => ({
  getConnectedWalletProvider: () => webWallet.provider,
}));

export const maker = Wallet.createRandom(),
  buyer = Wallet.createRandom(),
  buyer2 = Wallet.createRandom(),
  carrier = Wallet.createRandom(),
  other = Wallet.createRandom();
export const registry = Wallet.createRandom().address,
  creds = Wallet.createRandom().address,
  ordersAddress = Wallet.createRandom().address;
export const batchId = id('CHOC-1'),
  source = id('COCOA-1'),
  location = id('factory'),
  now = Math.floor(Date.now() / 1000);
export const hash = (v: string) => '0x' + createHash('sha256').update(v).digest('hex');
export let dir: string, agent: TraceChainAgent, secondAgent: TraceChainAgent;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tc-batch-runtime-'));
  const config = (prefix: string) => ({
    chainId: 11155111 as const,
    networkName: 'sepolia',
    rpcUrl: 'https://example.invalid',
    kmsSecretKey: '7'.repeat(64),
    publicStorePath: join(dir, prefix + '-public.json'),
    privateKeyStorePath: join(dir, prefix + '-keys.json'),
  });
  agent = await createTraceChainAgent(config('A'));
  secondAgent = await createTraceChainAgent(config('B'));
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});
let sequence = 0;
export function fixture() {
  const folder = join(dir, 'run-' + sequence++),
    remote = new Map<string, string>();
  const repo = new JsonProductionFlowRepository(join(folder, 'workflow.json'));
  const content = {
    encryptAndStore: vi.fn(async (value: string, key: string) => {
      const cid = 'cid-' + hash(value);
      remote.set(cid, value);
      return {
        cid,
        payload: {
          algorithm: 'aes-256-gcm' as const,
          version: 1 as const,
          iv: key,
          authTag: 'test',
          ciphertext: value,
        },
      };
    }),
    decrypt: vi.fn(async (payload: any) => payload.ciphertext),
    retrieveAndDecrypt: vi.fn(async (cid: string) => {
      if (!remote.has(cid)) throw new Error('unavailable');
      return remote.get(cid)!;
    }),
  };
  let product: any,
    registration: any,
    productStatus = 1,
    credentialStatus = 1,
    actor = maker.address,
    assignment = 'assignment-A';
  const records = new Map<string, any>(),
    decisions = new Map<string, any>();
  const delivery = { manufacturer: maker.address, distributor: carrier.address, stage: 3, mode: 2 };
  let currentTime = now;
  const gateway: any = {
    chainId: 11155111,
    address: ordersAddress,
    assertDeployment: vi.fn(async () => {}),
    read: vi.fn(async (contract: string, method: string, args: any[] = []) => {
      if (method === 'productCredentialPolicy') return 1;
      if (contract === 'orders' && method === 'products') return registry;
      if (contract === 'ingredients' && method === 'credentials') return creds;
      if (method === 'getProduct') return { ...product, status: productStatus };
      if (method === 'getIngredientLinks') return [{ batchId: source, quantity: '4' }];
      if (method === 'isTransferable' || method === 'isValidTraceabilitySource')
        return productStatus === 1;
      if (method === 'credentialTypeOf') return registration ? 4 : 0;
      if (method === 'getCredential') return { ...registration, status: credentialStatus };
      if (method === 'isCredentialValid') return !!registration && credentialStatus === 1;
      if (method === 'isAuthorized' || method === 'hasPermission') return true;
      if (method === 'getOrder') return records.get(args[0]);
      if (method === 'requestedBatch') return batchId;
      if (method === 'getItem') return { kind: 2 };
      if (method === 'requestDecision') return decisions.get(args[0]) ?? { status: 0 };
      if (method === 'productDeliveryPolicy') return 1;
      if (contract === 'productDelivery' && method === 'get') return delivery;
      throw new Error('Unexpected read: ' + contract + '.' + method);
    }),
    events: vi.fn(async (_contract: string, event: string, args: any[] = []) => {
      if (event === 'RequestDecided')
        return Number(decisions.get(args[0])?.status) === 1
          ? [{ requestId: args[0], status: 1, transactionHash: id('approval:' + args[0]) }]
          : [];
      if (event === 'ProductDeliveryChanged')
        return [...records.keys()].map((orderId) => ({
          orderId,
          distributor: carrier.address,
          mode: 2,
          stage: 3,
          transactionHash: assignment,
        }));
      if (event === 'OrderRequested')
        return [...records.entries()]
          .filter(
            ([, o]) => (!args[1] || o.buyer === args[1]) && (!args[2] || o.seller === args[2]),
          )
          .map(([orderId, o]) => ({ orderId, buyer: o.buyer, seller: o.seller }));
      return [];
    }),
    prepare: vi.fn(async (_actor: string, contract: string, method: string, args: any[]) => ({
      chainId: 11155111,
      to: creds,
      data: '0x01',
      value: '0x0',
      test: { contract, method, args },
    })),
  };
  const auth: any = {
    getSession: vi.fn(async () => ({
      authenticated: true,
      authorizationReady: true,
      address: actor,
      role:
        actor === maker.address
          ? CompanyRole.MANUFACTURER
          : actor === carrier.address
            ? CompanyRole.DISTRIBUTOR
            : CompanyRole.RETAILER,
      onChainAuthorization: {
        status: 'AUTHORIZED',
        role: CompanyRole.MANUFACTURER,
        credentialHash: id('role'),
      },
    })),
  };
  auth.requireSession = auth.getSession;
  const runtime = new BatchRuntime({
    gateway: () => gateway,
    agentProvider: async () => agent,
    authService: auth,
    repository: repo,
    contentStore: content,
    ecosystemId: () => 'test-food',
    clock: () => currentTime,
  });
  const flowGateway: any = {
    getProduct: vi.fn(async () => product ?? null),
    getProductLinks: async () => [{ batchId: source, quantity: '4' }],
    getProductionRecord: async () => ({ location, recordedAt: now }),
    assertDeployment: async () => {},
    getAccess: async () => true,
    hasPermission: async () => true,
    isRoleAuthorized: async () => true,
    getIngredient: async () => ({
      supplier: other.address,
      status: 1,
      expiresAt: now + 3600,
      availableQuantity: '4',
    }),
    getReceivedAvailable: async () => '4',
    supportsOptionalProductionEvidence: async () => true,
    prepareProduct: vi.fn((input: any) => {
      product = {
        manufacturer: maker.address,
        metadataHash: input.metadataHash,
        publicCid: input.publicCid,
        totalQuantity: input.quantity,
        producedAt: input.producedAt,
        expiresAt: input.expiresAt,
        unit: encodeBytes32String(input.unit),
        status: 1,
      };
      return { chainId: 11155111, to: registry, data: '0x02', value: '0x0' };
    }),
  };
  const flow = new ProductionFlowService({
    agentProvider: async () => agent,
    authService: auth,
    contentStore: content,
    repository: repo,
    gateway: flowGateway,
    ingredientRepository: {} as any,
    clock: () => new Date(now * 1000),
  });
  flow.configureBatchRuntime(runtime);
  const input: any = {
    productName: 'Chocolate',
    batchReference: 'CHOC-1',
    category: 'Food',
    description: 'Listing',
    privateMetadata: {},
    quantity: '123',
    unit: 'each',
    producedAt: new Date((now - 60) * 1000),
    expiresAt: new Date((now + 3600) * 1000),
    productionLocation: location,
    productionLocationName: 'Factory',
    ingredientLinks: [{ batchId: source, quantity: '4' }],
  };
  async function create() {
    await flow.prepareProduct('session', input);
    const saved = await flow.prepareProduct('session', input);
    expect(saved.state).toBe('COMPLETE');
    const prepared: any = await runtime.registerProduct('session', batchId);
    expect(prepared.transaction.test.method).toBe('registerCredential');
    const a = prepared.transaction.test.args;
    registration = {
      credentialHash: a[1],
      encryptedCid: a[2],
      issuer: maker.address,
      subject: maker.address,
      credentialType: 4,
      expiresAt: a[5],
      status: 1,
    };
    return registration;
  }
  function order(name: string, recipient = buyer.address) {
    const orderId = id(name);
    records.set(orderId, {
      seller: maker.address,
      buyer: recipient,
      itemId: id('item'),
      requested: '2',
      dispatched: '0',
      status: 1,
      expiresAt: now + 3000,
    });
    return orderId;
  }
  return {
    runtime,
    flow,
    input,
    gateway,
    flowGateway,
    content,
    remote,
    repo,
    auth,
    records,
    decisions,
    delivery,
    setTime: (value: number) => {
      currentTime = value;
    },
    create,
    order,
    setActor: (v: string) => (actor = v),
    setCredentialStatus: (v: number) => (credentialStatus = v),
    setProductStatus: (v: number) => (productStatus = v),
    setAssignment: (v: string) => (assignment = v),
    second: () =>
      new BatchRuntime({
        gateway: () => gateway,
        agentProvider: async () => secondAgent,
        authService: auth,
        repository: new JsonProductionFlowRepository(
          join(folder, 'device-B-empty', 'workflow.json'),
        ),
        contentStore: content,
        ecosystemId: () => 'test-food',
        clock: () => now,
      }),
  };
}

export function setWebWalletProvider(provider: unknown) {
  webWallet.provider = provider;
}
