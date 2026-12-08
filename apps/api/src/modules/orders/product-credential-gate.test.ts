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
  it('rejects the retired direct dispatch action at schema validation', async () => {
    const { orderActionSchema } = await import('./orders.schema.js');
    expect(orderActionSchema.safeParse({ operationId, ...dispatch }).success).toBe(false);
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

  it('refuses a new ingredient request that is not request-only', async () => {
    const code = 'INGREDIENT_REQUEST_ONLY_REQUIRED';
    const attempt = (state: string) => run(CompanyRole.MANUFACTURER, {}, state).prepare(request(1));
    expect(await attempt('ALLOWED')).toBe(code);
    expect(await attempt('OLD')).not.toBe(code);
  });
});
