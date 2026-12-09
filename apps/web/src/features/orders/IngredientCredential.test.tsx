// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getOrders: vi.fn(),
  prepareOrder: vi.fn(),
  orderIdentity: vi.fn(),
  prepareLogistics: vi.fn(),
}));
vi.mock('./orders.api', () => api);
vi.mock('../auth/auth.api', async (original) => ({
  ...(await original<typeof import('../auth/auth.api')>()),
  getMyCompanyIdentity: () => Promise.reject(new Error('No Company credential')),
}));
const submit = vi.hoisted(() => vi.fn());
vi.mock('../production-flow/production-flow.transaction', () => ({
  submitProductionTransaction: submit,
}));
const wallet = vi.hoisted(() => ({ canSendBatch: vi.fn(), sendPreparedBatch: vi.fn() }));
vi.mock('../blockchain/wallet-batch', () => wallet);
const provider = vi.hoisted(() => ({ current: undefined as object | undefined }));
vi.mock('../auth/metamask-connection', async (original) => ({
  ...(await original<typeof import('../auth/metamask-connection')>()),
  getConnectedWalletProvider: () => provider.current,
}));
import { OrdersPage } from './OrdersPage';

const actor = '0x1000000000000000000000000000000000000001';
const other = '0x2000000000000000000000000000000000000002';
const transaction = { chainId: 31337, to: actor, data: '0x01', value: '0x0' };

let server: any;
let posts: string[];
const detail = (extra: object = {}) => ({
  orderId: 'request',
  supported: true,
  model: 'batch-v1',
  status: 'REGISTERED',
  orderDead: false,
  revocationRequired: false,
  ingredientSourceValid: true,
  verification: {
    verified: true,
    checks: {
      hashMatches: true,
      credentialValid: true,
      signedClaimsValid: true,
      orderActive: true,
    },
  },
  ...extra,
});
const reply = (body: unknown) => ({ ok: true, json: async () => body });

function open(
  role: 'supplier' | 'manufacturer',
  decision: number,
  { order = {}, data = {} }: { order?: object; data?: object } = {},
) {
  const seller = role === 'supplier';
  api.getOrders.mockResolvedValue({
    actor,
    role: role.toUpperCase(),
    catalogue: [{ itemId: 'item', name: 'Cocoa', kind: 1, unit: 'g', batches: ['batch'] }],
    orders: [
      {
        orderId: 'request',
        itemId: 'item',
        seller: seller ? actor : other,
        buyer: seller ? other : actor,
        requested: '12',
        status: '1',
        expiresAt: '2000000000',
        isRequestOnly: true,
        decision: { status: decision },
        details: {},
        ...order,
      },
    ],
    shipments: [],
    locations: [],
    ...data,
  });
  render(
    <MemoryRouter>
      <OrdersPage role={role} mode="manage" initialOrderId="request" />
    </MemoryRouter>,
  );
}
const approve = async () => {
  const button = await screen.findByRole('button', { name: 'Approve' });
  await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
  fireEvent.click(button);
};
beforeEach(() => {
  vi.clearAllMocks();
  provider.current = undefined;
  submit.mockReset().mockResolvedValue({});
  api.prepareOrder.mockResolvedValue({ transaction });
  server = detail();
  posts = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === 'GET') return reply(server);
      posts.push(url.replace(/.*\/api\//, ''));
      throw new Error('Per-order credential writes are retired.');
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Ingredient Credential on the order detail', () => {
  it('approves once without issuing a credential or releasing delivery', async () => {
    open('supplier', 0);
    await approve();
    await waitFor(() => expect(api.getOrders).toHaveBeenCalledTimes(3));
    // The third call is the first (immediate) attempt of the default reconcile schedule.
    expect(api.getOrders.mock.calls[2]).toEqual([
      'order-detail',
      expect.objectContaining({ refresh: 'sync' }),
    ]);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(api.prepareLogistics).not.toHaveBeenCalled();
    expect(posts).toEqual([]);
    expect(screen.queryByRole('region', { name: 'Ingredient credential' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Register|Revoke|Replace/ })).toBeNull();
  });

  it('does not batch approval with delivery or credential writes even on a batch-capable wallet', async () => {
    provider.current = {};
    wallet.canSendBatch.mockResolvedValue(true);
    api.prepareOrder.mockResolvedValue({ transaction, releaseTransaction: transaction });
    api.prepareLogistics.mockResolvedValueOnce({ transaction });
    open('supplier', 0, {
      order: { custodyOrder: { arranged: false, dispatched: '0', received: '0' } },
      data: { shipmentReviewSupported: true },
    });
    await approve();
    await waitFor(() => expect(api.getOrders).toHaveBeenCalledTimes(3));
    // The third call is the first (immediate) attempt of the default reconcile schedule.
    expect(api.getOrders.mock.calls[2]).toEqual([
      'order-detail',
      expect.objectContaining({ refresh: 'sync' }),
    ]);
    expect(api.prepareOrder.mock.calls[0][0]).not.toHaveProperty('withRelease');
    expect(wallet.sendPreparedBatch).not.toHaveBeenCalled();
    expect(api.prepareLogistics).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(posts).toEqual([]);
  });

  it('shows the row status in the order list', async () => {
    api.getOrders.mockResolvedValue({
      actor,
      role: 'SUPPLIER',
      catalogue: [{ itemId: 'item', name: 'Cocoa', kind: 1, unit: 'g' }],
      orders: [
        {
          orderId: 'request',
          itemId: 'item',
          seller: actor,
          buyer: other,
          requested: '12',
          status: '1',
          expiresAt: '2000000000',
          decision: { status: 1 },
          ingredientCredential: { status: 'PENDING' },
        },
      ],
      shipments: [],
      locations: [],
    });
    render(
      <MemoryRouter>
        <OrdersPage role="supplier" mode="manage" />
      </MemoryRouter>,
    );
    expect((await screen.findAllByText('Credential: registration pending')).length).toBeGreaterThan(
      0,
    );
  });
});
