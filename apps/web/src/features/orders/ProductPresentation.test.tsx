// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  material: vi.fn(),
  present: vi.fn(),
  verify: vi.fn(),
  sign: vi.fn(),
  submit: vi.fn(),
}));
vi.mock('./product-credential.api', () => ({
  getProductPresentationRequest: mocks.status,
  getProductPresentationMaterial: mocks.material,
  presentProductFields: mocks.present,
  verifyProductPresentation: mocks.verify,
}));
vi.mock('./orders.api', () => ({ getOrders: vi.fn() }));
vi.mock('../production-flow/wallet-presentation', () => ({
  createWalletPresentation: mocks.sign,
}));
vi.mock('../production-flow/production-flow.transaction', () => ({
  submitProductionTransaction: mocks.submit,
  completePreparedWorkflow: async (prepare: () => Promise<any>) => {
    const first = await prepare();
    await mocks.submit(first.transaction);
    return prepare();
  },
}));
import { ProductPresentationDetail } from './ProductPresentation';

const retailer = '0x1000000000000000000000000000000000000001';
const requester = '0x2000000000000000000000000000000000000002';
const request = (extra: object = {}) => ({
  requestId: 'req',
  status: 'REQUESTED',
  productBatchId: 'batch',
  presenterWallet: retailer,
  requesterWallet: requester,
  purpose: 'Audit',
  requiredClaims: ['productName'],
  optionalClaims: ['category'],
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
  ...extra,
});
const open = (actor: string) =>
  render(<ProductPresentationDetail requestId="req" actor={actor} onChanged={vi.fn()} />);

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

it('preselects no optional field and records exactly the one signed presentation', async () => {
  mocks.status.mockResolvedValue(request());
  mocks.material.mockResolvedValue({
    credentials: [
      {
        orderId: 'order',
        credentialId: 'credential',
        sdJwt: 'sd',
        claims: { productName: 'Chocolate', category: 'Food' },
        walletContext: {},
      },
    ],
  });
  mocks.sign.mockResolvedValue('signed');
  mocks.present
    .mockResolvedValueOnce({ state: 'TRANSACTION_REQUIRED', transaction: {} })
    .mockResolvedValue({ state: 'COMPLETE' });
  open(retailer);
  const optional = (await screen.findByLabelText(/^Category · Optional/)) as HTMLInputElement;
  expect(optional.checked).toBe(false);
  expect(screen.getByText(/are always shared/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Review and share' }));
  fireEvent.click(screen.getByRole('button', { name: 'Share with MetaMask' }));
  await waitFor(() => expect(mocks.present).toHaveBeenCalledTimes(2));
  expect(mocks.sign).toHaveBeenCalledTimes(1);
  expect(mocks.sign).toHaveBeenCalledWith('sd', ['productName'], {});
  expect(mocks.present.mock.calls).toEqual([
    ['req', 'signed'],
    ['req', 'signed'],
  ]);
});

it('keeps accept separate: disabled until verification passes, then only on click', async () => {
  mocks.status.mockResolvedValue(request({ status: 'PRESENTED' }));
  mocks.verify.mockResolvedValue({
    verified: true,
    checks: {},
    claims: { productName: 'Chocolate' },
    transaction: { data: 'accept' },
  });
  // The page's list never answers: the buttons must not wait for it.
  render(
    <ProductPresentationDetail
      requestId="req"
      actor={requester}
      onChanged={() => new Promise(() => {})}
    />,
  );
  const accept = (await screen.findByRole('button', {
    name: 'Accept evidence',
  })) as HTMLButtonElement;
  expect(accept.disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Verify evidence' }));
  expect(await screen.findByText('Chocolate')).toBeTruthy();
  expect(mocks.submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Accept evidence' }));
  await waitFor(() => expect(mocks.submit).toHaveBeenCalledWith({ data: 'accept' }, requester));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Verify evidence' })).toHaveProperty(
      'disabled',
      false,
    ),
  );
});

it.each([
  [{ status: 'VERIFIED', expiresAt: 1 }, /deadline has passed/],
  [{ status: 'REJECTED' }, /You rejected/],
])('offers no values for %o', async (extra, text) => {
  mocks.status.mockResolvedValue(request(extra));
  open(requester);
  expect(await screen.findByText(text)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Show shared values|Verify/ })).toBeNull();
});

it('accepts a verify response that carries no claims', async () => {
  mocks.status.mockResolvedValue(request({ status: 'VERIFIED' }));
  mocks.verify.mockResolvedValue({ verified: true, checks: {}, status: 'VERIFIED' });
  open(requester);
  fireEvent.click(await screen.findByRole('button', { name: 'Show shared values' }));
  expect(await screen.findByText('Verified')).toBeTruthy();
  expect(screen.getByText(/hidden because the request deadline/)).toBeTruthy();
  expect(screen.queryByText('Product')).toBeNull();
});

it('reports credentials the server could not read', async () => {
  mocks.status.mockResolvedValue(request());
  mocks.material.mockResolvedValue({
    credentials: [],
    skippedCredentials: [{ orderId: 'order-skipped', credentialId: 'c' }],
  });
  open(retailer);
  expect(await screen.findByText(/could not be read, for order: order-skip/)).toBeTruthy();
  expect(screen.queryByText(/You hold no valid/)).toBeNull();
});
