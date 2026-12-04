import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  queryContractEvents: vi.fn(),
  onEventIndexUpdate: vi.fn(),
}));
vi.mock('./contract-events.js', () => ({
  queryContractEvents: mocks.queryContractEvents,
  onEventIndexUpdate: mocks.onEventIndexUpdate,
}));

import { BlockchainGatewayService } from './blockchain-gateway.service.js';
import { BlockchainController } from './blockchain.controller.js';

const actor = '0x1000000000000000000000000000000000000001';
const other = '0x2000000000000000000000000000000000000002';
const address = '0x3000000000000000000000000000000000000003';

function event(args: Record<string, unknown>) {
  return { args };
}

describe('Stakeholder-scoped operational reads', () => {
  beforeEach(() => mocks.queryContractEvents.mockReset());
  it('skips product and product-custody scans for an authenticated Supplier view', async () => {
    const gateway = new BlockchainGatewayService(
      11155111,
      'http://127.0.0.1:1',
      address,
      address,
      address,
      address,
      address,
      address,
    );
    mocks.queryContractEvents.mockResolvedValue([]);
    const result = await gateway.listOperationalData(actor, { role: 'SUPPLIER' });
    expect(mocks.queryContractEvents).toHaveBeenCalledTimes(3);
    expect(result.productBatches).toEqual([]);
    expect(result.transfers).toEqual([]);
  });

  it('filters indexed events before fetching records and skips unrelated chain records', async () => {
    const gateway = new BlockchainGatewayService(
      11_155_111,
      'http://127.0.0.1:1',
      address,
      address,
      address,
      address,
      address,
      address,
    );
    const getBatch = vi.fn(async () => ({
      supplier: actor,
      metadataHash: 'hash',
      encryptedCid: 'cid',
      credentialId: 'credential',
      totalQuantity: 10n,
      availableQuantity: 8n,
      unit: 'kg',
      producedAt: 1,
      expiresAt: 2,
      status: 1,
    }));
    const getProduct = vi.fn(async (batchId: string) => ({
      manufacturer: batchId === 'own-product' ? actor : other,
      metadataHash: 'hash',
      publicCid: 'cid',
      totalQuantity: 5n,
      unit: 'each',
      producedAt: 1,
      expiresAt: 2,
      status: 1,
    }));
    const getTransfer = vi.fn(async (transferId: string) => ({
      productBatchId: transferId === 'incoming' ? 'received-product' : 'foreign-product',
      sender: other,
      recipient: transferId === 'incoming' ? actor : other,
      quantity: 1n,
      shipmentHash: 'hash',
      shipmentCid: 'cid',
      dispatchedAt: 1,
      expectedAt: 2,
      status: 1,
      usable: 1n,
      damaged: 0n,
      rejected: 0n,
    }));
    const getRequest = vi.fn(async (requestId: string) => ({
      requester: requestId === 'requested' ? actor : other,
      supplier: requestId === 'supplied' ? actor : other,
      ingredientBatchId: 'own-ingredient',
      claimsHash: 'hash',
      challengeHash: 'challenge',
      requestCid: 'cid',
      presentationCid: '',
      presentationHash: '',
      status: 1,
      dueAt: 2,
      presentationExpiresAt: 0,
      updatedAt: 1,
    }));
    const ingredients = {
      filters: {
        IngredientBatchRegistered: (...args: unknown[]) => ({ args, kind: 'ingredient' }),
      },
      getBatch,
    };
    const products = {
      filters: { ProductCreated: (...args: unknown[]) => ({ args, kind: 'product' }) },
      getIngredientLinks: vi.fn(async () => []),
      getProduct,
    };
    const custody = {
      filters: { TransferCreated: (...args: unknown[]) => ({ args, kind: 'transfer' }) },
      getInventory: vi.fn(async () => ({ available: 1n, reserved: 0n, damaged: 0n, rejected: 0n })),
      getTransfer,
    };
    const evidence = {
      filters: { EvidenceRequested: (...args: unknown[]) => ({ args, kind: 'evidence' }) },
      getRequest,
    };
    Object.assign(gateway as unknown as Record<string, unknown>, {
      custody,
      evidence,
      ingredients,
      products,
    });
    mocks.queryContractEvents.mockImplementation(async (contract, filter) => {
      const value = filter as { args: unknown[]; kind: string };
      if (contract === ingredients) return [event({ batchId: 'own-ingredient' })];
      if (contract === products) return [event({ batchId: 'own-product' })];
      if (contract === custody)
        return [
          event({
            productBatchId: 'received-product',
            recipient: actor,
            sender: other,
            transferId: 'incoming',
          }),
          event({
            productBatchId: 'foreign-product',
            recipient: other,
            sender: other,
            transferId: 'foreign',
          }),
        ];
      return value?.args?.[1] || mocks.queryContractEvents.mock.calls.length === 4
        ? [event({ requestId: 'requested' })]
        : [event({ requestId: 'supplied' })];
    });

    const result = await gateway.listOperationalData(actor);

    expect(result.ingredientBatches.map((record) => record.batchId)).toEqual(['own-ingredient']);
    expect(result.productBatches.map((record) => record.batchId)).toEqual([
      'own-product',
      'received-product',
    ]);
    expect(result.transfers.map((record) => record.transferId)).toEqual(['incoming']);
    expect(result.evidenceRequests.map((record) => record.requestId)).toEqual([
      'requested',
      'supplied',
    ]);
    expect(getBatch).toHaveBeenCalledTimes(1);
    expect(getProduct).toHaveBeenCalledTimes(2);
    expect(getTransfer).toHaveBeenCalledTimes(1);
    expect(getRequest).toHaveBeenCalledTimes(2);
    expect(getTransfer).not.toHaveBeenCalledWith('foreign');
    expect(ingredients.filters.IngredientBatchRegistered(actor)).toEqual({
      args: [actor],
      kind: 'ingredient',
    });
    expect(mocks.queryContractEvents.mock.calls[0][1].args).toEqual([null, actor]);
    expect(mocks.queryContractEvents.mock.calls[1][1].args).toEqual([null, actor]);
  });

  it('deduplicates custody.getInventory calls across multiple transfers sharing a productBatchId', async () => {
    const gateway = new BlockchainGatewayService(
      11_155_111,
      'http://127.0.0.1:1',
      address,
      address,
      address,
      address,
      address,
      address,
    );
    const getInventory = vi.fn(async () => ({
      available: 5n,
      reserved: 0n,
      damaged: 0n,
      rejected: 0n,
    }));
    const custody = {
      filters: { TransferCreated: (...args: unknown[]) => ({ args, kind: 'transfer' }) },
      getInventory,
      getTransfer: vi.fn(async (transferId: string) => ({
        productBatchId: 'shared-product',
        sender: actor,
        recipient: other,
        quantity: 1n,
        shipmentHash: 'hash',
        shipmentCid: 'cid',
        dispatchedAt: 1,
        expectedAt: 2,
        status: 1,
        usable: 1n,
        damaged: 0n,
        rejected: 0n,
      })),
    };
    const products = {
      filters: { ProductCreated: (...args: unknown[]) => ({ args, kind: 'product' }) },
      getIngredientLinks: vi.fn(async () => []),
      getProduct: vi.fn(async () => ({
        manufacturer: actor,
        metadataHash: 'hash',
        publicCid: 'cid',
        totalQuantity: 5n,
        unit: 'each',
        producedAt: 1,
        expiresAt: 2,
        status: 1,
      })),
    };
    const empty = {
      filters: {
        IngredientBatchRegistered: (...args: unknown[]) => ({ args, kind: 'ingredient' }),
        EvidenceRequested: (...args: unknown[]) => ({ args, kind: 'evidence' }),
      },
    };
    Object.assign(gateway as unknown as Record<string, unknown>, {
      custody,
      evidence: empty,
      ingredients: empty,
      products,
    });
    mocks.queryContractEvents.mockImplementation(async (contract) =>
      contract === custody
        ? [
            event({
              productBatchId: 'shared-product',
              sender: actor,
              recipient: other,
              transferId: 't1',
            }),
            event({
              productBatchId: 'shared-product',
              sender: actor,
              recipient: other,
              transferId: 't2',
            }),
          ]
        : [],
    );

    const result = await gateway.listOperationalData(actor);

    expect(result.transfers).toHaveLength(2);
    expect(getInventory).toHaveBeenCalledTimes(1);
  });

  it('bounds concurrent reads across all four operational groups to OPERATIONAL_READ_CONCURRENCY', async () => {
    const previous = process.env.OPERATIONAL_READ_CONCURRENCY;
    process.env.OPERATIONAL_READ_CONCURRENCY = '2';
    try {
      const gateway = new BlockchainGatewayService(
        11_155_111,
        'http://127.0.0.1:1',
        address,
        address,
        address,
        address,
        address,
        address,
      );
      let active = 0;
      let maxActive = 0;
      const track = async <T>(value: T) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 15));
        active--;
        return value;
      };
      const ingredients = {
        filters: { IngredientBatchRegistered: (...args: unknown[]) => ({ args }) },
        getBatch: vi.fn(() =>
          track({
            supplier: actor,
            metadataHash: 'h',
            encryptedCid: 'c',
            credentialId: 'id',
            totalQuantity: 1n,
            availableQuantity: 1n,
            unit: 'kg',
            producedAt: 1,
            expiresAt: 2,
            status: 1,
          }),
        ),
      };
      const products = {
        filters: { ProductCreated: (...args: unknown[]) => ({ args }) },
        getProduct: vi.fn(() =>
          track({
            manufacturer: actor,
            metadataHash: 'h',
            publicCid: 'c',
            totalQuantity: 1n,
            unit: 'each',
            producedAt: 1,
            expiresAt: 2,
            status: 1,
          }),
        ),
        getIngredientLinks: vi.fn(async () => []),
      };
      const custody = {
        filters: { TransferCreated: (...args: unknown[]) => ({ args }) },
        getTransfer: vi.fn(() =>
          track({
            productBatchId: 'p1',
            sender: actor,
            recipient: other,
            quantity: 1n,
            shipmentHash: 'h',
            shipmentCid: 'c',
            dispatchedAt: 1,
            expectedAt: 2,
            status: 1,
            usable: 1n,
            damaged: 0n,
            rejected: 0n,
          }),
        ),
        getInventory: vi.fn(async () => ({
          available: 1n,
          reserved: 0n,
          damaged: 0n,
          rejected: 0n,
        })),
      };
      const evidence = {
        filters: { EvidenceRequested: (...args: unknown[]) => ({ args }) },
        getRequest: vi.fn(() =>
          track({
            requester: actor,
            supplier: other,
            ingredientBatchId: 'i1',
            claimsHash: 'h',
            challengeHash: 'ch',
            requestCid: 'c',
            presentationCid: '',
            presentationHash: '',
            status: 1,
            dueAt: 2,
            presentationExpiresAt: 0,
            updatedAt: 1,
          }),
        ),
      };
      Object.assign(gateway as unknown as Record<string, unknown>, {
        ingredients,
        products,
        custody,
        evidence,
      });
      mocks.queryContractEvents.mockImplementation(async (contract) => {
        if (contract === ingredients) return [event({ batchId: 'i1' }), event({ batchId: 'i2' })];
        if (contract === products) return [event({ batchId: 'p1' }), event({ batchId: 'p2' })];
        if (contract === custody)
          return [
            event({ productBatchId: 'p1', sender: actor, recipient: other, transferId: 't1' }),
          ];
        return [event({ requestId: 'r1' })];
      });
      await gateway.listOperationalData(actor);
      expect(maxActive).toBeLessThanOrEqual(2);
    } finally {
      if (previous === undefined) delete process.env.OPERATIONAL_READ_CONCURRENCY;
      else process.env.OPERATIONAL_READ_CONCURRENCY = previous;
    }
  });

  it('caches operational responses per wallet, invalidates on confirmed events and drops stale in-flight writes', async () => {
    let listener: ((u: any) => void) | undefined;
    mocks.onEventIndexUpdate.mockImplementation((fn: (u: any) => void) => {
      listener = fn;
      return () => undefined;
    });
    let version = 0;
    let finishInflight!: (v: any) => void;
    const listOperationalData = vi.fn(async (wallet: string) => {
      version++;
      if (version === 2) {
        return new Promise((resolve) => {
          finishInflight = resolve;
        });
      }
      return {
        ingredientBatches: [{ batchId: `b-${version}`, supplier: wallet }],
        productBatches: [],
        transfers: [],
        evidenceRequests: [],
      };
    });
    const controller = new BlockchainController(
      {
        chainId: 11155111,
        getRegistryReferences: () => ({
          stakeholderRegistry: address,
          credentialRegistry: address,
        }),
        listOperationalData,
      } as any,
      {
        getSession: vi.fn(async (cookie?: string) => ({
          authenticated: true,
          authorizationReady: true,
          address: cookie === 'b' ? other : actor,
          role: 'MANUFACTURER',
        })),
      } as any,
      'sid',
      {} as any,
      {} as any,
    );
    const call = async (cookie: string, refresh = false) => {
      let body: any;
      const res = { setHeader: vi.fn(), json: (d: any) => (body = d) } as any;
      await controller.listOperationalData(
        { cookies: { sid: cookie }, query: refresh ? { refresh: '1' } : {} } as any,
        res,
        vi.fn(),
      );
      return body;
    };

    const cold = await call('a');
    const warm = await call('a');
    expect(cold.ingredientBatches[0].batchId).toBe('b-1');
    expect(warm.ingredientBatches[0].batchId).toBe('b-1');
    expect(listOperationalData).toHaveBeenCalledTimes(1);

    // Wallet B is isolated.
    const inflightB = call('b');
    await new Promise((r) => setTimeout(r, 0));
    // Confirmed event arrives while B is in flight -> invalidates cache.
    listener?.({ key: 'k', kind: 'scan', block: 100, logs: [{}] });
    finishInflight({
      ingredientBatches: [{ batchId: 'stale-b', supplier: other }],
      productBatches: [],
      transfers: [],
      evidenceRequests: [],
    });
    await inflightB;
    // Next read for B must NOT receive stale-b from cache.
    const freshB = await call('b');
    expect(freshB.ingredientBatches[0].batchId).toBe('b-3');
    expect(listOperationalData).toHaveBeenCalledTimes(3);
  });
});
