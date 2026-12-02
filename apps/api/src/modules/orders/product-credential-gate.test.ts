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
