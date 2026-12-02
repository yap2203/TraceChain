import { id, ZeroAddress } from 'ethers';
import { CompanyRole } from '@tracechain/shared';
import { describe, expect, it } from 'vitest';

import { OrdersService } from './orders.service.js';

const actor = '0x2000000000000000000000000000000000000002';
const operationId = '00000000-0000-4000-8000-000000000001';

function setup(role: CompanyRole, kind: number, supported: boolean) {
  const gateway = {
    chainId: 31337,
    address: ZeroAddress,
    read: async (_contract: string, method: string) => {
      if (method === 'getOrder')
        return {
          seller: actor,
          itemId: id('item'),
          status: '1',
          allocated: '10',
          dispatched: '0',
          expiresAt: '4000000000',
        };
      if (method === 'getItem') return { kind: String(kind) };
      throw new Error(`past the gate: ${method}`);
    },
  };
  const service = new OrdersService(
    {
      getSession: async () => ({
        authenticated: true,
        authorizationReady: true,
        address: actor,
        role,
      }),
    } as any,
    gateway as any,
    {} as any,
    {} as any,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { supported: async () => supported } as any,
  );
  const run = (input: Record<string, unknown>) =>
    service.prepare('session', { operationId, ...input } as any).then(
      () => 'prepared',
      (error: { code?: string; message: string }) => error.code ?? error.message,
    );
  return run;
}

const request = (kind: number) => ({
  action: 'request',
  kind,
  itemId: id('item'),
  quantity: '1',
  location: undefined,
});
const dispatch = { action: 'dispatch', orderId: id('order'), quantity: '10', occurredAt: 1 };

describe('Product orders on a deployment with Product Credentials', () => {
  it('refuses a product request that is not request-only', async () => {
    const code = 'PRODUCT_REQUEST_ONLY_REQUIRED';
    expect(await setup(CompanyRole.RETAILER, 2, true)(request(2))).toBe(code);
    expect(await setup(CompanyRole.RETAILER, 2, false)(request(2))).toContain('past the gate');
    expect(await setup(CompanyRole.MANUFACTURER, 1, true)(request(1))).toContain('past the gate');
  });
  it('refuses the older product dispatch and leaves ingredients and old suites alone', async () => {
    const code = 'PRODUCT_ORDER_DISPATCH_UNSUPPORTED';
    expect(await setup(CompanyRole.MANUFACTURER, 2, true)(dispatch)).toBe(code);
    expect(await setup(CompanyRole.MANUFACTURER, 2, false)(dispatch)).toContain('past the gate');
    expect(await setup(CompanyRole.SUPPLIER, 1, true)(dispatch)).toContain('past the gate');
  });
});

describe('Approved receipt without delivery', () => {
  // SupplyChainOrders.confirmApprovedIngredientReceipt also requires item kind 1 and a Manufacturer.
  it.each([
    [CompanyRole.RETAILER, 'NOT_FOUND'],
    [CompanyRole.MANUFACTURER, 'RECEIPT_NOT_AVAILABLE'],
  ])('never credits an approved product order (%s)', async (role, code) => {
    const reads: Record<string, unknown> = {
      approvedReceiptPolicy: 1,
      getOrder: {
        buyer: actor,
        seller: actor,
        itemId: id('item'),
        status: '1',
        expiresAt: '4000000000',
      },
      requestDecision: { status: 1 },
      getItem: { kind: '2' },
      ingredientDeliveryPolicy: 1,
      get: { stage: 0 },
      requestOnly: true,
    };
    const service = new OrdersService(
      {
        getSession: async () => ({
          authenticated: true,
          authorizationReady: true,
          address: actor,
          role,
        }),
      } as any,
      {
        chainId: 31337,
        address: ZeroAddress,
        read: async (_contract: string, method: string) => reads[method],
      } as any,
      {} as any,
      {} as any,
    );
    await expect(
      service.prepare('session', {
        operationId,
        action: 'approved-receipt',
        orderId: id('order'),
        quantity: '1',
        location: id('here'),
        occurredAt: 1,
      } as any),
    ).rejects.toMatchObject({ code });
  });
});

describe('Ingredient goods wait for the per-order credential', () => {
  function run(role: CompanyRole, reads: Record<string, unknown>, state: string) {
    const service = new OrdersService(
      {
        getSession: async () => ({
          authenticated: true,
          authorizationReady: true,
          address: actor,
          role,
        }),
      } as any,
      {
        chainId: 31337,
        address: ZeroAddress,
        read: async (_contract: string, method: string) => {
          if (method in reads) return reads[method];
          throw new Error(`past the gate: ${method}`);
        },
      } as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { supported: async () => state !== 'OLD', dispatchState: async () => state } as any,
    );
    const result = (promise: Promise<unknown>) =>
      promise.then(
        () => 'prepared',
        (error: { code?: string; message: string }) => error.code ?? error.message,
      );
    return {
      prepare: (input: object) =>
        result(service.prepare('session', { operationId, ...input } as any)),
      logistics: (input: object) =>
        result(service.prepareLogistics('session', { operationId, ...input } as any)),
    };
  }
  const order = {
    seller: actor,
    buyer: actor,
    itemId: id('item'),
    status: '1',
    allocated: '10',
    dispatched: '0',
    requested: '10',
    expiresAt: '4000000000',
  };
  const gate = 'INGREDIENT_CREDENTIAL_REQUIRED';
  // 'ALLOWED' is also what an older deployment reports.
  const check = async (attempt: (state: string) => Promise<string>) => {
    for (const state of ['REQUIRED', 'SUSPENDED', 'ADMINISTRATOR_REVOKED'])
      expect(await attempt(state)).toBe(gate);
    expect(await attempt('ALLOWED')).not.toBe(gate);
  };

  it('gates the warehouse order dispatch', () =>
    check((state) =>
      run(
        CompanyRole.DISTRIBUTOR,
        {
          custodyPolicy: 1,
          getOrder: order,
          custodyOrders: { positionId: id('p') },
          getPosition: { position: { distributor: actor } },
        },
        state,
      ).logistics({
        action: 'order-dispatch',
        orderId: id('order'),
        quantity: '1',
        occurredAt: 1,
        expectedAt: 2,
      }),
    ));

  it('gates receipt of an approved request that has no delivery', () =>
    check((state) =>
      run(
        CompanyRole.MANUFACTURER,
        {
          approvedReceiptPolicy: 1,
          getOrder: order,
          requestDecision: { status: 1, recordedAt: 0 },
          getItem: { kind: '1' },
          ingredientDeliveryPolicy: 1,
          get: { stage: 0 },
          requestOnly: true,
          approvedReceivedQuantity: '0',
          locationOwner: actor,
          requestedBatch: id('batch'),
          getBatch: { supplier: actor, availableQuantity: '10' },
          isUsable: true,
        },
        state,
      ).prepare({
        action: 'approved-receipt',
        orderId: id('order'),
        quantity: '1',
        location: id('here'),
        occurredAt: 1,
      }),
    ));

  it('refuses a new ingredient request that is not request-only', async () => {
    const code = 'INGREDIENT_REQUEST_ONLY_REQUIRED';
    const attempt = (state: string) => run(CompanyRole.MANUFACTURER, {}, state).prepare(request(1));
    expect(await attempt('ALLOWED')).toBe(code);
    expect(await attempt('OLD')).not.toBe(code);
  });
});
