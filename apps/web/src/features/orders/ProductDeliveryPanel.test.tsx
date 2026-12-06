// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeShipmentQr } from '@tracechain/shared';
const m = vi.hoisted(() => ({
  prepare: vi.fn(),
  sign: vi.fn(),
  decode: vi.fn(),
  requestVp: vi.fn(),
  verifyVp: vi.fn(),
  rejectVp: vi.fn(),
}));
vi.mock('./orders.api', () => ({
  prepareLogistics: m.prepare,
  deliveryIdentity: vi.fn(async () => ({ status: 'NOT_REQUESTED' })),
  requestCustodyCredentialVp: m.requestVp,
  verifyCustodyCredentialVp: m.verifyVp,
  rejectCustodyCredentialVp: m.rejectVp,
  getPickupPlan: vi.fn(async () => ({
    plan: {
      pickupAt: Math.floor(Date.now() / 1000) + 300,
      arrangedAt: new Date().toISOString(),
      distributor: 'test-distributor',
    },
  })),
  savePickupPlan: vi.fn(),
}));
vi.mock('../production-flow/production-flow.transaction', () => ({
  submitProductionTransaction: m.sign,
}));
vi.mock('../product-traceability/ProductQrDisplay', () => ({
  ProductQrDisplay: () => <p>Printable product order QR</p>,
}));
vi.mock('../custody-transfers/qr-reader', () => ({
  ZxingTransferQrReader: class {
    decodeImage() {
      return m.decode();
    }
  },
  cameraErrorMessage: (e: Error) => e.message,
  qrImageErrorMessage: (e: Error) => e.message,
}));
import { DistributorProductDeliveryReview } from './DistributorIngredientDeliveryReview';
import { ProductDeliveryPanel } from './ProductDeliveryPanel';
import type { OrdersState } from './orders.api';
const manufacturer = '0x1000000000000000000000000000000000000001',
  distributor = '0x2000000000000000000000000000000000000002',
  retailer = '0x3000000000000000000000000000000000000003';
