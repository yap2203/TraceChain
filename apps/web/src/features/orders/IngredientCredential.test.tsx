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
const submit = vi.hoisted(() => vi.fn());
vi.mock('../production-flow/production-flow.transaction', () => ({
  submitProductionTransaction: submit,
  completePreparedWorkflow: async (prepare: () => Promise<any>) => {
    const first = await prepare();
    if (first.state === 'COMPLETE') return first;
    await submit(first.transaction, first.actorWallet);
    return prepare();
  },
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
let registered: boolean;
let posts: string[];
const detail = (extra: object = {}) => ({
  orderId: 'request',
  supported: true,
  status: 'NOT_ISSUED',
  orderDead: false,
  revocationRequired: false,
  ingredientSourceValid: true,
  verification: null,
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
  fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm approval' }));
};
/** The next wallet request mines and the server then reports the new state. */
const mine = (next: object) => async () => {
  registered = true;
  server = detail(next);
};

beforeEach(() => {
  vi.clearAllMocks();
  provider.current = undefined;
  submit.mockReset().mockResolvedValue({});
  api.prepareOrder.mockResolvedValue({ transaction });
  server = detail();
  registered = false;
  posts = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === 'GET') return reply(server);
      posts.push(url.replace(/.*\/api\//, ''));
      const revoking = url.includes('revoke');
      if (!registered)
        return reply({
          state: revoking ? 'REVOCATION_REQUIRED' : 'REGISTRATION_REQUIRED',
          transaction,
        });
      return reply({ state: revoking ? 'REVOKED' : 'REGISTERED' });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const prepare = 'ingredient-credentials/request/prepare';

describe('Ingredient Credential on the order detail', () => {
  it('issues the credential after the approval is confirmed', async () => {
    submit.mockResolvedValueOnce({}).mockImplementationOnce(mine({ status: 'REGISTERED' }));
    open('supplier', 0);
    await approve();
    expect(await screen.findByText('Registered')).toBeTruthy();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(posts).toEqual([prepare, prepare]);
  });

  it('issues after a wallet batch that approves and releases the delivery', async () => {
    provider.current = {};
    wallet.canSendBatch.mockResolvedValue(true);
    wallet.sendPreparedBatch.mockResolvedValue('confirmed');
    api.prepareOrder.mockResolvedValue({ transaction, releaseTransaction: transaction });
    submit.mockImplementationOnce(mine({ status: 'REGISTERED' }));
    open('supplier', 0, {
      order: { custodyOrder: { arranged: false, dispatched: '0', received: '0' } },
      data: { shipmentReviewSupported: true },
    });
    await approve();
    expect(await screen.findByText('Registered')).toBeTruthy();
    expect(api.prepareOrder).toHaveBeenCalledWith(expect.objectContaining({ withRelease: true }));
    expect(wallet.sendPreparedBatch).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(posts).toEqual([prepare, prepare]);
  });

  it('keeps the approval successful and retryable when the second prompt is rejected', async () => {
    submit
      .mockResolvedValueOnce({})
      .mockImplementationOnce(async () => {
        server = detail({ status: 'PENDING' });
        throw new Error('The MetaMask request was cancelled.');
      })
      .mockImplementationOnce(mine({ status: 'REGISTERED' }));
    open('supplier', 0);
    await approve();
    expect(await screen.findByText(/do not approve again/)).toBeTruthy();
    expect(screen.getAllByText(/Decision recorded/).length).toBeGreaterThan(0);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry registration' }));
    expect(await screen.findByText('Registered')).toBeTruthy();
    expect(api.prepareOrder).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByText(/do not approve again/)).toBeNull());
  });

  it('offers Retry when the ingredient details cannot be retrieved', async () => {
    vi.mocked(fetch).mockImplementation(async (_url, init) =>
      init?.method === 'GET'
        ? (reply(server) as Response)
        : ({
            ok: false,
            json: async () => ({
              error: { code: 'INGREDIENT_METADATA_UNAVAILABLE', message: 'Details unavailable.' },
            }),
          } as Response),
    );
    open('supplier', 0);
    await approve();
    expect(await screen.findByRole('button', { name: 'Retry registration' })).toBeTruthy();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('shows and requests nothing when unsupported', async () => {
    server = detail({ supported: false });
    open('supplier', 0);
    await approve();
    await waitFor(() => expect(api.getOrders).toHaveBeenCalledTimes(2));
    expect((await screen.findAllByText(/Decision recorded/)).length).toBeGreaterThan(0);
    expect(screen.queryByRole('region', { name: 'Ingredient Credential' })).toBeNull();
    expect(posts).toEqual([]);
  });

  it('lets the Supplier revoke the credential of a dead order', async () => {
    server = detail({ status: 'REGISTERED', orderDead: true, revocationRequired: true });
    submit.mockImplementationOnce(mine({ status: 'REVOKED', orderDead: true }));
    open('supplier', 1);
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke Ingredient Credential' }));
    fireEvent.click(screen.getByRole('button', { name: 'Revoke with MetaMask' }));
    expect(await screen.findByText('Revoked')).toBeTruthy();
    expect(screen.queryByText(/Pickup is blocked/)).toBeNull();
    expect(posts[0]).toBe('ingredient-credentials/request/revoke/prepare');
  });

  it('lets the Supplier replace a revoked credential and says pickup is blocked', async () => {
    server = detail({ status: 'REVOKED', replacementAvailable: true });
    submit.mockImplementationOnce(mine({ status: 'REGISTERED' }));
    open('supplier', 1);
    expect(await screen.findByText(/Pickup is blocked/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Issue replacement' }));
    expect(await screen.findByText('Registered')).toBeTruthy();
  });

  it('shows the Manufacturer a blocked pickup once, with no action', async () => {
    server = detail({ status: 'PENDING' });
    open('manufacturer', 1);
    expect(await screen.findByText(/Waiting for Supplier to register/)).toBeTruthy();
    expect(screen.getAllByRole('region', { name: 'Ingredient Credential' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /Register|Retry|Revoke/ })).toBeNull();
  });

  it('shows the Manufacturer the checks and claims', async () => {
    server = detail({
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
      credential: {
        sdJwt: 'secret.sd.jwt~',
        claims: { ingredientName: 'Cocoa mass', allocatedQuantity: '12', unit: 'g' },
      },
    });
    open('manufacturer', 1);
    expect(
      await screen.findByText('Verification passed. Evidence only; receipt is separate.'),
    ).toBeTruthy();
    const toggle = screen.getByText('View credential details');
    expect(toggle.closest('details')?.open).toBe(false);
    fireEvent.click(toggle);
    expect(screen.getByText('Cocoa mass')).toBeTruthy();
    expect(screen.getAllByText('12 g').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Passed')).toHaveLength(4);
    expect(document.body.textContent).not.toContain('secret.sd.jwt');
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
