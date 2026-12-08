// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('./orders.api', () => ({
  prepareCustodyOffer: vi.fn(),
  linkCustodyOfferShipment: vi.fn().mockResolvedValue({ linked: true }),
}));
vi.mock('../production-flow/production-flow.transaction', () => ({
  submitProductionTransaction: vi.fn(),
}));
vi.mock('../product-traceability/ProductQrDisplay', () => ({
  ProductQrDisplay: () => <p>Shipment QR label</p>,
}));
import { CustodyPickupPanel } from './CustodyPickupPanel';
import { linkCustodyOfferShipment, prepareCustodyOffer } from './orders.api';
import { submitProductionTransaction } from '../production-flow/production-flow.transaction';
import { BlockchainTimeWaitError } from '@tracechain/shared';

const sender = '0x1000000000000000000000000000000000000001',
  distributor = '0x2000000000000000000000000000000000000002';
const offer: any = {
  offerId: '0x' + '12'.repeat(32),
  kind: 1,
  batchId: 'batch',
  quantity: '25',
  unit: 'kg',
  sender,
  distributor,
  senderName: 'Actual Supplier',
  distributorName: 'Actual Distributor',
  itemName: 'Actual ingredient',
  fromLocation: 'factory',
  toLocation: 'warehouse',
  expiresAt: Math.floor(Date.now() / 1000) + 86400,
  pickupAt: Math.floor(Date.now() / 1000) + 3600,
  plannedShipmentId: '0x' + 'ab'.repeat(32),
  status: 'SCHEDULED',
};
const state = (actor: string): any => ({
  actor,
  chainId: 11155111,
  ordersAddress: '0x3000000000000000000000000000000000000003',
  orders: [],
  catalogue: [],
  locations: [],
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it('keeps a confirmed handoff locked when refreshing its shipment fails', async () => {
  vi.mocked(prepareCustodyOffer).mockResolvedValue({ transaction: {} } as any);
  vi.mocked(submitProductionTransaction).mockResolvedValue(undefined);
  const refresh = vi.fn().mockRejectedValue(new Error('RPC unavailable'));
  render(
    <CustodyPickupPanel
      offer={{ ...offer, vehicle: 'VAB 1234', expectedAt: offer.pickupAt + 7200 }}
      data={state(sender)}
      onChanged={refresh}
    />,
  );
  fireEvent.click(screen.getByRole('checkbox'));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Confirm handoff with MetaMask' }));
  });
  expect(
    screen.getByText(
      'Your transaction is confirmed. The latest details are taking longer to appear.',
    ),
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Confirm handoff with MetaMask' })).toBeNull();
  await act(async () => {
    expect(screen.queryByRole('button', { name: 'Refresh records' })).toBeNull();
  });
  expect(submitProductionTransaction).toHaveBeenCalledTimes(1);
  expect(prepareCustodyOffer).toHaveBeenCalledTimes(1);
});

it('shows waiting and cancel, blocks duplicate clicks, and allows retry without signing after cancellation', async () => {
  vi.mocked(prepareCustodyOffer).mockImplementationOnce(
    (_id, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Cancelled', 'AbortError')),
          { once: true },
        );
      }),
  );
  render(
    <CustodyPickupPanel
      offer={{ ...offer, vehicle: 'VAB 1234', expectedAt: offer.pickupAt + 7200 }}
      data={state(sender)}
      onChanged={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole('checkbox'));
  const confirm = screen.getByRole('button', { name: 'Confirm handoff with MetaMask' });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(screen.getByText('Waiting for blockchain time to catch up')).toBeTruthy();
  expect(prepareCustodyOffer).toHaveBeenCalledTimes(1);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  });
  expect(screen.getByRole('button', { name: 'Retry handoff' })).toBeTruthy();
  expect(submitProductionTransaction).not.toHaveBeenCalled();
});

it('offers retry after a timeout using the same offer rather than creating a new operation', async () => {
  vi.mocked(prepareCustodyOffer).mockRejectedValueOnce(
    new BlockchainTimeWaitError('BLOCKCHAIN_TIME_TIMEOUT'),
  );
  render(
    <CustodyPickupPanel
      offer={{ ...offer, vehicle: 'VAB 1234', expectedAt: offer.pickupAt + 7200 }}
      data={state(sender)}
      onChanged={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole('checkbox'));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Confirm handoff with MetaMask' }));
  });
  expect(screen.getByRole('button', { name: 'Retry handoff' })).toBeTruthy();
  vi.mocked(prepareCustodyOffer).mockRejectedValueOnce(
    new BlockchainTimeWaitError('BLOCKCHAIN_TIME_TIMEOUT'),
  );
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Retry handoff' }));
  });
  expect(vi.mocked(prepareCustodyOffer).mock.calls.map(([id]) => id)).toEqual([
    offer.offerId,
    offer.offerId,
  ]);
  expect(submitProductionTransaction).not.toHaveBeenCalled();
});

