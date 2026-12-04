// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
const mock = vi.hoisted(() => ({
  get: vi.fn(),
  prepare: vi.fn(),
  logistics: vi.fn(),
  credential: vi.fn(),
  register: vi.fn(),
  submit: vi.fn(),
}));
vi.mock('./orders.api', () => ({
  getOrders: mock.get,
  prepareOrder: mock.prepare,
  prepareLogistics: mock.logistics,
  orderIdentity: vi.fn(),
  invalidateOrderCaches: vi.fn(),
}));
vi.mock('./product-credential.api', () => ({
  getProductCredential: mock.credential,
  registerProductCredential: mock.register,
  revokeProductCredential: vi.fn(),
  awaitingConfirmation: () => false,
}));
vi.mock('./ingredient-credential.api', () => ({
  getIngredientCredential: mock.credential,
  registerIngredientCredential: mock.register,
  revokeIngredientCredential: vi.fn(),
  awaitingIngredientConfirmation: () => false,
}));
vi.mock('./ProductAccessGrant', () => ({
  ProductAccessGrant: () => null,
  SharedProductDetails: () => null,
}));
vi.mock('../production-flow/production-flow.transaction', () => ({
  submitProductionTransaction: mock.submit,
}));
import { OrdersPage } from './OrdersPage';
import { ProductCredentialPanel } from './ProductCredentialPanel';
const actor = '0x1000000000000000000000000000000000000001',
  buyer = '0x2000000000000000000000000000000000000002';
const base = {
  orderId: 'request',
  model: 'batch-v1',
  supported: true,
  status: 'REGISTERED',
  attached: false,
  expired: false,
  orderDead: false,
  revocationRequired: false,
  credentialId: 'batch-vc',
  issuerWallet: actor,
  orderedQuantity: '2',
  validUntil: 2_000_000_000,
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
      name: 'Chocolate',
      ingredientName: 'Cocoa',
      batchReference: 'BATCH-1',
      totalRegisteredQuantity: '123',
      unit: 'each',
    },
  },
};
beforeEach(() => {
  vi.clearAllMocks();
  mock.credential.mockResolvedValue(base);
  mock.submit.mockResolvedValue({});
});
afterEach(cleanup);
it.each([
  ['manufacturer', 2],
  ['supplier', 1],
] as const)(
  'previews existing evidence before %s approval and never issues or releases another transaction',
  async (role, kind) => {
    let approved = false;
    mock.get.mockImplementation(async () => ({
      actor,
      role: role.toUpperCase(),
      catalogue: [{ itemId: 'item', name: 'Batch', kind, unit: 'each', batches: ['batch'] }],
      orders: [
        {
          orderId: 'request',
          seller: actor,
          buyer,
          itemId: 'item',
          requested: '2',
          status: '1',
          expiresAt: 2_000_000_000,
          isRequestOnly: true,
          decision: { status: approved ? 1 : 0 },
          details: {},
        },
      ],
      locations: [],
      shipments: [],
      logistics: { shipments: [] },
      productDeliverySupported: kind === 2,
      companies: [],
    }));
    mock.prepare.mockImplementation(async () => {
      approved = true;
      mock.credential.mockResolvedValue({ ...base, attached: true });
      return { transaction: { chainId: 31337, to: actor, data: '0x01', value: '0x0' } };
    });
    render(
      <MemoryRouter>
        <OrdersPage role={role} mode="manage" initialOrderId="request" />
      </MemoryRouter>,
    );
    const approve = await screen.findByRole('button', { name: 'Approve and attach VC' });
    expect(screen.getByRole('region', { name: 'Batch credential' })).toBeTruthy();
    expect(screen.getByText('Total batch quantity')).toBeTruthy();
    fireEvent.click(approve);
    expect(mock.prepare).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    fireEvent.click(
      Array.from(dialog.querySelectorAll('button')).find(
        (b) => b.textContent === 'Approve and attach VC',
      )!,
    );
    await waitFor(() => expect(mock.submit).toHaveBeenCalledTimes(1));
    expect(mock.prepare).toHaveBeenCalledTimes(1);
    expect(mock.prepare.mock.calls[0][0]).not.toHaveProperty('withRelease');
    expect(mock.logistics).not.toHaveBeenCalled();
    expect(mock.register).not.toHaveBeenCalled();
  },
);
it('keeps signed batch quantity distinct from purchased quantity and hides detailed claims initially', async () => {
  render(
    <ProductCredentialPanel
      orderId="request"
      actor={buyer}
      seller={false}
      revision={1}
      busy={false}
      compact
    />,
  );
  await screen.findByText('Total batch quantity');
  expect(screen.getByText('123 each')).toBeTruthy();
  expect(screen.getByText('2 each')).toBeTruthy();
  const details = screen.getByText('View credential details').closest('details');
  expect(details?.open).toBe(false);
  expect(screen.queryByRole('button', { name: /Register|Issue replacement|Revoke/ })).toBeNull();
});
it('does not retain a passed badge when background verification fails', async () => {
  const view = render(
    <ProductCredentialPanel
      orderId="request"
      actor={buyer}
      seller={false}
      revision={1}
      busy={false}
      compact
    />,
  );
  await screen.findByText('Verification passed');
  mock.credential.mockRejectedValue(new Error('Evidence service unavailable'));
  view.rerender(
    <ProductCredentialPanel
      orderId="request"
      actor={buyer}
      seller={false}
      revision={2}
      busy={false}
      compact
    />,
  );
  await screen.findByText('Verification unavailable');
  expect(screen.queryByText('Verification passed')).toBeNull();
  expect(screen.getAllByText('Chocolate').length).toBeGreaterThan(0);
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
});
