import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import type { ReactElement } from 'react';
// @vitest-environment jsdom
vi.mock('../blockchain/transaction-progress', async (original) => ({
  ...(await original<typeof import('../blockchain/transaction-progress')>()),
  beginWorkflowProgress: vi.fn(() => ({ advance: vi.fn(), finish: vi.fn() })),
}));
import {
  act,
  cleanup,
  fireEvent,
  render as baseRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeShipmentQr } from '@tracechain/shared';
const render = (element: ReactElement) =>
  baseRender(element.type === MemoryRouter ? element : <MemoryRouter>{element}</MemoryRouter>);

it('returns from a direct receipt QR to the role-appropriate shipment list without damaging the QR or signing', async () => {
  function ReceiptDestination() {
    return <output aria-label="Receipt destination">{useLocation().pathname}</output>;
  }
  render(
    <MemoryRouter initialEntries={['/receive/shipment?v=1&chainId=31337&shipmentId=' + shipmentId]}>
      <ShipmentsWorkspace role="distributor" section="intake" initialShipmentId={shipmentId} />
      <ReceiptDestination />
    </MemoryRouter>,
  );
  await screen.findByRole('heading', { name: 'Custody intake' });
  fireEvent.click(screen.getByRole('button', { name: 'Back to shipments' }));
  await waitFor(() =>
    expect(screen.getByLabelText('Receipt destination').textContent).toBe('/distributor/arrivals'),
  );
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.sign).not.toHaveBeenCalled();
});
const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  prepare: vi.fn(),
  sign: vi.fn(),
  image: vi.fn(),
  camera: vi.fn(),
  offers: vi.fn(),
  media: vi.fn(),
  confirmed: vi.fn(),
  attach: vi.fn(),
  identity: vi.fn(),
}));
vi.mock('../auth/auth.api', async (original) => ({
  ...(await original<typeof import('../auth/auth.api')>()),
  getMyCompanyIdentity: () => mocks.identity() ?? Promise.reject(new Error('none')),
}));
vi.mock('../custody-transfers/qr-reader', () => ({
  ZxingTransferQrReader: class {
    decodeImage(file: File) {
      return mocks.image(file);
    }
    startCamera(...args: unknown[]) {
      return mocks.camera(...args);
    }
  },
  cameraErrorMessage: (cause: Error) => cause.message,
  qrImageErrorMessage: (cause: Error) => cause.message,
}));
vi.mock('./orders.api', () => ({
  CatalogueMediaError: class CatalogueMediaError extends Error {
    reason = 'missing';
  },
  deliveryIdentity: vi.fn(),
  fetchCatalogueMedia: mocks.media,
  getOrders: mocks.get,
  getCustodyOffers: mocks.offers,
  getCustodyOffer: vi.fn(),
  prepareLogistics: mocks.prepare,
  prepareOrder: mocks.prepare,
  invalidateLocationCaches: vi.fn(),
  getConfirmedCompanyLocation: mocks.confirmed,
  attachCompanyCredential: mocks.attach,
}));

vi.mock('../production-flow/production-flow.transaction', () => ({
  submitProductionTransaction: mocks.sign,
  WorkflowRefreshPendingError: class extends Error {},
}));
vi.mock('../product-traceability/ProductQrDisplay', () => ({
  ProductQrDisplay: () => <p>Print shipment label</p>,
}));
vi.mock('./DeliveryIdentityPanel', () => ({
  DeliveryIdentityPanel: () => <p>Optional Supplier company evidence</p>,
}));
import { ShipmentsWorkspace } from './ShipmentsWorkspace';
import type { OrdersState } from './orders.api';
const supplier = '0x2000000000000000000000000000000000000002',
  carrier = '0x3000000000000000000000000000000000000003';
const hash = (digit: string) => '0x' + digit.repeat(64);
const batchId = hash('1'),
  shipmentId = hash('2'),
  location = hash('3'),
  source = hash('4');
const ordersAddress = '0x1000000000000000000000000000000000000001';
const now = Math.floor(Date.now() / 1000);
const state: OrdersState = {
  actor: carrier,
  role: 'DISTRIBUTOR',
  chainId: 31337,
  ordersAddress,
  warehouseSupported: true,
  shipmentReviewSupported: true,
  catalogue: [
    {
      itemId: hash('5'),
      name: 'Actual flour',
      kind: 1,
      unit: 'kg',
      seller: supplier,
      batches: [batchId],
      batchDetails: [{ batchId, supplierAvailable: '100' }],
    },
  ],
  orders: [],
  shipments: [],
  locations: [
    { company: supplier, location: source, label: 'Supplier dispatch' },
    { company: carrier, location, label: 'Warehouse A' },
  ],
  logistics: {
    warehouses: [{ location, name: 'Warehouse A', distributor: carrier }],
    positions: [
      {
        positionId: hash('6'),
        batchId,
        supplier,
        distributor: carrier,
        location,
        quantity: '70',
        reserved: '20',
        available: '50',
        unit: 'kg',
        warehouseName: 'Warehouse A',
      },
    ],
    productStock: [],
    shipments: [
      {
        shipmentId,
        batchId,
        sender: supplier,
        recipient: carrier,
        senderName: 'Actual Supplier Company',
        recipientName: 'Actual Distributor Company',
        itemName: 'Actual flour',
        kind: 'ingredient',
        leg: 1,
        custodyDecision: 1,
        status: 1,
        quantity: '100',
        received: '0',
        unit: 'kg',
        vehicle: 'VAB 1234',
        fromLocation: source,
        toLocation: location,
        dispatchedAt: now - 120,
        recordedAt: now - 100,
        expectedAt: now + 3600,
        confirmedBy: supplier,
      },
    ],
  },
};
const manufacturer = '0x4000000000000000000000000000000000000004';
const manufacturerLocation = hash('7');

