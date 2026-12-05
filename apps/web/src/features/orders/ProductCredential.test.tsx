// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  getMyCompanyIdentity: () => Promise.reject(new Error('No Company Role VC')),
}));
const submit = vi.hoisted(() => vi.fn());
// The real completePreparedWorkflow calls the module-local submit, so the stand-in repeats its steps.
vi.mock('../production-flow/production-flow.transaction', () => ({
  submitProductionTransaction: submit,
  completePreparedWorkflow: async (prepare: () => Promise<any>) => {
    const first = await prepare();
    if (first.state === 'COMPLETE') return first;
    await submit(first.transaction, first.actorWallet);
    const confirmed = await prepare();
    if (confirmed.state !== 'COMPLETE')
      throw Object.assign(new Error('Confirmed; do not submit again.'), {
        confirmationSucceeded: true,
      });
    return confirmed;
  },
}));
vi.mock('./ProductDeliveryPanel', () => ({ ProductDeliveryPanel: () => null }));
vi.mock('../auth/metamask-connection', async (original) => ({
  ...(await original<typeof import('../auth/metamask-connection')>()),
  getConnectedWalletProvider: () => undefined,
}));
import { OrdersPage } from './OrdersPage';
import { ProductCredentialPanel } from './ProductCredentialPanel';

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
  verification: null,
  ...extra,
});
const reply = (body: unknown) => ({ ok: true, json: async () => body });