const orderId = `0x${'11'.repeat(32)}` as `0x${string}`;
const base: OrdersState = {
  actor: manufacturer,
  role: 'MANUFACTURER',
  chainId: 31337,
  ordersAddress: manufacturer,
  productDeliverySupported: true,
  companies: [{ wallet: distributor, role: 'DISTRIBUTOR', companyName: 'Actual Distributor' }],
  catalogue: [],
  orders: [],
  shipments: [],
  locations: [
    { company: manufacturer, location: 'factory', label: 'Factory' },
    { company: retailer, location: 'shop', label: 'Retail shop' },
  ],
};
const order = {
  orderId,
  seller: manufacturer,
  buyer: retailer,
  requested: '10',
  requestedBatch: 'product',
  decision: { status: 1 },
  details: { receivingLocation: 'shop' },
  expiresAt: Math.floor(Date.now() / 1000) + 10000,
};
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('VITE_PUBLIC_APP_URL', 'http://localhost:5173');
  m.prepare.mockResolvedValue({
    transaction: { chainId: 31337, to: manufacturer, data: '0x', value: '0x0' },
  });
  m.sign.mockResolvedValue({});
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});
describe('Manufacturer Distributor Retailer product delivery', () => {
  it('embeds arrangement controls without a second summary or timeline and never signs on mount', () => {
    render(
      <ProductDeliveryPanel
        embedded
        data={base}
        order={order}
        item={{ kind: 2, name: 'Actual product', unit: 'each', storageLocations: [] }}
        onChanged={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.queryByRole('list', { name: /progress/i })).toBeNull();
    expect(screen.getByLabelText('Received product custody location')).toBeTruthy();
    expect(screen.queryByLabelText('Product delivery mode')).toBeNull();
    expect(m.prepare).not.toHaveBeenCalled();
    expect(m.sign).not.toHaveBeenCalled();
  });
  it('arranges only from received Distributor stock', async () => {
    const props = { data: base, order, onChanged: vi.fn().mockResolvedValue(undefined) };
    const item = { kind: 2, name: 'Actual product', unit: 'each', batches: ['product'] };
    const view = render(
      <ProductDeliveryPanel {...props} item={{ ...item, storageLocations: [] }} />,
    );
    fireEvent.change(screen.getByLabelText('Delivery Distributor'), {
      target: { value: distributor },
    });
    expect(screen.getByText(/No selected Distributor warehouse has enough/)).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Arrange delivery' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    view.rerender(
      <ProductDeliveryPanel
        {...props}
        item={{
          ...item,
          storageLocations: [
            { batchId: 'product', distributor, location: 'warehouse', available: '1000' },
          ],
        }}
      />,
    );
    fireEvent.change(screen.getByLabelText('Received product custody location'), {
      target: { value: 'warehouse' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Arrange delivery' }));
    await waitFor(() =>
      expect(m.prepare).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'product-order-select',
          mode: 2,
          orderId,
          distributor,
          fromLocation: 'warehouse',
          toLocation: 'shop',
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('Delivery arrangement confirmed'),
    );
  });
  it('gives only the assigned carrier accept/decline actions and no Manufacturer controls', async () => {
    const r = { ...order, productDelivery: { stage: 2, mode: 1, distributor } };
    render(
      <ProductDeliveryPanel
        data={{ ...base, actor: distributor, role: 'DISTRIBUTOR' }}
        order={r}
        onChanged={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.queryByLabelText('Product delivery mode')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Decline product delivery' }));
    await waitFor(() =>
      expect(m.prepare).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'product-order-respond', accept: false }),
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Request Manufacturer company evidence' }));
    expect(await screen.findByRole('dialog', { name: /Request company evidence/ })).toBeTruthy();
  });
  it.each([true, false])(
    'unlocks direct pickup only after scanning the exact QR image and explicit physical confirmation (configured origin: %s)',
    async (configured) => {
      const publicAppUrl = configured ? 'http://localhost:5173' : window.location.origin;
      if (!configured) vi.stubEnv('VITE_PUBLIC_APP_URL', undefined);
      const qr = encodeShipmentQr({
        shipmentId: orderId,
        kind: 'product',
        chainId: 31337,
        ordersAddress: manufacturer,
        publicAppUrl,
      });
      m.decode.mockResolvedValue(qr);
      render(
        <ProductDeliveryPanel
          data={{ ...base, actor: distributor, role: 'DISTRIBUTOR' }}
          order={{ ...order, productDelivery: { stage: 3, mode: 1, distributor } }}
          onChanged={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      const button = (await screen.findByRole('button', {
        name: 'Confirm product pickup & dispatch',
      })) as HTMLButtonElement;
      fireEvent.change(screen.getByLabelText(/Vehicle registration/), {
        target: { value: 'VAB 1234' },
      });
      fireEvent.click(screen.getByRole('checkbox'));
      expect(button.disabled).toBe(true);
      fireEvent.change(screen.getByLabelText('Upload product pickup QR image'), {
        target: { files: [new File(['qr'], 'qr.png', { type: 'image/png' })] },
      });
      await screen.findByText('Correct product-order label scanned.');
      fireEvent.click(screen.getByRole('checkbox'));
      expect(button.disabled).toBe(false);
      fireEvent.click(button);
      await waitFor(() =>
        expect(m.prepare).toHaveBeenCalledWith(
          expect.objectContaining({ action: 'product-order-dispatch', qrPayload: qr }),
        ),
      );
    },
  );
});

it('marks approval complete and arrangement current even when the delivery struct still has stage zero', async () => {
  const { rerender } = render(
    <ProductDeliveryPanel
      data={base}
      order={{ ...order, productDelivery: { stage: 0 } }}
      onChanged={vi.fn()}
    />,
  );
  const current = screen.getAllByText('Arrange delivery').find((node) => node.closest('li'))!;
  expect(current.closest('li')?.getAttribute('aria-current')).toBe('step');
  expect(
    screen.getByText('Manufacturer approves').closest('li')?.classList.contains('is-complete'),
  ).toBe(true);
  expect(screen.getByRole('button', { name: 'Arrange delivery' })).toBeTruthy();
  rerender(
    <ProductDeliveryPanel
      data={base}
      order={{ ...order, productDelivery: { stage: 2, distributor, mode: 1 } }}
      onChanged={vi.fn()}
    />,
  );
  expect(screen.queryByRole('button', { name: 'Arrange delivery' })).toBeNull();
  expect(screen.getByText('Distributor reviewing request')).toBeTruthy();
  expect(m.prepare).not.toHaveBeenCalled();
  expect(m.sign).not.toHaveBeenCalled();
});

it('explains a dispatch refused until the Product Credential is registered', async () => {
  m.prepare.mockRejectedValue(
    Object.assign(new Error('The Manufacturer must register the Product Credential.'), {
      code: 'PRODUCT_CREDENTIAL_REQUIRED',
    }),
  );
  render(
    <ProductDeliveryPanel
      data={{ ...base, actor: distributor, role: 'DISTRIBUTOR' }}
      order={{ ...order, productDelivery: { stage: 3, mode: 2, distributor } }}
      onChanged={vi.fn()}
    />,
  );
  fireEvent.change(screen.getByLabelText(/Vehicle registration/), {
    target: { value: 'VAB 1234' },
  });
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm product pickup & dispatch' }));
  expect(
    await screen.findByText('The Manufacturer must register the Product Credential.'),
  ).toBeTruthy();
  expect(m.sign).not.toHaveBeenCalled();
});

it('shows immediate confirmed-syncing feedback with tx hash, blocks duplicate submits and supports read-only retry on timeout', async () => {
  const txHash = '0x' + 'cd'.repeat(32);
  m.sign.mockResolvedValue({ hash: txHash, blockNumber: 9001 });
  m.prepare.mockResolvedValue({
    transaction: { chainId: 31337, to: distributor, data: '0x02', value: '0x0' },
  });
  let rejectReconcile!: (error: Error) => void;
  const reconcile = vi.fn(
    () =>
      new Promise<boolean>((_resolve, reject) => {
        rejectReconcile = reject;
      }),
  );
  const onChanged = vi.fn().mockResolvedValue(undefined);
  render(
    <ProductDeliveryPanel
      data={{ ...base, actor: distributor, role: 'DISTRIBUTOR' }}
      order={{ ...order, productDelivery: { stage: 2, mode: 1, distributor } }}
      onChanged={onChanged}
      reconcile={reconcile}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Accept product delivery' }));
  expect(await screen.findByText('Confirmed. Updating your order…')).toBeTruthy();
  expect(screen.getByText(/0xcdcdcdcd/)).toBeTruthy();
  expect(
    (screen.getByRole('button', { name: 'Accept product delivery' }) as HTMLButtonElement).disabled,
  ).toBe(true);
  expect(m.sign).toHaveBeenCalledTimes(1);

  rejectReconcile(new Error('timeout'));
  expect(
    await screen.findByText(
      'Your transaction is confirmed. The latest details are taking longer to appear.',
    ),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  expect(m.sign).toHaveBeenCalledTimes(1);
});

it('keeps confirm action disabled after mining even when stage has not advanced yet', async () => {
  m.prepare.mockResolvedValue({
    transaction: { chainId: 31337, to: distributor, data: '0x02', value: '0x0' },
  });
  m.sign.mockResolvedValue({ hash: '0x' + 'ef'.repeat(32), blockNumber: 12 });
  const onChanged = vi.fn().mockResolvedValue(undefined);
  render(
    <ProductDeliveryPanel
      data={{ ...base, actor: distributor, role: 'DISTRIBUTOR' }}
      order={{ ...order, productDelivery: { stage: 2, mode: 1, distributor } }}
      onChanged={onChanged}
    />,
  );
  const accept = screen.getByRole('button', {
    name: 'Accept product delivery',
  }) as HTMLButtonElement;
  fireEvent.click(accept);
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  expect(accept.disabled).toBe(true);
  fireEvent.click(accept);
  expect(m.sign).toHaveBeenCalledTimes(1);
});

it('hides Arrange delivery dropdowns for custody-source orders and only offers Release delivery to Distributor', async () => {
  render(
    <ProductDeliveryPanel
      embedded
      data={base}
      order={{
        ...order,
        details: {
          ...order.details,
          custodySource: { distributor, location: 'warehouse' },
        },
      }}
      item={{
        kind: 2,
        name: 'Actual product',
        unit: 'each',
        batches: ['product'],
        storageLocations: [
          { batchId: 'product', distributor, location: 'warehouse', available: '1000' },
        ],
      }}
      onChanged={vi.fn().mockResolvedValue(undefined)}
    />,
  );
  expect(screen.queryByRole('heading', { name: 'Arrange delivery' })).toBeNull();
  expect(screen.queryByLabelText('Delivery Distributor')).toBeNull();
  expect(screen.queryByLabelText('Received product custody location')).toBeNull();
  const release = screen.getByRole('button', { name: 'Release delivery to Distributor' });
  expect(release).toBeTruthy();
  fireEvent.click(release);
  await waitFor(() =>
    expect(m.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'product-order-select',
        mode: 2,
        orderId,
        distributor,
        fromLocation: 'warehouse',
        toLocation: 'shop',
      }),
    ),
  );
});

it('shows VP-based Shared product details for the assigned Distributor without old grant controls', () => {
  render(
    <ProductDeliveryPanel
      data={{
        actor: distributor,
        role: 'DISTRIBUTOR',
        catalogue: [],
        locations: [],
        orders: [],
        shipments: [],
        logistics: { warehouses: [], positions: [], productStock: [], shipments: [] },
      }}
      order={{
        orderId,
        seller: manufacturer,
        buyer: retailer,
        proposedBatch: 'product',
        decision: { status: '1' },
        productDelivery: {
          mode: '2',
          stage: '3',
          distributor,
          fromLocation: 'warehouse',
          toLocation: 'shop',
        },
        credentialPanel: {
          counts: { attached: 1, pendingVp: 0, verified: 0 },
          items: [
            {
              id: 'product:product',
              credentialKind: 'PRODUCT_BATCH',
              label: 'Product Batch Credential',
              holderWallet: manufacturer,
              holderRole: 'MANUFACTURER',
              mandatory: true,
              attached: true,
              credentialId: '0x' + 'aa'.repeat(32),
              attachmentStatus: 'ACTIVE',
              vpStatus: 'NOT_REQUESTED',
              canRequestVp: true,
            },
          ],
        },
      }}
      item={{ kind: '2', name: 'Actual product', unit: 'each', batches: ['product'] }}
      onChanged={vi.fn().mockResolvedValue(undefined)}
    />,
  );
  expect(screen.getByText('Shared product details')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Request details' })).toBeTruthy();
  expect(screen.queryByText(/Share with carrier|Manage shared fields|Revoke access/i)).toBeNull();
});

it('renders a single consolidated credential/VP panel on DistributorProductDeliveryReview and completes request, verify, and preview', async () => {
  const onChanged = vi.fn().mockResolvedValue(undefined);
  m.requestVp.mockResolvedValue({
    request: { requestId: 'vp-req-1', status: 'REQUESTED' },
  });
  m.verifyVp.mockResolvedValue({
    status: 'VERIFIED',
    disclosedClaims: { batchReference: 'BATCH-99', productName: 'Actual product' },
  });

  const distributorState: OrdersState = {
    actor: distributor,
    role: 'DISTRIBUTOR',
    chainId: 31337,
    ordersAddress: manufacturer,
    productDeliverySupported: true,
    companies: [
      { wallet: manufacturer, role: 'MANUFACTURER', companyName: 'Actual Manufacturer' },
      { wallet: distributor, role: 'DISTRIBUTOR', companyName: 'Actual Distributor' },
      { wallet: retailer, role: 'RETAILER', companyName: 'Actual Retailer' },
    ],
    catalogue: [],
    orders: [],
    shipments: [],
    locations: [
      { company: distributor, location: 'warehouse', label: 'Central Warehouse' },
      { company: retailer, location: 'shop', label: 'Retail Shop' },
    ],
    logistics: { warehouses: [], positions: [], productStock: [], shipments: [] },
  };

  const baseOrder = {
    orderId,
    seller: manufacturer,
    buyer: retailer,
    requested: '10',
    proposedBatch: 'product',
    decision: { status: '1' },
    productDelivery: {
      mode: '2',
      stage: '3',
      distributor,
      fromLocation: 'warehouse',
      toLocation: 'shop',
    },
  };

  const buildReview = (
    vpStatus: 'NOT_REQUESTED' | 'SUBMITTED' | 'VERIFIED',
    disclosedClaims?: Record<string, unknown>,
  ) => (
    <DistributorProductDeliveryReview
      data={distributorState}
      order={{
        ...baseOrder,
        credentialPanel: {
          counts: {
            attached: 2,
            pendingVp: vpStatus === 'SUBMITTED' ? 1 : 0,
            verified: vpStatus === 'VERIFIED' ? 1 : 0,
          },
          items: [
            {
              id: 'company:manufacturer',
              credentialKind: 'COMPANY_ROLE',
              label: 'Manufacturer Company Role',
              holderWallet: manufacturer,
              holderRole: 'MANUFACTURER',
              mandatory: false,
              attached: true,
              credentialId: '0x' + 'bb'.repeat(32),
              attachmentStatus: 'ACTIVE',
              vpStatus: 'NOT_REQUESTED',
              canRequestVp: true,
            },
            {
              id: 'product:product',
              credentialKind: 'PRODUCT_BATCH',
              label: 'Product Batch Credential',
              holderWallet: manufacturer,
              holderRole: 'MANUFACTURER',
              mandatory: true,
              attached: true,
              credentialId: '0x' + 'aa'.repeat(32),
              attachmentStatus: 'ACTIVE',
              vpStatus,
              vpRequestId: vpStatus === 'NOT_REQUESTED' ? undefined : 'vp-req-1',
              canRequestVp: vpStatus === 'NOT_REQUESTED',
              disclosedClaims,
            },
          ],
        },
      }}
      item={{ kind: '2', name: 'Actual product', unit: 'each', batches: ['product'] }}
      originName="Central Warehouse"
      destinationName="Retail Shop"
      nextAction="Scan the Retailer QR or record dispatch."
      busy={false}
      onBack={vi.fn()}
      onRefresh={vi.fn()}
      onChanged={onChanged}
    >
      <ProductDeliveryPanel
        embedded
        hideCredentialPanel
        data={distributorState}
        order={baseOrder}
        item={{ kind: '2', name: 'Actual product', unit: 'each', batches: ['product'] }}
        onChanged={onChanged}
      />
    </DistributorProductDeliveryReview>
  );

  const view = render(buildReview('NOT_REQUESTED'));

  // Only one consolidated panel renders; no duplicate "Credential Attachments" panel.
  expect(screen.getAllByText('Shared product details')).toHaveLength(1);
  expect(screen.queryByText('Credential Attachments')).toBeNull();
  // One Request details button per credential item (2 total, not 4).
  const requestButtons = screen.getAllByRole('button', { name: 'Request details' });
  expect(requestButtons).toHaveLength(2);
  // Dispatch controls remain separate in Next action.
  expect(screen.getByRole('heading', { name: /Next action/i })).toBeTruthy();

  // 1. Request details on Product Batch Credential (rendered in batchItems before companyItems)
  fireEvent.click(requestButtons[0]);
  const modalSubmit = await screen.findByRole('button', { name: 'Send request' });
  fireEvent.click(modalSubmit);
  await waitFor(() =>
    expect(m.requestVp).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: 'ORDER',
        resourceId: orderId,
        credentialKind: 'PRODUCT_BATCH',
        holderWallet: manufacturer,
      }),
      distributor,
    ),
  );
  expect(m.requestVp).toHaveBeenCalledTimes(1);

  // 2. Verify details after Manufacturer responds (SUBMITTED -> VERIFIED)
  view.rerender(buildReview('SUBMITTED'));
  const verifyBtn = screen.getByRole('button', { name: 'Verify details' });
  fireEvent.click(verifyBtn);
  await waitFor(() => expect(m.verifyVp).toHaveBeenCalledWith('vp-req-1', distributor));
  expect(m.verifyVp).toHaveBeenCalledTimes(1);

  // 3. Preview disclosed details
  view.rerender(
    buildReview('VERIFIED', {
      batchReference: 'BATCH-99',
      productName: 'Actual product',
    }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'View details' }));
  expect(await screen.findByText('BATCH-99')).toBeTruthy();
});

it('shows Retry verification on temporary outage without auto-rejecting, and requires explicit confirmation for inline Reject submission', async () => {
  const onChanged = vi.fn().mockResolvedValue(undefined);
  m.verifyVp.mockResolvedValueOnce({
    status: 'VERIFICATION_FAILED',
    reason: 'Product batch credential verification is temporarily unavailable.',
  });
  m.rejectVp.mockResolvedValueOnce({ requestId: 'vp-req-1' });

  const distributorState: OrdersState = {
    actor: distributor,
    role: 'DISTRIBUTOR',
    chainId: 31337,
    ordersAddress: manufacturer,
    productDeliverySupported: true,
    companies: [
      { wallet: manufacturer, role: 'MANUFACTURER', companyName: 'Actual Manufacturer' },
      { wallet: distributor, role: 'DISTRIBUTOR', companyName: 'Actual Distributor' },
      { wallet: retailer, role: 'RETAILER', companyName: 'Actual Retailer' },
    ],
    catalogue: [],
    orders: [],
    shipments: [],
    locations: [],
    logistics: { warehouses: [], positions: [], productStock: [], shipments: [] },
  };
  const submittedOrder = {
    orderId,
    seller: manufacturer,
    buyer: retailer,
    requested: '10',
    proposedBatch: 'product',
    decision: { status: '1' },
    productDelivery: {
      mode: '2',
      stage: '3',
      distributor,
      fromLocation: 'warehouse',
      toLocation: 'shop',
    },
    credentialPanel: {
      counts: { attached: 1, pendingVp: 1, verified: 0 },
      items: [
        {
          id: 'product:product',
          credentialKind: 'PRODUCT_BATCH' as const,
          label: 'Product Batch Credential',
          holderWallet: manufacturer,
          holderRole: 'MANUFACTURER',
          mandatory: true,
          attached: true,
          credentialId: '0x' + 'aa'.repeat(32),
          attachmentStatus: 'ACTIVE',
          vpStatus: 'SUBMITTED' as const,
          vpRequestId: 'vp-req-1',
          canRequestVp: false,
        },
      ],
    },
  };

  render(
    <DistributorProductDeliveryReview
      data={distributorState}
      order={submittedOrder}
      item={{ kind: '2', name: 'Actual product', unit: 'each', batches: ['product'] }}
      originName="Central Warehouse"
      destinationName="Retail Shop"
      nextAction="Verify details or record dispatch."
      busy={false}
      onBack={vi.fn()}
      onRefresh={vi.fn()}
      onChanged={onChanged}
    >
      <ProductDeliveryPanel
        embedded
        hideCredentialPanel
        data={distributorState}
        order={submittedOrder}
        item={{ kind: '2', name: 'Actual product', unit: 'each', batches: ['product'] }}
        onChanged={onChanged}
      />
    </DistributorProductDeliveryReview>,
  );

  // Temporary failure shows Retry verification and never calls rejectCustodyCredentialVp.
  fireEvent.click(screen.getByRole('button', { name: 'Verify details' }));
  expect(
    await screen.findByText(
      /Verification is temporarily unavailable\. Retry in a moment — this does not mean the credential is invalid\./,
    ),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Retry verification' })).toBeTruthy();
  expect(m.rejectVp).not.toHaveBeenCalled();

  // Explicit confirmation required for Reject submission.
  fireEvent.click(screen.getByRole('button', { name: 'Reject submission' }));
  expect(await screen.findByText('Reject submitted details')).toBeTruthy();
  expect(m.rejectVp).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText('Reason (optional)'), {
    target: { value: 'Missing lab test' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm rejection' }));
  await waitFor(() =>
    expect(m.rejectVp).toHaveBeenCalledWith('vp-req-1', distributor, 'Missing lab test'),
  );
  expect(m.rejectVp).toHaveBeenCalledTimes(1);
});
