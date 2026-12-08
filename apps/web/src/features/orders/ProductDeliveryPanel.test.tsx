// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeShipmentQr } from '@tracechain/shared';
const m = vi.hoisted(() => ({ prepare: vi.fn(), sign: vi.fn(), decode: vi.fn() }));
vi.mock('./orders.api', () => ({
  prepareLogistics: m.prepare,
  deliveryIdentity: vi.fn(async () => ({ status: 'NOT_REQUESTED' })),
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
  it('embeds pending delivery readback without another seller action or signing on mount', () => {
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
    expect(screen.queryByLabelText('Received product custody location')).toBeNull();
    expect(screen.getByText(/Approval authorizes delivery/)).toBeTruthy();
    expect(screen.queryByLabelText('Product delivery mode')).toBeNull();
    expect(m.prepare).not.toHaveBeenCalled();
    expect(m.sign).not.toHaveBeenCalled();
  });
  it('keeps approved custody source immutable and never asks for a release signature', () => {
    render(
      <ProductDeliveryPanel
        data={base}
        order={{
          ...order,
          details: { ...order.details, custodySource: { distributor, location: 'warehouse' } },
        }}
        onChanged={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.queryByLabelText('Delivery Distributor')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Arrange delivery' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Release delivery to Distributor' })).toBeNull();
    expect(m.prepare).not.toHaveBeenCalled();
    expect(m.sign).not.toHaveBeenCalled();
  });
  it('does not offer retired carrier acceptance or direct pickup controls', () => {
    render(
      <ProductDeliveryPanel
        data={{ ...base, actor: distributor, role: 'DISTRIBUTOR' }}
        order={{ ...order, productDelivery: { stage: 3, mode: 2, distributor } }}
        onChanged={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Accept product delivery' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Decline product delivery' })).toBeNull();
    expect(screen.queryByLabelText('Upload product pickup QR image')).toBeNull();
    expect(m.prepare).not.toHaveBeenCalled();
  });
});

it('marks approval complete and arrangement current even when the delivery struct still has stage zero', async () => {
  const { rerender } = render(
    <ProductDeliveryPanel
      data={base}
      order={{ ...order, productDelivery: { stage: 0 } }}
      onChanged={vi.fn()}
    />,
  );
  const current = screen.getByText('Distributor delivers');
  expect(current.closest('li')?.getAttribute('aria-current')).toBe('step');
  expect(
    screen.getByText('Manufacturer approves').closest('li')?.classList.contains('is-complete'),
  ).toBe(true);
  expect(screen.queryByRole('button', { name: 'Arrange delivery' })).toBeNull();
  rerender(
    <ProductDeliveryPanel
      data={base}
      order={{ ...order, productDelivery: { stage: 3, distributor, mode: 2 } }}
      onChanged={vi.fn()}
    />,
  );
  expect(screen.queryByRole('button', { name: 'Arrange delivery' })).toBeNull();
  expect(screen.getByText('Ready for physical dispatch')).toBeTruthy();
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
      order={{ ...order, productDelivery: { stage: 3, mode: 2, distributor } }}
      onChanged={onChanged}
      reconcile={reconcile}
    />,
  );
  fireEvent.change(screen.getByLabelText(/Vehicle registration/), {
    target: { value: 'VAB 1234' },
  });
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm product pickup & dispatch' }));
  expect(await screen.findByText('Confirmed. Updating your order…')).toBeTruthy();
  expect(screen.getByText(/0xcdcdcdcd/)).toBeTruthy();
  expect(
    (screen.getByRole('button', { name: 'Confirm product pickup & dispatch' }) as HTMLButtonElement)
      .disabled,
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
      order={{ ...order, productDelivery: { stage: 3, mode: 2, distributor } }}
      onChanged={onChanged}
    />,
  );
  fireEvent.change(screen.getByLabelText(/Vehicle registration/), {
    target: { value: 'VAB 1234' },
  });
  fireEvent.click(screen.getByRole('checkbox'));
  const accept = screen.getByRole('button', {
    name: 'Confirm product pickup & dispatch',
  }) as HTMLButtonElement;
  fireEvent.click(accept);
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  expect(accept.disabled).toBe(true);
  fireEvent.click(accept);
  expect(m.sign).toHaveBeenCalledTimes(1);
});

it('hides arrangement and release controls while approved custody delivery readback is pending', async () => {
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
  expect(screen.queryByRole('button', { name: 'Release delivery to Distributor' })).toBeNull();
  expect(m.prepare).not.toHaveBeenCalled();
  expect(m.sign).not.toHaveBeenCalled();
});