function open(role: 'manufacturer' | 'retailer', decision: number) {
  const seller = role === 'manufacturer';
  api.getOrders.mockResolvedValue({
    actor,
    role: role.toUpperCase(),
    catalogue: [{ itemId: 'item', name: 'Chocolate', kind: 2, unit: 'each', batches: ['batch'] }],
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
      },
    ],
    shipments: [],
    locations: [],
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

beforeEach(() => {
  vi.clearAllMocks();
  submit.mockResolvedValue({});
  api.prepareOrder.mockResolvedValue({ transaction });
  server = detail();
  registered = false;
  posts = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === 'GET') return reply(server);
      posts.push(url.replace(/.*product-credentials\/request/, ''));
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
/** The nth wallet request mines and the server then reports the new state. */
const mine = (next: object) => async () => {
  registered = true;
  server = detail(next);
};

describe('Product Credential on the order detail', () => {
  it('issues the credential after the approval is confirmed', async () => {
    submit.mockResolvedValueOnce({}).mockImplementationOnce(mine({ status: 'REGISTERED' }));
    open('manufacturer', 0);
    await approve();
    await screen.findByRole('button', { name: 'Register Product Credential' });
    expect(submit).toHaveBeenCalledTimes(1); // Approval alone must not open a second wallet prompt.
    fireEvent.click(await screen.findByRole('button', { name: 'Register Product Credential' }));
    expect(await screen.findByText('Registered')).toBeTruthy();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(posts).toEqual(['/prepare', '/prepare']);
    expect(screen.queryByRole('button', { name: /registration|Register/ })).toBeNull();
  });

  it('keeps a rejected prompt retryable without repeating the approval', async () => {
    submit
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('The MetaMask request was cancelled.'))
      .mockImplementationOnce(mine({ status: 'REGISTERED' }));
    open('manufacturer', 0);
    await approve();
    fireEvent.click(await screen.findByRole('button', { name: 'Register Product Credential' }));
    await screen.findByText('The MetaMask request was cancelled.');
    expect(api.prepareOrder).toHaveBeenCalledTimes(1);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry registration' }));
    expect(await screen.findByText('Registered')).toBeTruthy();
    expect(api.prepareOrder).toHaveBeenCalledTimes(1);
  });

  it('offers retry for a pending credential after a reload, without opening a prompt itself', async () => {
    server = detail({ status: 'PENDING' });
    open('manufacturer', 1);
    expect(await screen.findByRole('button', { name: 'Retry registration' })).toBeTruthy();
    expect(submit).not.toHaveBeenCalled();
    expect(posts).toEqual([]);
  });
  it('shows signed evidence purpose, issuer, holder, expiry and quality provenance without implying receipt', async () => {
    server = detail({
      status: 'REGISTERED',
      credentialId: 'vc',
      validUntil: 1_900_000_000,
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
        claims: {
          productName: 'Signed chocolate',
          quantity: '12',
          unit: 'each',
          quality: { status: 'tested' },
        },
      },
    });
    open('manufacturer', 1);
    await screen.findByText('Signed chocolate');
    expect(screen.getByText(/does not move stock or confirm delivery/)).toBeTruthy();
    expect(screen.getByText(/not independent certification/)).toBeTruthy();
    expect(screen.getByText('Issuer')).toBeTruthy();
    expect(screen.getByText('Holder')).toBeTruthy();
    expect(screen.getByText('Valid until')).toBeTruthy();
    expect(screen.getByText(/Credential registered/)).toBeTruthy();
    expect(submit).not.toHaveBeenCalled();
  });
  it('never presents an expired credential as verified even while its registration remains', async () => {
    server = detail({
      status: 'REGISTERED',
      credentialId: 'vc',
      expired: true,
      validUntil: 1_000_000_000,
      verification: { verified: true, checks: {} },
    });
    open('retailer', 1);
    expect(await screen.findByText('Expired')).toBeTruthy();
    expect(screen.queryByText('Verified')).toBeNull();
    expect(screen.getByText(/Credential registered/)).toBeTruthy();
  });
  it('shows an unavailable verification with retry instead of labelling a refresh outage as failed evidence', async () => {
    server = detail({
      status: 'REGISTERED',
      credentialId: 'vc',
      verification: { verified: true, checks: {} },
    });
    const props = { orderId: 'request', actor, seller: false, busy: false };
    const view = render(<ProductCredentialPanel {...props} revision={1} />);
    await screen.findByText('Verified');
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      json: async () => ({
        error: { code: 'SERVICE_UNAVAILABLE', message: 'Verification temporarily unavailable.' },
      }),
    } as Response);
    view.rerender(<ProductCredentialPanel {...props} revision={2} />);
    await screen.findByText('Verification unavailable');
    expect(screen.queryByText('Checks failed')).toBeNull();
    expect(screen.getByRole('button', { name: 'Refresh verification' })).toBeTruthy();
    expect(submit).not.toHaveBeenCalled();
  });

  it('shows unavailable Product credential and requests nothing on an older deployment', async () => {
    server = detail({ supported: false });
    open('manufacturer', 0);
    await approve();
    await waitFor(() => expect(api.getOrders).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/Decision recorded/)).toBeTruthy();
    const section = await screen.findByRole('region', { name: 'Product credential' });
    expect(within(section).getByText('Unavailable')).toBeTruthy();
    expect(
      within(section).getByText('Product credential is unavailable on this contract deployment.'),
    ).toBeTruthy();
    expect(posts).toEqual([]);
  });

  it('revokes the credential of a dead order after confirmation', async () => {
    server = detail({ status: 'REGISTERED', orderDead: true, revocationRequired: true });
    submit.mockImplementationOnce(mine({ status: 'REVOKED', orderDead: true }));
    open('manufacturer', 1);
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke Product Credential' }));
    expect(submit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke with MetaMask' }));
    expect(await screen.findByText('Revoked')).toBeTruthy();
    expect(posts).toEqual(['/revoke/prepare', '/revoke/prepare']);
  });

  it('lets only the Manufacturer replace a revoked credential', async () => {
    server = detail({ status: 'REVOKED', replacementAvailable: true });
    submit.mockImplementationOnce(mine({ status: 'REGISTERED' }));
    open('manufacturer', 1);
    fireEvent.click(await screen.findByRole('button', { name: 'Issue replacement' }));
    expect(await screen.findByText('Registered')).toBeTruthy();
    expect(posts).toEqual(['/prepare', '/prepare']);
  });

  it('never shows a revoked credential as verified, and shows product state separately', async () => {
    server = detail({
      status: 'REVOKED',
      replacementAvailable: true,
      productStatus: 'RECALLED',
      productTransferable: false,
      verification: {
        verified: true,
        checks: {
          hashMatches: true,
          credentialValid: true,
          signedClaimsValid: true,
          orderActive: true,
        },
      },
    });
    open('retailer', 1);
    expect(await screen.findByText('Product recalled')).toBeTruthy();
    expect(screen.getByText('This product is not active.')).toBeTruthy();
    expect(screen.getByText('This product cannot currently be transferred.')).toBeTruthy();
    expect(screen.queryByText('Verified')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Issue replacement' })).toBeNull();
  });

  it('offers the Manufacturer no issuance for a non-transferable product', async () => {
    server = detail({ productStatus: 'RECALLED', productTransferable: false });
    open('manufacturer', 1);
    expect(await screen.findByText('Product recalled')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Register|Retry|replacement/ })).toBeNull();
  });

  it('shows the row status in the order list without reading the detail', async () => {
    api.getOrders.mockResolvedValue({
      actor,
      role: 'RETAILER',
      catalogue: [{ itemId: 'item', name: 'Chocolate', kind: 2, unit: 'each' }],
      orders: [
        {
          orderId: 'request',
          itemId: 'item',
          seller: other,
          buyer: actor,
          requested: '12',
          status: '1',
          expiresAt: '2000000000',
          decision: { status: 1 },
          productCredential: { status: 'SUSPENDED' },
        },
      ],
      shipments: [],
      locations: [],
    });
    render(
      <MemoryRouter>
        <OrdersPage role="retailer" mode="manage" />
      </MemoryRouter>,
    );
    expect((await screen.findAllByText('Credential: suspended')).length).toBeGreaterThan(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('shows the server message when issuance is refused', async () => {
    server = detail({ status: 'NOT_ISSUED' });
    vi.mocked(fetch).mockImplementation(async (_url, init) =>
      init?.method === 'GET'
        ? (reply(server) as Response)
        : ({
            ok: false,
            json: async () => ({
              error: { code: 'PRODUCT_NOT_TRANSFERABLE', message: 'This product is recalled.' },
            }),
          } as Response),
    );
    open('manufacturer', 1);
    fireEvent.click(await screen.findByRole('button', { name: 'Register Product Credential' }));
    expect(await screen.findByText('This product is recalled.')).toBeTruthy();
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([
    ['SUSPENDED', 'Suspended'],
    ['SOMETHING_NEW', 'Status unavailable'],
  ])('offers no action for status %s', async (status, label) => {
    server = detail({ status, orderDead: true, revocationRequired: true });
    open('manufacturer', 1);
    expect(await screen.findByText(label)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Register|Retry|Revoke/ })).toBeNull();
  });

  it.each([
    [true, 'Verified'],
    [false, 'Checks failed'],
  ])('shows the Retailer the checks and claims when verified is %s', async (verified, badge) => {
    server = detail({
      status: 'REGISTERED',
      verification: {
        verified,
        checks: {
          hashMatches: true,
          credentialValid: verified,
          signedClaimsValid: true,
          orderActive: true,
        },
      },
      credential: {
        sdJwt: 'secret.sd.jwt~',
        claims: { productName: 'Dark bar', quantity: '10', unit: 'each' },
      },
    });
    open('retailer', 1);
    expect(
      await screen.findByText(verified ? /Verification passed/ : /Credential checks did not pass/),
    ).toBeTruthy();
    fireEvent.click(screen.getByText('View credential'));
    expect(screen.getByText('View credential').closest('details')?.open).toBe(true);
    expect(screen.getByText('Dark bar')).toBeTruthy();
    expect(screen.getByText('10 each')).toBeTruthy();
    expect(screen.getByText('The on-chain credential is currently valid')).toBeTruthy();
    expect(screen.getAllByText('Passed')).toHaveLength(verified ? 4 : 3);
    expect(document.body.textContent).not.toContain('secret.sd.jwt');
    if (!verified) expect(screen.queryByText('Verified')).toBeNull();
    expect(screen.queryByRole('button', { name: /Register|Revoke/ })).toBeNull();
  });

  // Last: the mined marker lives as long as the module.
  it('never offers a mined registration for signing again while the API lags', async () => {
    open('manufacturer', 0);
    await approve();
    fireEvent.click(await screen.findByRole('button', { name: 'Register Product Credential' }));
    expect(await screen.findByRole('button', { name: 'Refresh status' })).toBeTruthy();
    const next = screen.getByRole('region', { name: 'Next action' });
    expect(
      await within(next).findByText(/Credential transaction confirmed. Updating records/),
    ).toBeTruthy();
    expect(within(next).getByRole('button', { name: 'Refresh status' })).toBeTruthy();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: /registration|Register Product/ })).toBeNull();
  });
});