function arrangedDeliveryState() {
  const next = structuredClone(state);
  next.catalogue[0].batchReference = 'FLOUR-2026-001';
  next.locations.push({
    company: manufacturer,
    location: manufacturerLocation,
    label: 'Manufacturer receiving dock',
  });
  next.orders = [
    {
      orderId: hash('a'),
      itemId: hash('5'),
      seller: supplier,
      sellerName: 'Actual Supplier Company',
      buyer: manufacturer,
      buyerName: 'Actual Manufacturer Company',
      requested: '10',
      status: 1,
      expiresAt: now + 86_400,
      decision: { status: 1 },
      custodyOrder: {
        arranged: true,
        arrangedAt: now - 300,
        batchId,
        dispatched: '0',
        distributor: carrier,
        expectedAt: now + 7_200,
        location,
        pickupAt: now - 60,
        receivingLocation: manufacturerLocation,
        unit: 'kg',
        vehicle: 'WXY 7788',
        warehouseName: 'Warehouse A',
      },
    },
  ];
  return next;
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('VITE_PUBLIC_APP_URL', 'http://localhost:5173');
  mocks.get.mockResolvedValue(structuredClone(state));
  mocks.offers.mockResolvedValue({ offers: [] });
  mocks.prepare.mockResolvedValue({
    resultId: shipmentId,
    transaction: { chainId: 31337, to: ordersAddress, data: '0x', value: '0x0' },
  });
  mocks.sign.mockResolvedValue(undefined);
  mocks.media.mockRejectedValue(new Error('missing'));
  const qr = encodeShipmentQr({
    shipmentId: shipmentId as `0x${string}`,
    kind: 'ingredient',
    chainId: 31337,
    ordersAddress,
    publicAppUrl: 'http://localhost:5173',
  });
  mocks.image.mockResolvedValue(qr);
  mocks.camera.mockImplementation((_video, onScan) => {
    onScan(qr);
    return Promise.resolve(() => {});
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
describe('unified warehouse shipments', () => {
  it.each([
    ['supplier', 'ingredient', 'tracking'],
    ['manufacturer', 'ingredient', 'tracking'],
    ['manufacturer', 'product', 'tracking'],
    ['distributor', 'ingredient', 'intake'],
    ['distributor', 'product', 'intake'],
    ['distributor', 'ingredient', 'deliveries'],
    ['distributor', 'product', 'deliveries'],
    ['retailer', 'product', 'tracking'],
  ] as const)(
    'shares the compact %s %s shipment card in %s without extra requests',
    async (role, initialKind, section) => {
      const next = structuredClone(state);
      const actor =
        role === 'supplier' ? supplier : role === 'distributor' ? carrier : manufacturer;
      next.actor = actor;
      next.role = role.toUpperCase();
      next.catalogue[0].kind = initialKind === 'product' ? 2 : 1;
      const row = next.logistics!.shipments[0];
      row.kind = initialKind;
      row.leg = section === 'deliveries' ? 2 : 1;
      row.sender =
        section === 'deliveries' ||
        role === 'supplier' ||
        (role === 'manufacturer' && initialKind === 'product')
          ? actor
          : supplier;
      row.recipient = row.sender === actor ? manufacturer : actor;
      next.locations[0].address = '123 Full Street Address';
      mocks.get.mockResolvedValue(next);
      render(<ShipmentsWorkspace role={role} section={section} initialKind={initialKind} />);
      expect(await screen.findByText('Actual flour')).toBeTruthy();
      expect(document.querySelectorAll('.compact-shipment-card')).toHaveLength(1);
      expect(screen.getAllByRole('list', { name: 'Delivery progress' })).toHaveLength(1);
      expect(screen.getAllByRole('button', { name: 'View details' })).toHaveLength(1);
      expect(screen.queryByText('123 Full Street Address')).toBeNull();
      expect(document.querySelector('.shipment-journey__company')).toBeNull();
      expect(mocks.get).toHaveBeenCalledTimes(1);
      expect(mocks.sign).not.toHaveBeenCalled();
      expect(mocks.prepare).not.toHaveBeenCalled();
    },
  );
  it.each(['supplier', 'manufacturer', 'distributor', 'retailer'] as const)(
    'uses the same compact shipment list heading for %s without extra reads',
    async (role) => {
      render(<ShipmentsWorkspace role={role} />);
      await waitFor(() =>
        expect(screen.queryByRole('status', { name: 'Loading shipments' })).toBeNull(),
      );
      const title = {
        supplier: 'Shipments',
        manufacturer: 'Products leaving',
        distributor: 'Ingredients to Manufacturers',
        retailer: 'Products arriving',
      }[role];
      expect(screen.getAllByRole('heading', { name: title })).toHaveLength(1);
      expect(
        screen.queryByRole('heading', { name: /Ingredient shipments|Product shipments/ }),
      ).toBeNull();
      expect(mocks.get).toHaveBeenCalledTimes(1);
      expect(mocks.sign).not.toHaveBeenCalled();
    },
  );
  it.each([
    ['ingredient', 'Ingredients arriving'],
    ['product', 'Products leaving'],
  ] as const)(
    'keeps the Manufacturer %s header in place while loading and after records arrive',
    async (initialKind, title) => {
      let finish!: (value: typeof state) => void;
      mocks.get.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      render(<ShipmentsWorkspace role="manufacturer" initialKind={initialKind} />);
      const heading = screen.getByRole('heading', { name: title });
      expect(heading.closest('.workspace-page')).toBeTruthy();
      expect(screen.getByRole('status', { name: 'Loading shipments' })).toBeTruthy();
      await act(async () => finish(state));
      expect(screen.getByRole('heading', { name: title })).toBe(heading);
      expect(mocks.get).toHaveBeenCalledTimes(1);
      expect(mocks.sign).not.toHaveBeenCalled();
    },
  );
  it('keeps shipment cards visible during refresh and updates their authoritative progress without a transaction', async () => {
    render(<ShipmentsWorkspace role="distributor" section="intake" />);
    expect(await screen.findByText('Actual flour')).toBeTruthy();
    const card = document.querySelector('.shipment-card');
    let finish!: (value: typeof state) => void;
    mocks.get.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Refreshing…')).toBeTruthy();
    expect(screen.getByText('Actual flour')).toBeTruthy();
    expect(screen.queryByRole('status', { name: 'Loading shipments' })).toBeNull();
    const next = structuredClone(state);
    next.logistics!.shipments[0].status = 3;
    next.logistics!.shipments[0].receivedAt = now;
    await act(async () => finish(next));
    expect(document.querySelector('.shipment-card')).toBe(card);
    expect(
      within(screen.getByRole('list', { name: 'Delivery progress' })).getByRole('listitem', {
        name: 'Received: Complete',
      }),
    ).toBeTruthy();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });
  it.each([
    [2, 'Awaiting carrier acceptance', 'Current', 'Pending', 'Review delivery request'],
    [3, 'Awaiting dispatch', 'Current', 'Pending', 'Record dispatch'],
    [4, 'In transit', 'Complete', 'Pending', 'Waiting for Retailer to confirm receipt'],
    [5, 'Received by Retailer', 'Complete', 'Complete', 'No action required'],
    [6, 'Cancelled', 'Pending', 'Pending', 'No action required'],
  ])(
    'keeps product delivery stage %s truthful before a recorded shipment is discovered',
    async (stage, statusLabel, pickupState, receiptState, nextAction) => {
      const next = structuredClone(state);
      next.orders = [
        {
          orderId: hash('a'),
          itemId: hash('5'),
          seller: supplier,
          buyer: manufacturer,
          sellerName: 'Manufacturer One',
          buyerName: 'Retailer One',
          requested: '4',
          status: 1,
          expiresAt: now + 86400,
          productDelivery: {
            stage,
            distributor: carrier,
            fromLocation: source,
            toLocation: location,
          },
        },
      ];
      mocks.get.mockResolvedValue(next);
      render(<ShipmentsWorkspace role="distributor" section="deliveries" initialKind="product" />);
      const progress = await screen.findByRole('list', { name: 'Delivery progress' });
      expect(
        within(progress).getByRole('listitem', { name: `Pickup: ${pickupState}` }),
      ).toBeTruthy();
      expect(
        within(progress).getByRole('listitem', { name: `Received: ${receiptState}` }),
      ).toBeTruthy();
      expect(
        within(document.querySelector('.compact-shipment-card__actions') as HTMLElement).getByText(
          statusLabel,
        ),
      ).toBeTruthy();
      if (['Review delivery request', 'Record dispatch'].includes(nextAction))
        expect(screen.getByText(nextAction)).toBeTruthy();
      else expect(screen.queryByText(nextAction)).toBeNull();
      expect(mocks.prepare).not.toHaveBeenCalled();
      expect(mocks.sign).not.toHaveBeenCalled();
    },
  );
  it('does not infer arrival or receipt from a passed expected arrival time', async () => {
    const next = structuredClone(state);
    next.logistics!.shipments[0].expectedAt = now - 30;
    mocks.get.mockResolvedValue(next);
    render(
      <ShipmentsWorkspace role="distributor" section="intake" initialShipmentId={shipmentId} />,
    );
    const progress = await screen.findByRole('list', { name: 'Shipment progress' });
    expect(
      within(progress).getByText('In Transit').closest('li')?.classList.contains('is-current'),
    ).toBe(true);
    expect(
      within(progress).getByText('Arrived').closest('li')?.classList.contains('is-pending'),
    ).toBe(true);
    expect(
      within(progress).getByText('Received').closest('li')?.classList.contains('is-pending'),
    ).toBe(true);
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });
  it('verifies a receipt landing QR without a public URL setting and never auto-confirms receipt', async () => {
    vi.stubEnv('VITE_PUBLIC_APP_URL', undefined);
    const qr = encodeShipmentQr({
      shipmentId: shipmentId as `0x${string}`,
      kind: 'ingredient',
      chainId: 31337,
      ordersAddress,
      publicAppUrl: window.location.origin,
    });
    render(
      <ShipmentsWorkspace
        role="distributor"
        section="intake"
        initialShipmentId={shipmentId}
        initialQr={qr}
      />,
    );
    expect(await screen.findByText('Shipment QR verified successfully.')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Confirm receipt with MetaMask' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
  });
  it('renders the responsive custody-intake hierarchy with live names and a safe image fallback', async () => {
    render(
      <ShipmentsWorkspace role="distributor" section="intake" initialShipmentId={shipmentId} />,
    );

    expect(await screen.findByRole('heading', { name: 'Custody intake' })).toBeTruthy();
    const progress = screen.getByRole('list', { name: 'Shipment progress' });
    expect(within(progress).getAllByRole('listitem')).toHaveLength(4);
    for (const stage of ['Dispatched', 'In Transit', 'Arrived', 'Received'])
      expect(within(progress).getByText(stage)).toBeTruthy();
    expect(screen.getByText('Actual flour')).toBeTruthy();
    expect(screen.getByText('Actual Supplier Company')).toBeTruthy();
    expect(screen.getByText('Actual Distributor Company')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Ingredient image placeholder' })).toBeTruthy();
    expect(document.querySelector('.workspace-arrival-detail__columns')).toBeTruthy();

    const confirm = screen.getByRole('button', { name: 'Confirm receipt with MetaMask' });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    const technical = screen.getByText('Technical details').closest('details');
    expect(technical?.open).toBe(false);
  });

  it('shows the authenticated ingredient image when catalogue media is available', async () => {
    const next = structuredClone(state);
    next.catalogue[0].imagePath = '/catalogue/ingredients/actual/image';
    mocks.get.mockResolvedValue(next);
    mocks.media.mockResolvedValue(new Blob(['image'], { type: 'image/png' }));
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ingredient');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    render(
      <ShipmentsWorkspace role="distributor" section="intake" initialShipmentId={shipmentId} />,
    );

    const image = await screen.findByAltText('Actual flour');
    expect(screen.getByRole('status', { name: 'Loading Actual flour' })).toBeTruthy();
    fireEvent.load(image);
    expect(screen.getByRole('img', { name: 'Actual flour' })).toBeTruthy();
    expect(image.getAttribute('src')).toBe('blob:ingredient');
    expect(mocks.media).toHaveBeenCalledWith('/catalogue/ingredients/actual/image');
  });
  it('uses the accepted custody offer and requires scanning before both chain receipt confirmations', async () => {
    const next = structuredClone(state);
    next.logistics!.shipments[0].custodyDecision = 0;
    mocks.get.mockResolvedValue(next);
    mocks.offers.mockResolvedValue({
      offers: [
        {
          offerId: hash('a'),
          shipmentId,
          sender: supplier,
          distributor: carrier,
          status: 'DISPATCHED',
        },
      ],
    });
    render(
      <ShipmentsWorkspace role="distributor" section="intake" initialShipmentId={shipmentId} />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Scan package QR' }));
    const confirm = await screen.findByRole('button', { name: 'Confirm receipt with MetaMask' });
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Accept custody delivery' })).toBeNull();
    // Pre-filled with the quantity still expected; the receiver only corrects a difference.
    expect(
      (screen.getByLabelText('Quantity physically received (kg)') as HTMLInputElement).value,
    ).toBe('100');
    fireEvent.change(screen.getByLabelText('Quantity physically received (kg)'), {
      target: { value: '40' },
    });
    fireEvent.click(screen.getByLabelText(/I physically received/));
    fireEvent.click(confirm);
    await waitFor(() => expect(mocks.sign).toHaveBeenCalledTimes(2));
    expect(mocks.prepare.mock.calls.map(([input]) => input.action)).toEqual([
      'warehouse-decision',
      'shipment-receive',
    ]);
  });
  it('resumes receipt after rejecting step two without repeating confirmed custody acceptance', async () => {
    mocks.sign
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(
        Object.assign(new Error('Wallet request rejected'), { code: 'REJECTED' }),
      );
    const next = structuredClone(state);
    next.logistics!.shipments[0].custodyDecision = 0;
    mocks.get.mockResolvedValue(next);
    mocks.offers.mockResolvedValue({
      offers: [
        {
          offerId: hash('a'),
          shipmentId,
          sender: supplier,
          distributor: carrier,
          status: 'DISPATCHED',
        },
      ],
    });
    render(
      <ShipmentsWorkspace role="distributor" section="intake" initialShipmentId={shipmentId} />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Scan package QR' }));
    fireEvent.click(screen.getByLabelText(/I physically received/));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm receipt with MetaMask' }));
    await screen.findByText(
      'Custody accepted. Continue receipt when ready; acceptance will not be repeated.',
    );
    expect(mocks.sign).toHaveBeenCalledTimes(2);
    expect(
      screen.getByRole('button', { name: 'Confirm receipt with MetaMask' }).textContent,
    ).toContain('Continue receipt');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm receipt with MetaMask' }));
    await waitFor(() => expect(mocks.sign).toHaveBeenCalledTimes(3));
    expect(mocks.prepare.mock.calls.map(([input]) => input.action)).toEqual([
      'warehouse-decision',
      'shipment-receive',
      'shipment-receive',
    ]);
  });
  it('does not invite a second receipt when the first may already be sent', async () => {
    mocks.sign
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Confirmation is unavailable'));
    const next = structuredClone(state);
    next.logistics!.shipments[0].custodyDecision = 0;
    mocks.get.mockResolvedValue(next);
    mocks.offers.mockResolvedValue({
      offers: [
        {
          offerId: hash('a'),
          shipmentId,
          sender: supplier,
          distributor: carrier,
          status: 'DISPATCHED',
        },
      ],
    });
    render(
      <ShipmentsWorkspace role="distributor" section="intake" initialShipmentId={shipmentId} />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Scan package QR' }));
    fireEvent.click(screen.getByLabelText(/I physically received/));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm receipt with MetaMask' }));
    await waitFor(() => expect(mocks.sign).toHaveBeenCalledTimes(2));
    expect(
      screen.queryByText(
        'Custody accepted. Continue receipt when ready; acceptance will not be repeated.',
      ),
    ).toBeNull();
  });
  it('refreshes a confirmed handoff in place and opens tracking only on explicit request', async () => {
    const offerId = hash('a');
    const scheduled = {
      offerId,
      kind: 1,
      batchId: hash('5'),
      quantity: '100',
      unit: 'kg',
      sender: supplier,
      distributor: carrier,
      senderName: 'Supplier',
      distributorName: 'Distributor',
      itemName: 'Actual flour',
      fromLocation: hash('1'),
      toLocation: hash('2'),
      status: 'SCHEDULED',
      plannedShipmentId: shipmentId,
      pickupAt: now + 1800,
      expectedAt: now + 7200,
      vehicle: 'ABC123',
    };
    mocks.offers
      .mockResolvedValueOnce({ offers: [scheduled] })
      .mockResolvedValue({ offers: [{ ...scheduled, status: 'DISPATCHED', shipmentId }] });
    render(<ShipmentsWorkspace role="distributor" section="tracking" initialOfferId={offerId} />);
    await screen.findByText(/At pickup, check the TraceChain label/);
    expect(screen.queryByRole('button', { name: 'Refresh records' })).toBeNull();
    const initialReads = mocks.get.mock.calls.length;
    const initialOffers = mocks.offers.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('Handoff confirmed. View the shipment to track delivery.');
    expect(screen.queryByRole('heading', { name: 'Delivery tracking' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'View shipment' }));
    await screen.findByRole('heading', { name: 'Delivery tracking' });
    expect(mocks.offers).toHaveBeenCalledTimes(initialOffers + 1);
    const refreshedReads = mocks.get.mock.calls
      .slice(initialReads)
      .map((args) => JSON.stringify(args));
    expect(new Set(refreshedReads).size).toBe(refreshedReads.length);
    expect(mocks.sign).not.toHaveBeenCalled();
  });
  it('offers Distributor acceptance, rejection and Supplier proof separately from scanned receipt', async () => {
    const next = structuredClone(state);
    next.logistics!.shipments[0].custodyDecision = 0;
    next.logistics!.shipments[0].delivery = { stage: 2, distributor: carrier };
    mocks.get.mockResolvedValue(next);
    render(<ShipmentsWorkspace role="distributor" initialShipmentId={shipmentId} />);
    expect(await screen.findByRole('button', { name: 'Accept custody delivery' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reject custody delivery' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Manage Supplier credential request/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Scan package QR' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reject custody delivery' }));
    await waitFor(() =>
      expect(mocks.prepare).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'warehouse-decision', shipmentId, decision: 2 }),
      ),
    );
  });
  it('unlocks receipt through camera scanning without exposing a manual QR input', async () => {
    render(<ShipmentsWorkspace role="distributor" initialShipmentId={shipmentId} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Scan package QR' }));
    expect(
      await screen.findByRole('button', { name: 'Confirm receipt with MetaMask' }),
    ).toBeTruthy();
    expect(screen.queryByLabelText('Shipment QR link')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check label' })).toBeNull();
    expect(mocks.sign).not.toHaveBeenCalled();
  });
  it('shows an approved order the Supplier has not released, with nothing to dispatch', async () => {
    const next = arrangedDeliveryState();
    next.orders[0]!.custodyOrder.arranged = false;
    next.orders[0]!.delivery = { stage: 3, distributor: carrier };
    mocks.get.mockResolvedValue(next);
    render(<ShipmentsWorkspace role="distributor" section="deliveries" initialKind="ingredient" />);
    expect(await screen.findByText('Actual flour')).toBeTruthy();
    expect(screen.getByText('Waiting for Supplier to release')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Needs action\s*0/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Record dispatch' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'View details' }));
    expect(await screen.findByRole('heading', { name: 'Ingredient delivery review' })).toBeTruthy();
    expect(screen.getByText(/must release this approved order/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Record dispatch' })).toBeNull();
    expect(mocks.prepare).not.toHaveBeenCalled();
  });
  it('renders an actionable ingredient delivery card and requires review before dispatch', async () => {
    mocks.get.mockResolvedValue(arrangedDeliveryState());

    render(<ShipmentsWorkspace role="distributor" section="deliveries" initialKind="ingredient" />);

    expect(
      await screen.findByRole('heading', { name: 'Ingredients to Manufacturers' }),
    ).toBeTruthy();
    expect(
      screen.getByText('Awaiting dispatch', { selector: '.ingredient-summary-card span' }),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Awaiting dispatch/ })).toBeNull();
    expect(
      within(screen.getByRole('group', { name: 'Ingredient delivery status' })).getByRole(
        'button',
        { name: /Needs action\s*1/ },
      ),
    ).toBeTruthy();
    expect(screen.getByText('Actual flour')).toBeTruthy();
    expect(screen.queryByText('Actual Supplier Company')).toBeNull();
    expect(screen.queryByText('Actual Manufacturer Company')).toBeNull();
    expect(screen.queryByText(/FLOUR-2026-001/)).toBeNull();
    expect(screen.getByText('10 kg')).toBeTruthy();
    expect(screen.getByText('Manufacturer receiving dock')).toBeTruthy();
    expect(screen.getByText('WXY 7788')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Record dispatch' })).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Ingredient image placeholder' })).toBeTruthy();
    // Journey: from the Distributor's warehouse to the Manufacturer's destination.
    const journey = screen.getByLabelText('Shipment journey');
    expect(journey.textContent).toContain('Warehouse A');
    expect(journey.textContent).not.toContain('Actual Distributor Company');
    expect(journey.textContent).not.toContain('Actual Manufacturer Company');
    expect(screen.queryByText('No matching shipments')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Record physical dispatch' })).toBeNull();
    const needsAction = screen.getByRole('button', { name: /Needs action\s*1/ });
    fireEvent.click(needsAction);
    expect(needsAction.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getAllByRole('button', { name: 'View details' })[0]!);

    expect(await screen.findByRole('heading', { name: 'Ingredient delivery review' })).toBeTruthy();
    const progress = screen.getByRole('list', { name: 'Ingredient delivery progress' });
    for (const label of [
      'Supplier approved delivery',
      'Distributor dispatches',
      'In transit',
      'Manufacturer receives',
    ])
      expect(within(progress).getByText(label)).toBeTruthy();
    expect(
      screen.getByText(/Actual Supplier Company.*Warehouse A.*Actual Manufacturer Company/),
    ).toBeTruthy();
    expect(screen.getByText('Technical details').closest('details')?.open).toBe(false);
    expect(screen.queryByText(/requires confirmation in MetaMask/)).toBeNull();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();

    // Dispatch is recorded in place: the fields are on the review page and the button waits for them.
    expect(screen.getByLabelText(/Vehicle registration number/)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Record ingredient dispatch' })).toBeNull();
    expect(
      (screen.getByRole('button', { name: 'Record dispatch' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });
  it('shows the authenticated ingredient image in a delivery card', async () => {
    const next = arrangedDeliveryState();
    next.catalogue[0].imagePath = '/catalogue/ingredients/actual/image';
    mocks.get.mockResolvedValue(next);
    mocks.media.mockResolvedValue(new Blob(['image'], { type: 'image/png' }));
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:delivery-ingredient');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    render(<ShipmentsWorkspace role="distributor" section="deliveries" initialKind="ingredient" />);

    const image = await screen.findByAltText('Actual flour presentation image');
    fireEvent.load(image);
    expect(screen.getByRole('img', { name: 'Actual flour presentation image' })).toBeTruthy();
    expect(image.getAttribute('src')).toBe('blob:delivery-ingredient');
  });
  it('filters ingredient delivery records with summaries and status tabs', async () => {
    const next = arrangedDeliveryState();
    next.orders[0].custodyOrder.dispatched = '10';
    next.logistics!.shipments.push({
      shipmentId: hash('b'),
      orderId: hash('a'),
      batchId,
      sender: carrier,
      recipient: manufacturer,
      itemName: 'Actual flour',
      kind: 'ingredient',
      leg: 2,
      status: 1,
      quantity: '10',
      received: '0',
      unit: 'kg',
      vehicle: 'WXY 7788',
      fromLocation: location,
      toLocation: manufacturerLocation,
      dispatchedAt: now - 120,
      recordedAt: now - 100,
      expectedAt: now + 3_600,
    });
    mocks.get.mockResolvedValue(next);

    render(<ShipmentsWorkspace role="distributor" section="deliveries" initialKind="ingredient" />);

    // Only the status chip selects a status; summary cards are read-only.
    expect((await screen.findAllByRole('button', { name: /In transit\s*1/ })).length).toBe(1);
    const tab = within(screen.getByRole('group', { name: 'Ingredient delivery status' })).getByRole(
      'button',
      { name: /In transit\s*1/ },
    );
    fireEvent.click(tab);
    expect(screen.getByText(/SHP-BBBBBBBB/)).toBeTruthy();
    expect(screen.queryByText(/Track the shipment until it reaches the Manufacturer/)).toBeNull();

    expect(screen.queryByLabelText('Status')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    expect(screen.queryByLabelText('Status')).toBeNull();
    expect(screen.getByLabelText('Warehouse')).toBeTruthy();
    expect(screen.getByLabelText('Supplier')).toBeTruthy();
    expect(screen.getByLabelText('Manufacturer')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Manufacturer'), {
      target: { value: 'Actual Manufacturer Company' },
    });
    expect(screen.getByText(/SHP-BBBBBBBB/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Search deliveries'), {
      target: { value: 'not-a-delivery' },
    });
    expect(await screen.findByText('No deliveries match your filters.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findByText(/SHP-BBBBBBBB/)).toBeTruthy();
  });
  it('opens the existing dispatch form from the card without signing automatically', async () => {
    mocks.get.mockResolvedValue(arrangedDeliveryState());
    render(<ShipmentsWorkspace role="distributor" section="deliveries" initialKind="ingredient" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Record dispatch' }));

    expect(await screen.findByRole('heading', { name: 'Record ingredient dispatch' })).toBeTruthy();
    const progress = screen.getByRole('list', { name: 'Ingredient dispatch progress' });
    for (const label of [
      'Delivery arranged',
      'Route confirmed',
      'Record dispatch',
      'Manufacturer receives',
    ])
      expect(within(progress).getByText(label)).toBeTruthy();
    expect(screen.getByText('Dispatch summary')).toBeTruthy();
    expect(screen.getByText('Road dispatch details')).toBeTruthy();
    expect(screen.getByText('Actual quantity dispatched (kg)')).toBeTruthy();
    const companyRoute = screen.getByRole('list', { name: 'Dispatch company route' });
    expect(companyRoute.querySelectorAll('li')).toHaveLength(3);
    for (const participant of ['Supplier', 'Distributor', 'Manufacturer'])
      expect(within(companyRoute).getByText(participant)).toBeTruthy();
    const routePanel = screen.getByRole('heading', { name: 'Dispatch route' }).closest('section')!;
    expect(within(routePanel).getByText('Warehouse A')).toBeTruthy();
    expect(within(routePanel).getByText('Manufacturer receiving dock')).toBeTruthy();
    expect(
      within(routePanel).queryByRole('link', { name: /Manage Supplier credential request/ }),
    ).toBeNull();
    expect(
      within(routePanel).queryByRole('button', { name: 'Set up a missing location' }),
    ).toBeNull();
    expect(
      (screen.getByRole('button', { name: 'Confirm dispatch with MetaMask' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(screen.getByText('Technical details').closest('details')?.open).toBe(false);
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });
  it('shows when the Supplier stock arrived at this warehouse, without raw identifiers', async () => {
    const next = arrangedDeliveryState();
    next.orders[0]!.custodyOrder.positionId = hash('8');
    next.logistics!.shipments = [
      {
        shipmentId: hash('9'),
        kind: 'ingredient',
        leg: 1,
        positionId: hash('8'),
        sender: supplier,
        recipient: carrier,
        quantity: '40',
        received: '40',
        receivedAt: now - 3_600,
        dispatchedAt: now - 7_200,
        status: 3,
        unit: 'kg',
        batchId,
      },
    ];
    mocks.get.mockResolvedValue(next);
    render(<ShipmentsWorkspace role="distributor" section="deliveries" initialKind="ingredient" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Record dispatch' }));
    const route = await screen.findByRole('list', { name: 'Dispatch company route' });
    expect(within(route).getByText(/40 kg received at this warehouse on /)).toBeTruthy();
    expect(route.textContent).not.toContain('0x');
  });
  it('offers location setup only when the delivery route is incomplete', async () => {
    const next = arrangedDeliveryState();
    next.orders[0].custodyOrder.receivingLocation = '';
    mocks.get.mockResolvedValue(next);
    render(<ShipmentsWorkspace role="distributor" section="deliveries" initialKind="ingredient" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Record dispatch' }));

    const routePanel = (await screen.findByRole('heading', { name: 'Dispatch route' })).closest(
      'section',
    )!;
    expect(
      within(routePanel).getByRole('button', { name: 'Set up a missing location' }),
    ).toBeTruthy();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });
  it('uses safe timing and vehicle fallbacks on an unscheduled delivery', async () => {
    const next = arrangedDeliveryState();
    delete next.orders[0].custodyOrder.pickupAt;
    delete next.orders[0].custodyOrder.expectedAt;
    delete next.orders[0].custodyOrder.vehicle;
    mocks.get.mockResolvedValue(next);

    render(<ShipmentsWorkspace role="distributor" section="deliveries" initialKind="ingredient" />);

    await screen.findByText('Actual flour');
    expect(screen.queryByText('Planned pickup Not recorded')).toBeNull();
    expect(screen.queryByText('Expected arrival Not recorded')).toBeNull();
    expect(document.querySelector('.compact-shipment-card time')).toBeNull();
    expect(document.querySelector('.shipment-journey')).toBeTruthy();
  });
  it('shows the genuine ingredient-delivery empty state without a false shipment message', async () => {
    render(<ShipmentsWorkspace role="distributor" section="deliveries" initialKind="ingredient" />);

    expect(await screen.findByText('No ingredient deliveries yet.')).toBeTruthy();
    expect(screen.getByText('Approved Supplier orders will appear here.')).toBeTruthy();
    expect(screen.queryByText('No matching shipments')).toBeNull();
  });
  it('uses Supplier-specific tracking and no inbound acceptance controls', async () => {
    mocks.get.mockResolvedValue({ ...structuredClone(state), actor: supplier });
    render(<ShipmentsWorkspace role="supplier" initialShipmentId={shipmentId} />);
    expect(await screen.findByRole('heading', { name: 'Shipment tracking' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Accept custody delivery' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Scan package QR' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Send stock to custody' })).toBeTruthy();
  });
  it.each(['', hash('9')])(
    'renders a Manufacturer transfer safely without matching product stock (%s)',
    async (initialBatchId) => {
      mocks.get.mockResolvedValue({
        ...structuredClone(state),
        actor: supplier,
        role: 'MANUFACTURER',
      });
      render(
        <ShipmentsWorkspace
          role="manufacturer"
          initialView="transfer"
          initialBatchId={initialBatchId}
        />,
      );
      const dispatch = await screen.findByRole('button', {
        name: 'Confirm dispatch with MetaMask',
      });
      expect((dispatch as HTMLButtonElement).disabled).toBe(true);
      const locations = screen.getByLabelText('Dispatch location') as HTMLSelectElement;
      expect(locations.options).toHaveLength(1);
      expect(mocks.prepare).not.toHaveBeenCalled();
      expect(mocks.sign).not.toHaveBeenCalled();
    },
  );
  it.each(['ingredient', 'product'] as const)(
    'opens old standalone %s transfer entries as shipment lists',
    async (initialKind) => {
      render(
        <ShipmentsWorkspace role="distributor" initialKind={initialKind} initialView="transfer" />,
      );
      await screen.findByRole('heading', {
        name:
          initialKind === 'ingredient' ? 'Ingredients to Manufacturers' : 'Products to Retailers',
      });
      expect(screen.queryByLabelText('Transfer type')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Confirm dispatch with MetaMask' })).toBeNull();
      expect(screen.queryByText('1. Select stock or an approved order')).toBeNull();
      expect(mocks.prepare).not.toHaveBeenCalled();
      expect(mocks.sign).not.toHaveBeenCalled();
    },
  );
  it('keeps a received product detail without standalone onward-transfer actions', async () => {
    const next = structuredClone(state);
    Object.assign(next.logistics!.shipments[0], { kind: 'product', status: 2, unit: 'each' });
    mocks.get.mockResolvedValue(next);
    render(
      <ShipmentsWorkspace
        role="distributor"
        initialKind="product"
        initialShipmentId={shipmentId}
        initialView="transfer"
      />,
    );
    expect(await screen.findByRole('heading', { name: 'Delivery tracking' })).toBeTruthy();
    expect(screen.getByText('Actual flour')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Arrange onward transfer' })).toBeNull();
    expect(screen.queryByLabelText('Receiving company')).toBeNull();
    expect(screen.queryByText('1. Select stock or an approved order')).toBeNull();
    expect(screen.getByText('Technical details').closest('details')?.open).toBe(false);
    expect(document.querySelector('.workspace-arrival-detail__extras')).toBeNull();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });
  it('gives a following Manufacturer the credential section but no receipt action', async () => {
    const next = structuredClone(state);
    next.actor = '0x9000000000000000000000000000000000000009';
    next.role = 'MANUFACTURER';
    Object.assign(next.logistics!.shipments[0], {
      kind: 'product',
      status: 1,
      unit: 'each',
      credentialPanel: { resourceType: 'CUSTODY_TRANSFER', resourceId: shipmentId, items: [] },
    });
    mocks.get.mockResolvedValue(next);
    render(
      <ShipmentsWorkspace
        role="manufacturer"
        initialKind="product"
        initialShipmentId={shipmentId}
      />,
    );
    await screen.findByText('Actual flour');
    expect(document.querySelector('.workspace-arrival-detail__extras')).toBeTruthy();
    expect(screen.queryByText('Print shipment label')).toBeNull();
    expect(screen.queryByRole('button', { name: /Confirm receipt/ })).toBeNull();
    expect(screen.queryByText(/Receipt confirmation is not currently available/)).toBeNull();
  });
  it('keeps product dispatch behind a read-only shipment review', async () => {
    const next = structuredClone(state);
    next.orders = [
      {
        orderId: hash('a'),
        itemId: hash('5'),
        seller: supplier,
        sellerName: 'Actual Manufacturer',
        buyer: ordersAddress,
        buyerName: 'Actual Retailer',
        requested: '2',
        requestedBatch: batchId,
        deliveryReceivingLocation: location,
        productDelivery: { stage: 3, mode: 2, distributor: carrier },
      },
    ];
    next.catalogue[0].kind = 2;
    next.catalogue[0].batchReference = 'PRODUCT-001';
    next.catalogue[0].unit = 'each';
    next.catalogue[0].imagePath = '/catalogue/products/product-batch/image';
    mocks.get.mockResolvedValue(next);

    render(<ShipmentsWorkspace role="distributor" initialKind="product" />);

    const review = await screen.findByRole('button', { name: 'View details' });
    expect(screen.queryByText('No shipments yet')).toBeNull();
    await waitFor(() =>
      expect(mocks.media).toHaveBeenCalledWith('/catalogue/products/product-batch/image'),
    );
    expect(screen.queryByRole('button', { name: 'Confirm product pickup & dispatch' })).toBeNull();
    fireEvent.click(review);
    expect(
      await screen.findByRole('button', { name: 'Confirm product pickup & dispatch' }),
    ).toBeTruthy();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });
  it('re-reads only this order after its delivery panel attaches a credential', async () => {
    const next = structuredClone(state);
    next.actor = supplier;
    next.role = 'MANUFACTURER';
    next.catalogue[0].kind = 2;
    const order = (attached: boolean) => ({
      orderId: hash('a'),
      itemId: hash('5'),
      seller: supplier,
      buyer: ordersAddress,
      requested: '2',
      requestedBatch: batchId,
      productDelivery: { stage: 3, mode: 2, distributor: carrier },
      companyCredentials: [{ roleLabel: 'Manufacturer', wallet: supplier, attached }],
    });
    next.orders = [order(false)];
    mocks.identity.mockResolvedValue({
      identity: {
        lifecycleStatus: 'ACTIVE',
        registryCredentialId: '0x1',
        associatedWallet: supplier,
      },
    });
    mocks.attach.mockResolvedValue({});
    mocks.get.mockResolvedValue(next);
    render(
      <ShipmentsWorkspace role="manufacturer" initialKind="product" initialOrderId={hash('a')} />,
    );
    const attach = await screen.findByRole('switch', { name: /Attach my company credential/ });
    mocks.get.mockClear();
    mocks.get.mockImplementation((scope?: string) =>
      scope === 'order-detail'
        ? Promise.resolve({ ...next, orders: [order(true)] })
        : new Promise(() => undefined),
    );
    fireEvent.click(attach);
    await waitFor(() =>
      expect(screen.queryByRole('switch', { name: /Attach my company credential/ })).toBeNull(),
    );
    expect(mocks.get.mock.calls[0]).toEqual([
      'order-detail',
      { orderId: hash('a'), refresh: 'sync' },
    ]);
  });
  it('keeps custody inventory outside shipment navigation', async () => {
    render(<ShipmentsWorkspace role="distributor" />);
    await screen.findByRole('heading', { name: 'Ingredients to Manufacturers' });
    expect(screen.queryByRole('button', { name: 'Custody inventory' })).toBeNull();
    expect(screen.queryByText(/In custody: 70 kg/)).toBeNull();
  });
  it('requires an exact shipment label and explicit physical receipt before signing', async () => {
    render(
      <ShipmentsWorkspace role="distributor" section="intake" initialShipmentId={shipmentId} />,
    );
    await screen.findByText('VAB 1234');
    expect(
      (
        screen.getByRole('button', {
          name: 'Confirm receipt with MetaMask',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(screen.queryByLabelText('Shipment QR link')).toBeNull();
    const qr = encodeShipmentQr({
      shipmentId: shipmentId as `0x${string}`,
      kind: 'ingredient',
      chainId: 31337,
      ordersAddress,
      publicAppUrl: 'http://localhost:5173',
    });
    fireEvent.change(screen.getByLabelText('Upload QR image'), {
      target: { files: [new File(['qr'], 'label.png', { type: 'image/png' })] },
    });
    const confirm = (await screen.findByRole('button', {
      name: 'Confirm receipt with MetaMask',
    })) as HTMLButtonElement;
    expect(screen.getByText('Shipment QR verified · label.png')).toBeTruthy();
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Quantity physically received (kg)'), {
      target: { value: '40' },
    });
    fireEvent.click(screen.getByLabelText(/I physically received/));
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(mocks.prepare).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'shipment-receive',
          quantity: '40',
          shipmentId,
          qrPayload: qr,
        }),
      ),
    );
    expect(mocks.sign).toHaveBeenCalledTimes(1);
  });
  it('keeps receipt disabled when an initial label targets a different shipment', async () => {
    const qr = encodeShipmentQr({
      shipmentId: hash('7') as `0x${string}`,
      kind: 'ingredient',
      chainId: 31337,
      ordersAddress,
      publicAppUrl: 'http://localhost:5173',
    });
    render(<ShipmentsWorkspace role="distributor" initialShipmentId={shipmentId} initialQr={qr} />);
    await screen.findByRole('button', { name: 'Scan package QR' });
    expect(
      (screen.getByRole('button', { name: 'Confirm receipt with MetaMask' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(mocks.sign).not.toHaveBeenCalled();
  });
  it('distinguishes an unreadable QR image from a readable label for another shipment', async () => {
    render(
      <ShipmentsWorkspace role="distributor" section="intake" initialShipmentId={shipmentId} />,
    );
    const upload = await screen.findByLabelText('Upload QR image');
    mocks.image.mockRejectedValueOnce(new Error('No QR code was detected in the selected image.'));
    fireEvent.change(upload, {
      target: { files: [new File(['bad'], 'unreadable.png', { type: 'image/png' })] },
    });
    expect(await screen.findByText('No QR code was detected in the selected image.')).toBeTruthy();

    mocks.image.mockResolvedValueOnce(
      encodeShipmentQr({
        shipmentId: hash('7') as `0x${string}`,
        kind: 'ingredient',
        chainId: 31337,
        ordersAddress,
        publicAppUrl: 'http://localhost:5173',
      }),
    );
    fireEvent.change(upload, {
      target: { files: [new File(['qr'], 'different.png', { type: 'image/png' })] },
    });
    expect(await screen.findByText('This QR belongs to a different shipment.')).toBeTruthy();
    expect(
      (
        screen.getByRole('button', {
          name: 'Confirm receipt with MetaMask',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });
  it.each([
    [
      'a readable non-TraceChain QR',
      'https://example.com/not-a-tracechain-label',
      'The selected QR is not a valid TraceChain shipment label.',
    ],
    [
      'a shipment QR for another chain',
      encodeShipmentQr({
        shipmentId: shipmentId as `0x${string}`,
        kind: 'ingredient',
        chainId: 11_155_111,
        ordersAddress,
        publicAppUrl: 'http://localhost:5173',
      }),
      'This shipment QR is for a different blockchain network.',
    ],
    [
      'a shipment QR for another contract',
      encodeShipmentQr({
        shipmentId: shipmentId as `0x${string}`,
        kind: 'ingredient',
        chainId: 31_337,
        ordersAddress: '0x2000000000000000000000000000000000000002',
        publicAppUrl: 'http://localhost:5173',
      }),
      'This shipment QR belongs to a different Orders contract.',
    ],
  ])('rejects %s after image decoding', async (_case, decodedValue, expectedMessage) => {
    mocks.image.mockResolvedValue(decodedValue);
    render(
      <ShipmentsWorkspace role="distributor" section="intake" initialShipmentId={shipmentId} />,
    );
    const upload = await screen.findByLabelText('Upload QR image');
    fireEvent.change(upload, {
      target: { files: [new File(['qr'], 'readable.png', { type: 'image/png' })] },
    });

    expect(await screen.findByText(expectedMessage)).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Confirm receipt with MetaMask' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(mocks.sign).not.toHaveBeenCalled();
  });
  it('allows supplier to dispatch stock by choosing distributor without receiving location or vehicle', async () => {
    mocks.get.mockResolvedValue({
      ...structuredClone(state),
      actor: supplier,
      distributors: [{ wallet: carrier, companyName: 'Carrier Dist' }],
    });
    render(<ShipmentsWorkspace role="supplier" initialView="transfer" initialBatchId={batchId} />);
    await screen.findByRole('button', { name: 'Confirm dispatch with MetaMask' });
    expect(screen.getByLabelText(/On-chain Distributor/)).toBeTruthy();
    expect(screen.queryByLabelText(/Receiving location/)).toBeNull();
    expect(screen.queryByLabelText(/Vehicle registration number/)).toBeNull();
  });
  it('reads only the new shipment after a dispatch', async () => {
    mocks.get.mockResolvedValue({
      ...structuredClone(state),
      actor: supplier,
      distributors: [{ wallet: carrier, companyName: 'Carrier Dist' }],
    });
    mocks.prepare.mockResolvedValue({
      resultId: shipmentId,
      transaction: { chainId: 31337, to: carrier, data: '0x01', value: '0x0' },
    });
    mocks.sign.mockResolvedValue({ hash: hash('e'), blockNumber: 50 });
    render(<ShipmentsWorkspace role="supplier" initialView="transfer" initialBatchId={batchId} />);
    await screen.findByRole('button', { name: 'Confirm dispatch with MetaMask' });
    fireEvent.change(screen.getByLabelText(/On-chain Distributor/), { target: { value: carrier } });
    fireEvent.change(screen.getByLabelText(/Dispatch location/), { target: { value: source } });
    fireEvent.change(screen.getByLabelText(/Actual quantity dispatched/), {
      target: { value: '5' },
    });
    fireEvent.change(screen.getByLabelText(/Actual dispatch date and time/), {
      target: { value: '2026-01-01T10:00' },
    });
    fireEvent.change(screen.getByLabelText(/Expected arrival/), {
      target: { value: '2026-01-02T10:00' },
    });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm dispatch with MetaMask' }));
    await waitFor(() =>
      expect(mocks.get).toHaveBeenCalledWith('shipment-detail', {
        shipmentId,
        refresh: 'sync',
      }),
    );
    expect(mocks.get).not.toHaveBeenCalledWith(undefined, { refresh: true });
  });
});

function ShipmentRouteProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output aria-label="Shipment route">{location.search}</output>
      <button onClick={() => navigate(-1)}>Browser Back</button>
    </>
  );
}
it('opens a confirmed order shipment directly, deduplicates the list and supports browser Back', async () => {
  const next = structuredClone(state);
  next.catalogue[0].kind = 2;
  next.orders = [
    {
      orderId: hash('a'),
      seller: supplier,
      buyer: ordersAddress,
      itemId: hash('5'),
      requested: '100',
      productDelivery: { stage: 4, distributor: carrier, transferId: shipmentId },
    },
  ];
  Object.assign(next.logistics!.shipments[0], {
    kind: 'product',
    sender: carrier,
    recipient: ordersAddress,
    orderId: hash('a'),
  });
  mocks.get.mockResolvedValue(next);
  render(
    <MemoryRouter initialEntries={['/distributor/product-shipments?orderId=' + hash('a')]}>
      <ShipmentsWorkspace
        role="distributor"
        section="deliveries"
        initialKind="product"
        initialOrderId={hash('a')}
      />
      <ShipmentRouteProbe />
    </MemoryRouter>,
  );
  expect(await screen.findByRole('heading', { name: 'Delivery tracking' })).toBeTruthy();
  expect(screen.queryByText('Open product shipment & scanned Retailer receipt')).toBeNull();
  expect(screen.queryByRole('region', { name: 'Shipment records' })).toBeNull();
  await waitFor(() =>
    expect(screen.getByLabelText('Shipment route').textContent).toContain('shipmentId='),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Back to shipments' }));
  expect(await screen.findByRole('region', { name: 'Shipment records' })).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'View details' })).toHaveLength(1);
  expect(screen.queryByRole('heading', { name: 'Delivery tracking' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Browser Back' }));
  expect(await screen.findByRole('heading', { name: 'Delivery tracking' })).toBeTruthy();
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.sign).not.toHaveBeenCalled();
});

it('ignores an older upload failure, verifies the latest file and requires physical confirmation', async () => {
  const qr = encodeShipmentQr({
    shipmentId: shipmentId as `0x${string}`,
    kind: 'ingredient',
    chainId: 31337,
    ordersAddress,
    publicAppUrl: 'http://localhost:5173',
  });
  let rejectOld!: (error: Error) => void;
  mocks.image
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectOld = reject;
        }),
    )
    .mockResolvedValueOnce(qr);
  render(<ShipmentsWorkspace role="distributor" section="intake" initialShipmentId={shipmentId} />);
  const upload = await screen.findByLabelText('Upload QR image');
  fireEvent.change(upload, {
    target: { files: [new File(['old'], 'old.png', { type: 'image/png' })] },
  });
  fireEvent.change(upload, {
    target: { files: [new File(['new'], 'latest.png', { type: 'image/png' })] },
  });
  expect(await screen.findByText(/Shipment QR verified.*latest.png/)).toBeTruthy();
  rejectOld(new Error('old decoder crash'));
  await waitFor(() => expect(screen.queryByText('old decoder crash')).toBeNull());
  expect(
    (screen.getByRole('button', { name: 'Confirm receipt with MetaMask' }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.sign).not.toHaveBeenCalled();
});

it('shows Transaction confirmed — updating records on receipt refresh failure with read-only retry and no resend', async () => {
  const productShipmentId = '0x' + '55'.repeat(32);
  const qr = encodeShipmentQr({
    shipmentId: productShipmentId as `0x${string}`,
    kind: 'product',
    chainId: 31337,
    ordersAddress,
    publicAppUrl: 'http://localhost:5173',
  });
  const baseState = {
    actor: manufacturer,
    chainId: 31337,
    ordersAddress,
    warehouseSupported: true,
    shipmentReviewSupported: true,
    productDeliverySupported: true,
    locations: [{ location: 'loc-1', company: manufacturer, label: 'Retail Store' }],
    catalogue: [{ itemId: 'p1', name: 'Cocoa Bar', kind: 2, unit: 'each', batches: ['b1'] }],
    orders: [],
    logistics: {
      warehouses: [],
      positions: [],
      productStock: [],
      shipments: [
        {
          shipmentId: productShipmentId,
          kind: 'product',
          batchId: 'b1',
          sender: supplier,
          recipient: manufacturer,
          quantity: '5',
          received: '0',
          unit: 'each',
          status: 1,
          toLocation: 'loc-1',
        },
      ],
    },
  };
  mocks.get
    .mockResolvedValueOnce(baseState)
    .mockRejectedValueOnce(new Error('index lag'))
    .mockResolvedValueOnce({
      ...baseState,
      logistics: {
        ...baseState.logistics,
        shipments: [{ ...baseState.logistics.shipments[0], status: 3, received: '5' }],
      },
    });
  mocks.prepare.mockResolvedValue({
    transaction: { chainId: 31337, to: manufacturer, data: '0x03', value: '0x0' },
  });
  mocks.sign.mockResolvedValue({ hash: '0x' + 'ee'.repeat(32), blockNumber: 42 });

  render(
    <ShipmentsWorkspace
      role="retailer"
      initialKind="product"
      initialShipmentId={productShipmentId}
      initialQr={qr}
    />,
  );
  await screen.findByRole('button', { name: 'Confirm receipt with MetaMask' });
  fireEvent.change(screen.getByLabelText(/Quantity physically received/), {
    target: { value: '5' },
  });
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm receipt with MetaMask' }));

  expect(
    await screen.findByText(
      'Your transaction is confirmed. The latest details are taking longer to appear.',
    ),
  ).toBeTruthy();
  expect(mocks.sign).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(3));
  expect(mocks.sign).toHaveBeenCalledTimes(1);
});

it('shows confirmed-but-updating feedback, disables duplicate receipt submission on 503 refresh failure, and recovers on retry', async () => {
  const productShipmentId = hash('a');
  const qr = encodeShipmentQr({
    shipmentId: productShipmentId as `0x${string}`,
    kind: 'product',
    chainId: 31337,
    ordersAddress,
    publicAppUrl: 'http://localhost:5173',
  });
  const baseState = {
    ...state,
    actor: manufacturer,
    role: 'RETAILER',
    catalogue: [{ itemId: 'b1', kind: 2, name: 'Product A', unit: 'each', batches: ['b1'] }],
    logistics: {
      warehouses: [],
      positions: [],
      productStock: [],
      shipments: [
        {
          shipmentId: productShipmentId,
          kind: 'product',
          batchId: 'b1',
          sender: supplier,
          recipient: manufacturer,
          quantity: '5',
          received: '0',
          unit: 'each',
          status: 1,
          toLocation: 'loc-1',
        },
      ],
    },
  };
  mocks.get
    .mockResolvedValueOnce(baseState)
    .mockRejectedValueOnce(
      Object.assign(
        new Error(
          'Orders could not be loaded. Retry or ask the API operator to check the order service.',
        ),
        { status: 503, code: 'ORDER_SERVICE_UNAVAILABLE' },
      ),
    )
    .mockResolvedValueOnce({
      ...baseState,
      logistics: {
        ...baseState.logistics,
        shipments: [{ ...baseState.logistics.shipments[0], status: 2, received: '5' }],
      },
    });
  mocks.prepare.mockResolvedValue({
    transaction: { chainId: 31337, to: manufacturer, data: '0x03', value: '0x0' },
  });
  mocks.sign.mockResolvedValue({ hash: '0x' + 'dd'.repeat(32), blockNumber: 44 });

  render(
    <ShipmentsWorkspace
      role="retailer"
      initialKind="product"
      initialShipmentId={productShipmentId}
      initialQr={qr}
    />,
  );
  await screen.findByRole('button', { name: 'Confirm receipt with MetaMask' });
  fireEvent.change(screen.getByLabelText(/Quantity physically received/), {
    target: { value: '5' },
  });
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm receipt with MetaMask' }));

  expect(
    await screen.findByText(
      'Your transaction is confirmed. The latest details are taking longer to appear.',
    ),
  ).toBeTruthy();
  const confirmButton = screen.getByRole('button', {
    name: 'Confirm receipt with MetaMask',
  }) as HTMLButtonElement;
  expect(confirmButton.disabled).toBe(true);
  expect(mocks.sign).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  expect(await screen.findByText('Physical receipt has already been recorded.')).toBeTruthy();
  expect(mocks.sign).toHaveBeenCalledTimes(1);
});

it('redirects distributor custody intake back to Incoming stock after receipt confirmation', async () => {
  const qr = encodeShipmentQr({
    shipmentId: shipmentId as `0x${string}`,
    kind: 'ingredient',
    chainId: 31337,
    ordersAddress,
    publicAppUrl: 'http://localhost:5173',
  });
  mocks.image.mockResolvedValue(qr);
  mocks.prepare.mockResolvedValue({
    transaction: { chainId: 31337, to: carrier, data: '0x04', value: '0x0' },
  });
  mocks.sign.mockResolvedValue({ hash: '0x' + 'ff'.repeat(32), blockNumber: 45 });

  render(
    <MemoryRouter initialEntries={[`/distributor/arrivals?shipmentId=${shipmentId}`]}>
      <ShipmentRouteProbe />
      <ShipmentsWorkspace role="distributor" section="intake" initialShipmentId={shipmentId} />
    </MemoryRouter>,
  );

  const upload = await screen.findByLabelText('Upload QR image');
  fireEvent.change(upload, {
    target: { files: [new File(['qr'], 'readable.png', { type: 'image/png' })] },
  });
  await screen.findByLabelText(/I physically received/);
  fireEvent.click(screen.getByLabelText(/I physically received/));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm receipt with MetaMask' }));

  await waitFor(() => expect(mocks.sign).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.getByLabelText('Shipment route').textContent).toBe(''));
  expect(screen.queryAllByText('Confirmed. Updating your shipment…').length).toBeLessThanOrEqual(1);
});

it('renders a single Refresh button on product delivery order detail views', async () => {
  const deliveryOrderId = hash('d');
  const next = structuredClone(state);
  next.catalogue[0].kind = 2;
  next.orders = [
    {
      orderId: deliveryOrderId,
      seller: manufacturer,
      buyer: ordersAddress,
      itemId: hash('5'),
      requested: '10',
      expiresAt: '2000000000',
      productDelivery: { stage: 3, mode: 1, distributor: carrier },
    },
  ];
  mocks.get.mockResolvedValueOnce(next);
  render(
    <MemoryRouter initialEntries={[`/distributor/product-shipments?orderId=${deliveryOrderId}`]}>
      <ShipmentsWorkspace
        role="distributor"
        initialKind="product"
        initialOrderId={deliveryOrderId}
      />
    </MemoryRouter>,
  );
  await screen.findByRole('heading', { name: 'Product delivery review' });
  expect(screen.getByLabelText('Product delivery progress')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Refresh' })).toHaveLength(1);
});

it('shows a registered warehouse from its own read while the list is still loading', async () => {
  const added = hash('a');
  mocks.get.mockReset().mockResolvedValueOnce(structuredClone(state));
  mocks.get.mockReturnValue(new Promise(() => undefined));
  mocks.prepare.mockResolvedValue({
    resultId: added,
    transaction: { chainId: 31337, to: ordersAddress, data: '0x', value: '0x0' },
  });
  mocks.sign.mockResolvedValueOnce({ hash: hash('b') }).mockResolvedValueOnce({ hash: hash('c') });
  mocks.confirmed.mockResolvedValue({
    wallet: carrier,
    chainId: 31337,
    contractAddress: ordersAddress,
    location: { location: added, label: 'Cold store', warehouse: true },
  });
  render(<ShipmentsWorkspace role="distributor" initialView="locations" />);
  await screen.findByRole('heading', { name: 'Register a warehouse' });
  fireEvent.change(screen.getByLabelText(/Location name/), { target: { value: 'Cold store' } });
  fireEvent.change(screen.getByLabelText(/receiving address/), { target: { value: '1 Road' } });
  fireEvent.click(screen.getByRole('button', { name: 'Register location' }));
  await screen.findByText('Location registered successfully.');
  expect(screen.getAllByText(/Cold store/).length).toBeGreaterThan(0);
  expect(mocks.sign).toHaveBeenCalledTimes(2);
  expect(mocks.confirmed).toHaveBeenCalledExactlyOnceWith(
    added,
    hash('b'),
    hash('c'),
    expect.any(AbortSignal),
  );
  expect(mocks.get).toHaveBeenCalledTimes(2);
});