it('shows the sender the label before the handoff confirmation', () => {
  vi.stubEnv('VITE_PUBLIC_APP_URL', 'https://app.example');
  render(<CustodyPickupPanel offer={offer} data={state(sender)} onChanged={vi.fn()} />);
  const step1 = screen.getByText('Step 1 · Print and attach the label');
  const step2 = screen.getByText('Step 2 · Confirm the handoff at pickup');
  expect(step1.compareDocumentPosition(step2) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(
    (screen.getByRole('button', { name: 'Confirm handoff with MetaMask' }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});

it('gives the Distributor no handoff controls', () => {
  render(<CustodyPickupPanel offer={offer} data={state(distributor)} onChanged={vi.fn()} />);
  expect(screen.getByText(/check the TraceChain label/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Confirm handoff with MetaMask' })).toBeNull();
});

it('blocks a second handoff while the submitted one awaits chain confirmation', () => {
  render(
    <CustodyPickupPanel
      offer={{ ...offer, shipmentId: offer.plannedShipmentId }}
      data={state(sender)}
      onChanged={vi.fn()}
    />,
  );
  expect(screen.getByText(/Confirmed\. Updating your shipment/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Confirm handoff with MetaMask' })).toBeNull();
});

it('asks the sender only to confirm, showing the arranged vehicle and arrival', () => {
  const arranged = { ...offer, vehicle: 'VAB 1234', expectedAt: offer.pickupAt + 7200 };
  render(<CustodyPickupPanel offer={arranged} data={state(sender)} onChanged={vi.fn()} />);
  expect(screen.getByText('VAB 1234')).toBeTruthy();
  expect(screen.queryByLabelText(/Pickup vehicle registration/)).toBeNull();
  expect(screen.queryByLabelText(/handoff time/i)).toBeNull();
  const confirm = screen.getByRole('button', { name: 'Confirm handoff with MetaMask' });
  expect((confirm as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox'));
  expect((confirm as HTMLButtonElement).disabled).toBe(false);
});

it('blocks the handoff once the arranged arrival has passed', () => {
  const late = { ...offer, vehicle: 'VAB 1234', expectedAt: Math.floor(Date.now() / 1000) - 60 };
  render(<CustodyPickupPanel offer={late} data={state(sender)} onChanged={vi.fn()} />);
  fireEvent.click(screen.getByRole('checkbox'));
  expect(screen.getByText(/planned warehouse arrival has passed/)).toBeTruthy();
  expect(
    (screen.getByRole('button', { name: 'Confirm handoff with MetaMask' }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});

it('never asks the sender for vehicle or arrival when the Distributor has not arranged them', () => {
  render(<CustodyPickupPanel offer={offer} data={state(sender)} onChanged={vi.fn()} />);
  expect(screen.getAllByText('Not arranged yet')).toHaveLength(2);
  expect(
    screen.getByText(/has not arranged the pickup vehicle and expected arrival yet/),
  ).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByRole('checkbox'));
  expect(
    (screen.getByRole('button', { name: 'Confirm handoff with MetaMask' }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});

it('shows read-only Retry loading on refresh timeout after confirmed handoff without re-submitting', async () => {
  const arranged = { ...offer, vehicle: 'VAB 1234', expectedAt: offer.pickupAt + 7200 };
  vi.mocked(prepareCustodyOffer).mockResolvedValueOnce({
    transaction: { to: offer.sender, data: '0x01', chainId: 31337, value: '0x0' },
  } as any);
  vi.mocked(submitProductionTransaction).mockResolvedValueOnce({
    hash: '0x' + 'aa'.repeat(32),
  } as any);
  const onChanged = vi
    .fn()
    .mockRejectedValueOnce(new Error('Confirmed, but records are still updating.'))
    .mockResolvedValueOnce(undefined);

  render(<CustodyPickupPanel offer={arranged} data={state(sender)} onChanged={onChanged} />);
  fireEvent.click(screen.getByRole('checkbox'));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Confirm handoff with MetaMask' }));
  });

  expect(
    screen.getByText(
      'Your transaction is confirmed. The latest details are taking longer to appear.',
    ),
  ).toBeTruthy();
  expect(submitProductionTransaction).toHaveBeenCalledTimes(1);

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  });
  expect(onChanged).toHaveBeenCalledTimes(2);
  expect(submitProductionTransaction).toHaveBeenCalledTimes(1);
});

it('links the shipment after handoff and retries linkage without re-dispatching', async () => {
  const arranged = { ...offer, vehicle: 'VAB 1234', expectedAt: offer.pickupAt + 7200 };
  const shipmentId = '0x' + 'bb'.repeat(32);
  const dispatchTx = { to: offer.sender, data: '0x01', chainId: 31337, value: '0x0' };
  const linkTx = { to: offer.sender, data: '0x02', chainId: 31337, value: '0x0' };
  vi.mocked(prepareCustodyOffer).mockResolvedValueOnce({
    transaction: dispatchTx,
    resultId: shipmentId,
    offerId: offer.offerId,
  } as any);
  vi.mocked(linkCustodyOfferShipment)
    .mockResolvedValueOnce({
      offerId: offer.offerId,
      shipmentId,
      linked: false,
      transaction: linkTx,
    })
    .mockResolvedValueOnce({
      offerId: offer.offerId,
      shipmentId,
      linked: false,
      transaction: linkTx,
    });
  vi.mocked(submitProductionTransaction)
    .mockResolvedValueOnce({ hash: '0x' + 'aa'.repeat(32) } as any)
    .mockRejectedValueOnce(new Error('MetaMask rejected link'))
    .mockResolvedValueOnce({ hash: '0x' + 'cc'.repeat(32) } as any);
  const onChanged = vi.fn().mockResolvedValue(undefined);

  render(<CustodyPickupPanel offer={arranged} data={state(sender)} onChanged={onChanged} />);
  fireEvent.click(screen.getByRole('checkbox'));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Confirm handoff with MetaMask' }));
  });

  expect(
    screen.getByText(
      'Handoff recorded on-chain, but linking the shipment to the custody offer did not finish. Retry linking below without dispatching again.',
    ),
  ).toBeTruthy();
  expect(prepareCustodyOffer).toHaveBeenCalledTimes(1);
  expect(submitProductionTransaction).toHaveBeenCalledTimes(2);

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Link shipment to offer' }));
  });
  expect(prepareCustodyOffer).toHaveBeenCalledTimes(1);
  expect(submitProductionTransaction).toHaveBeenCalledTimes(3);
  expect(onChanged).toHaveBeenCalledTimes(1);
});

it('keeps the handoff in progress through both confirmations before reporting it recorded', async () => {
  const arranged = { ...offer, vehicle: 'VAB 1234', expectedAt: offer.pickupAt + 7200 };
  const shipmentId = '0x' + 'bb'.repeat(32);
  const tx = (data: string) => ({ to: offer.sender, data, chainId: 31337, value: '0x0' });
  vi.mocked(prepareCustodyOffer).mockResolvedValueOnce({
    transaction: tx('0x01'),
    resultId: shipmentId,
    offerId: offer.offerId,
  } as any);
  vi.mocked(linkCustodyOfferShipment).mockResolvedValueOnce({
    offerId: offer.offerId,
    shipmentId,
    linked: false,
    transaction: tx('0x02'),
  });
  let finishLink!: () => void;
  vi.mocked(submitProductionTransaction)
    .mockResolvedValueOnce({ hash: '0x' + 'aa'.repeat(32) } as any)
    .mockReturnValueOnce(new Promise((resolve) => (finishLink = () => resolve(undefined))) as any);

  render(
    <CustodyPickupPanel
      offer={arranged}
      data={state(sender)}
      onChanged={vi.fn().mockResolvedValue(undefined)}
    />,
  );
  fireEvent.click(screen.getByRole('checkbox'));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Confirm handoff with MetaMask' }));
  });

  // The link confirmation is open; the page must not already say the handoff is confirmed.
  expect(submitProductionTransaction).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('Confirmed. Updating your shipment…')).toBeNull();
  expect(screen.getByText(/Confirmation 2 of 2/)).toBeTruthy();

  await act(async () => finishLink());
  expect(screen.getByText('Confirmed. Updating your shipment…')).toBeTruthy();
});