it('shows the Product credential section for a rejected Retailer product order and notes disclosure permissions when attached', async () => {
  server = detail({
    model: 'batch-v1',
    status: 'REGISTERED',
    attached: true,
    readOnly: true,
    orderedQuantity: '10',
    validUntil: Math.floor(Date.now() / 1000) + 86_400,
    credential: {
      claims: {
        totalRegisteredQuantity: '100',
        unit: 'kg',
      },
    },
    verification: { verified: true, checks: { issuerSignature: true } },
  });
  open('retailer', 2);
  expect(
    await screen.findByText(
      'Attached to this order. Private batch details remain subject to disclosure permissions.',
      {},
      { timeout: 4000 },
    ),
  ).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Product credential' })).toBeTruthy();
});

it('explains a blocked replacement and shows no claims or checks for a revoked credential', async () => {
  server = detail({
    status: 'REVOKED',
    credentialId: 'credential',
    replacementBlockedReason: 'ADMINISTRATOR_REVOKED',
    verification: { verified: false, checks: {} },
  });
  open('retailer', 1);
  expect(await screen.findByText(/administrator revoked this credential/)).toBeTruthy();
  expect(screen.queryByText('Checks failed')).toBeNull();
  expect(screen.queryByText('Issuer DID')).toBeNull();
});
