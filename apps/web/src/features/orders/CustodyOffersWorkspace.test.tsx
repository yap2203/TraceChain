// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  orders: vi.fn(),
  create: vi.fn(),
  act: vi.fn(),
  prepare: vi.fn(),
  linkShipment: vi.fn(),
  sign: vi.fn(),
  identity: vi.fn(),
  requestVp: vi.fn(),
  verifyVp: vi.fn(),
  companyIdentity: vi.fn(),
  pendingBlock: vi.fn(),
}));
vi.mock('../blockchain/min-block', async (original) => ({
  ...(await original<typeof import('../blockchain/min-block')>()),
  pendingMinBlock: api.pendingBlock,
}));
vi.mock('./orders.api', () => ({
  getCustodyOffers: api.list,
  getCustodyOffer: api.get,
  getOrders: api.orders,
  createCustodyOffer: api.create,
  actCustodyOffer: api.act,
  prepareCustodyOffer: api.prepare,
  linkCustodyOfferShipment: api.linkShipment,
  deliveryIdentity: api.identity,
  requestCustodyCredentialVp: api.requestVp,
  getUnavailableVpClaims: vi.fn().mockResolvedValue([]),
  verifyCustodyCredentialVp: api.verifyVp,
  attachCompanyCredential: vi.fn(),
}));
vi.mock('../auth/auth.api', () => ({
  getMyCompanyIdentity: api.companyIdentity,
}));
vi.mock('../production-flow/production-flow.transaction', () => ({
  submitProductionTransaction: api.sign,
}));
vi.mock('../product-traceability/ProductQrDisplay', () => ({
  ProductQrDisplay: () => <p>Shipment QR label</p>,
}));
import { CustodyOffersWorkspace } from './CustodyOffersWorkspace';
const sender = '0x1000000000000000000000000000000000000001',
  distributor = '0x2000000000000000000000000000000000000002',
  offerId = '0x' + '12'.repeat(32);
let offer: any;
it('retains the list header and retry control without claiming an empty inbox when loading fails', async () => {
  api.list.mockRejectedValueOnce(new Error('Custody service unavailable'));
  render(
    <MemoryRouter>
      <CustodyOffersWorkspace role="distributor" receiver />
    </MemoryRouter>,
  );
  expect(await screen.findByText('Custody service unavailable')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Custody offers' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Refresh' }).hasAttribute('disabled')).toBe(false);
  expect(screen.queryByText('No custody offers')).toBeNull();
  expect(screen.queryByText('0 offers')).toBeNull();
  expect(api.sign).not.toHaveBeenCalled();
});
beforeEach(() => {
  // The single-offer read used for reconciliation answers from the same fake list.
  api.get.mockImplementation(async (id: string) => {
    const { offers } = await api.list();
    const found = offers.find((entry: any) => entry.offerId.toLowerCase() === id.toLowerCase());
    if (!found) throw Object.assign(new Error('Not found'), { status: 404 });
    return { offer: found };
  });
  offer = {
    offerId,
    kind: 1,
    batchId: 'actual-batch',
    quantity: '25',
    unit: 'kg',
    sender,
    distributor,
    senderName: 'Actual Supplier',
    distributorName: 'Actual Distributor',
    itemName: 'Actual ingredient',
    fromLocation: 'factory',
    toLocation: 'warehouse',
    fromLocationName: 'Actual source site',
    toLocationName: 'Actual warehouse',
    expiresAt: Math.floor(Date.now() / 1000) + 86400,
    status: 'REQUESTED',
  };
  api.list.mockImplementation(async () => ({ offers: [structuredClone(offer)] }));
  api.orders.mockResolvedValue({
    actor: distributor,
    role: 'DISTRIBUTOR',
    orders: [],
    catalogue: [],
    locations: [],
    logistics: { warehouses: [] },
  });
  api.act.mockImplementation(async (_id, input) => {
    offer.status = input.action === 'reject' ? 'REJECTED' : 'SCHEDULED';
    if (input.pickupAt) offer.pickupAt = input.pickupAt;
    return { offer };
  });
  api.prepare.mockResolvedValue({ transaction: { to: 'registry' }, resultId: 'shipment' });
  api.companyIdentity.mockRejectedValue(new Error('No active company credential'));
  api.sign.mockResolvedValue({});
  api.identity.mockResolvedValue({ status: 'NOT_REQUESTED' });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
function show(receiver = true) {
  return render(
    <MemoryRouter initialEntries={['/?offerId=' + offerId]}>
      <CustodyOffersWorkspace role={receiver ? 'distributor' : 'supplier'} receiver={receiver} />
    </MemoryRouter>,
  );
}

const pickupValue = (hours = 1) => {
  const date = new Date(Date.now() + hours * 3600000);
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
  return date.toISOString().slice(0, 16);
};
it('refreshes a new Manufacturer product offer into the Distributor inbox without signing in again', async () => {
  api.list.mockResolvedValueOnce({ offers: [] });
  offer.kind = 2;
  offer.itemName = 'Manufacturer product';
  offer.senderName = 'Actual Manufacturer';
  render(
    <MemoryRouter>
      <CustodyOffersWorkspace role="distributor" receiver />
    </MemoryRouter>,
  );
  await screen.findByText('Offers from Suppliers and Manufacturers will appear here.');
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByText('Manufacturer product');
  expect(screen.getByText('Actual Manufacturer')).toBeTruthy();
  expect(screen.getAllByText('Manufacturer product')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Take action' }));
  expect(
    await screen.findByRole('button', { name: 'Accept with pickup arrangement' }),
  ).toBeTruthy();
  expect(api.create).not.toHaveBeenCalled();
  expect(api.sign).not.toHaveBeenCalled();
});

const fillArrangement = () => {
  fireEvent.change(screen.getByLabelText(/Planned custody pickup/), {
    target: { value: pickupValue(1) },
  });
  fireEvent.change(screen.getByLabelText(/Pickup vehicle registration/), {
    target: { value: 'vab 1234' },
  });
  fireEvent.change(screen.getByLabelText(/Expected warehouse arrival/), {
    target: { value: pickupValue(5) },
  });
};
const supplierState = {
  actor: sender,
  role: 'SUPPLIER',
  orders: [],
  catalogue: [],
  locations: [],
  logistics: { warehouses: [] },
};
it('accepts only together with a pickup time, completing the offer without moving inventory', async () => {
  show();
  await screen.findByText('Actual ingredient');
  expect(screen.getByRole('heading', { name: 'Custody offer' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Back to custody offers' }).getAttribute('href')).toBe(
    '/distributor/intake',
  );
  const accept = await screen.findByRole('button', { name: 'Accept with pickup arrangement' });
  expect((accept as HTMLButtonElement).disabled).toBe(true);
  fillArrangement();
  await waitFor(() => expect((accept as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(accept);
  await waitFor(() =>
    expect(api.act).toHaveBeenCalledWith(
      offerId,
      expect.objectContaining({
        action: 'accept',
        pickupAt: expect.any(Number),
        vehicle: 'VAB 1234',
        expectedAt: expect.any(Number),
      }),
    ),
  );
  expect(await screen.findByRole('button', { name: 'Open shipment' })).toBeTruthy();
  expect(screen.getByText(/Custody offer complete/)).toBeTruthy();
  expect(api.prepare).not.toHaveBeenCalled();
  expect(api.sign).not.toHaveBeenCalled();
});
it('explains a pickup time that has already passed instead of silently disabling accept', async () => {
  show();
  await screen.findByRole('button', { name: 'Accept with pickup arrangement' });
  fillArrangement();
  fireEvent.change(screen.getByLabelText(/Planned custody pickup/), {
    target: { value: '2020-01-01T10:00' },
  });
  expect(await screen.findByText(/This time has passed/)).toBeTruthy();
  expect(
    (screen.getByRole('button', { name: 'Accept with pickup arrangement' }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});
it('omits the legacy Request sender company evidence box when no legacy request exists', async () => {
  show();
  await screen.findByRole('button', { name: 'Accept with pickup arrangement' });
  expect(screen.queryByRole('link', { name: 'Request sender company evidence' })).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
});
it('disables accept and reject until requested company evidence is verified', async () => {
  api.identity.mockResolvedValue({
    status: 'PRESENTED',
    expiresAt: Math.floor(Date.now() / 1000) + 600,
  });
  show();
  await screen.findByText(/available after the requested company evidence is verified/);
  expect(
    (screen.getByRole('button', { name: 'Accept with pickup arrangement' }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect((screen.getByRole('button', { name: 'Reject offer' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  expect(screen.getByRole('link', { name: 'View in Evidence exchange' })).toBeTruthy();
});
it('reports an expired company request and lets the Distributor request again or decide', async () => {
  api.identity.mockResolvedValue({
    status: 'REQUESTED',
    expiresAt: Math.floor(Date.now() / 1000) - 60,
  });
  show();
  expect(await screen.findByText(/The company identity request has expired/)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Request company evidence again' })).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Reject offer' }) as HTMLButtonElement).disabled).toBe(
    false,
  );
  fillArrangement();
  await waitFor(() =>
    expect(
      (screen.getByRole('button', { name: 'Accept with pickup arrangement' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false),
  );
});
it('presents the Supplier custody request detail as a two-step offer', async () => {
  api.orders.mockResolvedValue(supplierState);
  show(false);
  await screen.findByRole('heading', { name: 'Custody offer' });
  expect(screen.getByRole('link', { name: 'Back to custody offers' }).getAttribute('href')).toBe(
    '/supplier/transfers',
  );
  const timeline = screen.getByRole('list', { name: 'Custody offer progress' });
  const stages = within(timeline).getAllByRole('listitem');
  expect(stages).toHaveLength(2);
  expect(stages[0]?.classList.contains('is-complete')).toBe(true);
  expect(stages[1]?.getAttribute('aria-current')).toBe('step');
  expect(
    screen.getByText('Waiting for Actual Distributor to accept with a pickup time, or reject.'),
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Accept with pickup arrangement' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Confirm handoff with MetaMask' })).toBeNull();
  const technical = screen.getByText('Technical details').closest('details');
  expect(technical?.open).toBe(false);
});
it('rejects a custody offer without a dispatch or stock transaction', async () => {
  show();
  const reject = await screen.findByRole('button', { name: 'Reject offer' });
  await waitFor(() => expect((reject as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(reject);
  await screen.findByText('Custody offer rejected. No stock moved.');
  expect(api.sign).not.toHaveBeenCalled();
  expect(api.prepare).not.toHaveBeenCalled();
});
it('keeps expired offers visible without actionable controls', async () => {
  offer.status = 'EXPIRED';
  api.orders.mockResolvedValue(supplierState);
  show(false);
  expect(
    await screen.findByText(
      'This custody offer expired before pickup was arranged. No stock moved.',
    ),
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Accept with pickup arrangement' })).toBeNull();
});
it('sends the sender to Shipments for the label and handoff once pickup is arranged', async () => {
  api.orders.mockResolvedValue(supplierState);
  offer.status = 'SCHEDULED';
  offer.pickupAt = Math.floor(Date.now() / 1000) + 3600;
  show(false);
  expect(
    await screen.findByText(/Print the label and confirm the handoff in Shipments/),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Open shipment' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Confirm handoff with MetaMask' })).toBeNull();
});

it('shows the validated Manufacturer balance for the selected production pickup location', async () => {
  api.list.mockResolvedValue({ offers: [] });
  api.orders.mockResolvedValue({
    actor: sender,
    role: 'MANUFACTURER',
    orders: [],
    catalogue: [
      {
        active: true,
        archived: false,
        batches: ['fresh-product'],
        itemId: 'product-item',
        kind: 2,
        name: 'Fresh finished product',
        seller: sender,
        unit: 'units',
      },
    ],
    locations: [{ company: sender, label: 'Main production floor', location: 'factory' }],
    logistics: {
      productStock: [
        {
          available: '123',
          batchId: 'fresh-product',
          initialized: false,
          locations: [],
          productionLocation: 'factory',
          tracked: false,
        },
      ],
      warehouses: [{ distributor, location: 'warehouse', name: 'Actual Distributor warehouse' }],
    },
  });
  render(
    <MemoryRouter>
      <CustodyOffersWorkspace role="manufacturer" />
    </MemoryRouter>,
  );

  // Stock is chosen in the shared picker dialog, which shows availability per batch.
  fireEvent.click(await screen.findByRole('button', { name: /Choose stock/ }));
  const option = screen.getByRole('button', { name: /Fresh finished product/ });
  expect(option.textContent).toContain('Available: 123 units');
  fireEvent.click(option);
  fireEvent.click(screen.getByRole('button', { name: 'Use this stock' }));
  expect(screen.getByRole('button', { name: 'Change' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Choose pickup location/ }));
  const site = screen.getByRole('button', { name: /Main production floor/ });
  expect(site.textContent).toContain('Available here: 123 units');
  fireEvent.click(site);
  fireEvent.click(screen.getByRole('button', { name: 'Use this location' }));

  expect((await screen.findByText(/Available at this pickup location:/)).textContent).toBe(
    'Available at this pickup location: 123 units',
  );
  expect(api.create).not.toHaveBeenCalled();
});

it('shows Supplier and Manufacturer handovers once each, including ones with no saved offer', async () => {
  const supplierWallet = sender,
    manufacturer = '0x3000000000000000000000000000000000000003';
  const shipment = (shipmentId: string, extra: Record<string, unknown>) => ({
    shipmentId,
    quantity: '40',
    unit: 'kg',
    dispatchedAt: 1_790_000_000,
    receivedAt: 1_790_000_100,
    recipient: distributor,
    ...extra,
  });
  api.list.mockResolvedValue({
    offers: [
      {
        ...offer,
        kind: 2,
        sender: manufacturer,
        senderName: 'Actual Manufacturer',
        itemName: 'Actual product',
        shipmentId: 'product-handover',
        status: 'RECEIVED',
      },
    ],
  });
  api.orders.mockResolvedValue({
    actor: distributor,
    role: 'DISTRIBUTOR',
    orders: [],
    catalogue: [],
    locations: [],
    shipments: [],
    logistics: {
      warehouses: [],
      positions: [],
      shipments: [
        shipment('product-handover', { kind: 'product', sender: manufacturer, status: 2 }),
        shipment('ingredient-handover', {
          kind: 'ingredient',
          leg: 1,
          sender: supplierWallet,
          senderName: 'Actual Supplier',
          itemName: 'Chain ingredient',
          status: 3,
        }),
        shipment('onward', { kind: 'ingredient', leg: 2, itemName: 'Onward leg', status: 3 }),
        shipment('to-retailer', {
          kind: 'product',
          sender: distributor,
          recipient: manufacturer,
          itemName: 'Retailer goods',
          status: 2,
        }),
      ],
    },
  });
  render(
    <MemoryRouter>
      <CustodyOffersWorkspace role="distributor" receiver />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: /History\s*2/ }));
  expect(screen.getByText('Chain ingredient')).toBeTruthy();
  expect(screen.getByText('Actual product')).toBeTruthy();
  expect(screen.getByText('Supplier')).toBeTruthy();
  expect(screen.getByText('Manufacturer')).toBeTruthy();
  expect(screen.queryByText('Onward leg')).toBeNull();
  expect(screen.queryByText('Retailer goods')).toBeNull();
  expect(screen.getByRole('table').textContent).not.toContain('0x');
});

it('uses scoped orders reads for sender browse and distributor shipment-workspace views', async () => {
  api.list.mockResolvedValue({ offers: [] });
  api.orders.mockResolvedValue({
    actor: sender,
    chainId: 31337,
    ordersAddress: '0x3000000000000000000000000000000000000003',
    catalogue: [],
    locations: [],
    orders: [],
    logistics: { warehouses: [], positions: [], productStock: [], shipments: [] },
  });
  const first = render(
    <MemoryRouter>
      <CustodyOffersWorkspace role="manufacturer" />
    </MemoryRouter>,
  );
  await waitFor(() => expect(api.orders).toHaveBeenCalledWith('browse'));
  first.unmount();

  api.orders.mockClear();
  render(
    <MemoryRouter>
      <CustodyOffersWorkspace role="distributor" receiver />
    </MemoryRouter>,
  );
  await waitFor(() => expect(api.orders).toHaveBeenCalledWith('shipment-workspace'));
});

it('signs prepared custody-offer transactions and lets the sender cancel active offers', async () => {
  const tx = { to: sender, data: '0xabcd', chainId: 31337, value: '0x0' };
  const cancelled = { ...offer, status: 'CANCELLED' };
  api.list.mockResolvedValueOnce({ offers: [offer] }).mockResolvedValue({ offers: [cancelled] });
  api.orders.mockResolvedValue({
    actor: sender,
    chainId: 31337,
    ordersAddress: '0x3000000000000000000000000000000000000003',
    catalogue: [],
    locations: [],
    orders: [],
    logistics: { warehouses: [], positions: [], productStock: [], shipments: [] },
  });
  api.act.mockResolvedValueOnce({ offer: cancelled, transaction: tx });
  api.sign.mockResolvedValueOnce({ hash: '0x' + '11'.repeat(32) });

  render(
    <MemoryRouter initialEntries={[`/?offerId=${offer.offerId}`]}>
      <CustodyOffersWorkspace role="supplier" />
    </MemoryRouter>,
  );

  fireEvent.click(await screen.findByRole('button', { name: 'Cancel offer' }));
  await waitFor(() => expect(api.act).toHaveBeenCalledWith(offer.offerId, { action: 'cancel' }));
  await waitFor(() => expect(api.sign).toHaveBeenCalledWith(tx, sender));
  expect(
    await screen.findByText('Custody offer cancelled. No stock moved.', {}, { timeout: 5000 }),
  ).toBeTruthy();
  expect(api.orders).toHaveBeenCalledTimes(1);
  // Reconciliation reads only the affected offer, not the whole list.
  expect(api.get).toHaveBeenCalledWith(offer.offerId, { refresh: true });
});

it('follows a confirmed cancel with a background list that cannot put the old offer back', async () => {
  const tx = { to: sender, data: '0xabcd', chainId: 31337, value: '0x0' };
  let answer!: (value: unknown) => void;
  api.list.mockResolvedValueOnce({ offers: [offer] }).mockReturnValue(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  api.get.mockResolvedValue({ offer: { ...offer, status: 'CANCELLED' } });
  api.orders.mockResolvedValue(supplierState);
  api.act.mockResolvedValueOnce({ offer, transaction: tx });
  show(false);
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel offer' }));
  // The action finishes while the list is still loading.
  expect(await screen.findByText('Custody offer cancelled. No stock moved.')).toBeTruthy();
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  // The index has not proven the receipt block, so this answer predates the cancel.
  api.pendingBlock.mockReturnValue(7);
  await act(async () => answer({ offers: [offer] }));
  expect(screen.queryByRole('button', { name: 'Cancel offer' })).toBeNull();
});

it('pre-selects the batch from ?batchId= when navigating from My ingredients', async () => {
  const batchId = '0x' + 'aa'.repeat(32);
  const supplierWallet = '0x1111111111111111111111111111111111111111';
  api.list.mockResolvedValue({ offers: [] });
  api.orders.mockResolvedValue({
    actor: supplierWallet,
    role: 'SUPPLIER',
    catalogue: [
      {
        itemId: 'item-1',
        kind: 1,
        active: true,
        seller: supplierWallet,
        name: 'Organic Cocoa',
        unit: 'kg',
        batches: [batchId],
        batchDetails: [{ batchId, status: 1, supplierAvailable: '120', expiresAt: 2_000_000_000 }],
      },
    ],
    locations: [],
    orders: [],
    logistics: { warehouses: [], positions: [], productStock: [], shipments: [] },
  });

  render(
    <MemoryRouter initialEntries={[`/supplier/transfers?batchId=${batchId}`]}>
      <CustodyOffersWorkspace role="supplier" />
    </MemoryRouter>,
  );

  expect(await screen.findByText(/Organic Cocoa/)).toBeTruthy();
  expect(screen.getByText(/New custody offer/)).toBeTruthy();
});

it('allows Supplier to create a custody offer with or without attaching Company credential', async () => {
  cleanup();
  const batchId = '0x' + 'aa'.repeat(32);
  const fromLoc = '0x' + 'bb'.repeat(32);
  const warehouseLoc = '0x' + 'cc'.repeat(32);
  const supplierWallet = '0x1111111111111111111111111111111111111111';
  const credId = '0x' + 'dd'.repeat(32);

  api.companyIdentity.mockResolvedValue({
    identity: {
      companyName: 'Cocoa Co',
      role: 'SUPPLIER',
      companyRegistrationNumber: 'REG-1',
      issuerName: 'Trace Authority',
      issuerDid: 'did:ethr:authority',
      issuedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2027-01-01T00:00:00.000Z',
      associatedWallet: supplierWallet,
      subjectDid: 'did:ethr:supplier',
      lifecycleStatus: 'ACTIVE',
      registryCredentialId: credId,
    },
  });
  api.list.mockResolvedValue({ offers: [] });
  api.orders.mockResolvedValue({
    actor: supplierWallet,
    role: 'SUPPLIER',
    catalogue: [
      {
        itemId: 'item-1',
        kind: 1,
        active: true,
        seller: supplierWallet,
        name: 'Organic Cocoa',
        unit: 'kg',
        batches: [batchId],
        batchDetails: [{ batchId, status: 1, supplierAvailable: '120', expiresAt: 2_000_000_000 }],
      },
    ],
    locations: [{ company: supplierWallet, location: fromLoc, label: 'Farm A', address: '1 Road' }],
    orders: [],
    logistics: {
      warehouses: [
        { location: warehouseLoc, name: 'Hub 1', distributor, distributorName: 'Dist Co' },
      ],
      positions: [],
      productStock: [],
      shipments: [],
    },
  });
  api.create.mockResolvedValue({
    offer: {
      offerId,
      kind: 1,
      batchId,
      quantity: '10',
      unit: 'kg',
      sender: supplierWallet,
      distributor,
      senderName: 'Cocoa Co',
      distributorName: 'Dist Co',
      itemName: 'Organic Cocoa',
      fromLocation: fromLoc,
      toLocation: warehouseLoc,
      expiresAt: Math.floor(Date.now() / 1000) + 86400,
      status: 'REQUESTED',
    },
  });

  render(
    <MemoryRouter initialEntries={[`/supplier/transfers?batchId=${batchId}`]}>
      <CustodyOffersWorkspace role="supplier" />
    </MemoryRouter>,
  );

  const attachRadio = await screen.findByLabelText('Attach company credential');

  // Fill required fields
  fireEvent.click(screen.getByRole('button', { name: /Choose pickup location/i }));
  fireEvent.click(await screen.findByText('Farm A'));
  fireEvent.click(screen.getByRole('button', { name: /Use this location/i }));

  fireEvent.click(screen.getByRole('button', { name: /Choose warehouse/i }));
  fireEvent.click(await screen.findByText('Hub 1'));
  fireEvent.click(screen.getByRole('button', { name: /Use this warehouse/i }));

  fireEvent.change(screen.getByLabelText(/Quantity/i), { target: { value: '10' } });
  const futureDate = new Date(Date.now() + 3600_000);
  futureDate.setMinutes(futureDate.getMinutes() - futureDate.getTimezoneOffset());
  fireEvent.change(screen.getByLabelText(/Offer expiry/i), {
    target: { value: futureDate.toISOString().slice(0, 16) },
  });

  // Attach company credential and submit
  fireEvent.click(attachRadio);
  fireEvent.click(screen.getByRole('button', { name: /Send custody offer/i }));

  await waitFor(() =>
    expect(api.create).toHaveBeenCalledWith(
      expect.objectContaining({ supplierCredentialId: credId }),
    ),
  );
});

it('supports Distributor accept with Company credential, VP request, VP verify, and disclosed-only preview modal', async () => {
  cleanup();
  const distCredId = '0x' + 'ee'.repeat(32);
  const vpReqId = '0x' + 'ff'.repeat(32);
  api.companyIdentity.mockResolvedValue({
    identity: {
      companyName: 'Dist Co',
      role: 'DISTRIBUTOR',
      companyRegistrationNumber: 'REG-2',
      issuerName: 'Trace Authority',
      issuerDid: 'did:ethr:authority',
      issuedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2027-01-01T00:00:00.000Z',
      associatedWallet: distributor,
      subjectDid: 'did:ethr:distributor',
      lifecycleStatus: 'ACTIVE',
      registryCredentialId: distCredId,
    },
  });
  api.identity.mockResolvedValue({ status: 'NOT_REQUESTED', expiresAt: 0 });
  api.requestVp.mockResolvedValue({
    requestId: vpReqId,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
  api.verifyVp.mockResolvedValue({
    requestId: vpReqId,
    status: 'VERIFIED',
    disclosedClaims: { countryOfOrigin: 'Ghana' },
  });

  offer.credentialPanel = {
    counts: { attached: 1, pendingVp: 0, verified: 0 },
    items: [
      {
        id: 'ingredient:actual-batch',
        credentialKind: 'INGREDIENT_BATCH',
        label: 'Ingredient Batch Credential',
        holderWallet: sender,
        holderRole: 'SUPPLIER',
        mandatory: true,
        attached: true,
        credentialId: '0x' + '11'.repeat(32),
        attachmentStatus: 'ACTIVE',
        vpStatus: 'NOT_REQUESTED',
      },
      {
        id: `company:supplier:${sender}`,
        credentialKind: 'COMPANY_ROLE',
        label: 'Supplier Company Role',
        holderWallet: sender,
        holderRole: 'SUPPLIER',
        mandatory: false,
        attached: true,
        credentialId: '0x' + '22'.repeat(32),
        attachmentStatus: 'ACTIVE',
        vpRequestId: vpReqId,
        vpStatus: 'SUBMITTED',
      },
      {
        id: `company:distributor:${distributor}`,
        credentialKind: 'COMPANY_ROLE',
        label: 'Distributor Company Role',
        holderWallet: distributor,
        holderRole: 'DISTRIBUTOR',
        mandatory: false,
        attached: true,
        credentialId: distCredId,
        attachmentStatus: 'ACTIVE',
        vpStatus: 'VERIFIED',
        disclosedClaims: { companyName: 'Disclosed Dist Co' },
      },
    ],
  };

  render(
    <MemoryRouter initialEntries={[`/distributor/intake?offerId=${offerId}`]}>
      <CustodyOffersWorkspace role="distributor" receiver />
    </MemoryRouter>,
  );

  expect(await screen.findByText('Credential attachments')).toBeTruthy();

  // 1. Request details on Ingredient Batch
  fireEvent.click(screen.getByRole('button', { name: 'Request details' }));
  expect(await screen.findByText(/Request details · Ingredient Batch Credential/i)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Send request' }));
  await waitFor(() =>
    expect(api.requestVp).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: 'CUSTODY_OFFER',
        resourceId: offerId,
        credentialKind: 'INGREDIENT_BATCH',
      }),
      distributor,
    ),
  );

  // 2. Verify details on SUBMITTED Supplier Company Role
  fireEvent.click(screen.getByRole('button', { name: 'Verify details' }));
  await waitFor(() => expect(api.verifyVp).toHaveBeenCalledWith(vpReqId, distributor));
  // A credential action re-reads only this offer, not the whole list.
  await waitFor(() => expect(api.get).toHaveBeenCalledWith(offerId, { refresh: true }));

  // The offer read above still says submitted; the confirmed verification stays on screen.
  expect(screen.queryByRole('button', { name: 'Verify details' })).toBeNull();

  // 3. View details opens modal with ONLY disclosedClaims (the second card is the Distributor's)
  fireEvent.click(screen.getAllByRole('button', { name: 'View details' })[1]!);
  expect(await screen.findByText('Verified Credential Document')).toBeTruthy();
  expect(screen.getByText('Disclosed Dist Co')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));

  // 4. Accept offer with optional Company credential
  fireEvent.click(await screen.findByLabelText('Attach company credential'));
  const futurePickup = new Date(Date.now() + 3600_000);
  futurePickup.setMinutes(futurePickup.getMinutes() - futurePickup.getTimezoneOffset());
  const futureEta = new Date(Date.now() + 7200_000);
  futureEta.setMinutes(futureEta.getMinutes() - futureEta.getTimezoneOffset());

  fireEvent.change(screen.getByLabelText(/Planned custody pickup/i), {
    target: { value: futurePickup.toISOString().slice(0, 16) },
  });
  fireEvent.change(screen.getByLabelText(/Pickup vehicle registration/i), {
    target: { value: 'TRUCK-01' },
  });
  fireEvent.change(screen.getByLabelText(/Expected warehouse arrival/i), {
    target: { value: futureEta.toISOString().slice(0, 16) },
  });
  fireEvent.click(screen.getByRole('button', { name: /Accept with pickup arrangement/i }));

  await waitFor(() =>
    expect(api.act).toHaveBeenCalledWith(
      offerId,
      expect.objectContaining({
        action: 'accept',
        distributorCredentialId: distCredId,
      }),
    ),
  );
});

it('pairs registrationCountry with companyRegistrationNumber and enforces 7-day max VP expiry', async () => {
  cleanup();
  api.identity.mockResolvedValue({ status: 'NOT_REQUESTED', expiresAt: 0 });
  api.requestVp.mockResolvedValue({
    requestId: '0x' + 'aa'.repeat(32),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });

  offer.credentialPanel = {
    counts: { attached: 1, pendingVp: 0, verified: 0 },
    items: [
      {
        id: `company:supplier:${sender}`,
        credentialKind: 'COMPANY_ROLE',
        label: 'Supplier Company Role',
        holderWallet: sender,
        holderRole: 'SUPPLIER',
        mandatory: false,
        attached: true,
        credentialId: '0x' + '22'.repeat(32),
        attachmentStatus: 'ACTIVE',
        vpStatus: 'NOT_REQUESTED',
      },
    ],
  };

  render(
    <MemoryRouter initialEntries={[`/distributor/intake?offerId=${offerId}`]}>
      <CustodyOffersWorkspace role="distributor" receiver />
    </MemoryRouter>,
  );

  fireEvent.click(await screen.findByRole('button', { name: 'Request details' }));
  expect(await screen.findByText(/Request details · Supplier Company Role/i)).toBeTruthy();

  const regNoSwitch = screen.getByRole('switch', { name: 'Company registration number' });
  const regCountrySwitch = screen.getByRole('switch', { name: 'Registration country' });
  expect(regNoSwitch.getAttribute('aria-checked')).toBe('true');
  expect(regCountrySwitch.getAttribute('aria-checked')).toBe('true');

  // Unchecking companyRegistrationNumber also unchecks registrationCountry
  fireEvent.click(regNoSwitch);
  expect(regNoSwitch.getAttribute('aria-checked')).toBe('false');
  expect(regCountrySwitch.getAttribute('aria-checked')).toBe('false');

  // Re-checking registrationCountry also re-checks companyRegistrationNumber
  fireEvent.click(regCountrySwitch);
  expect(regNoSwitch.getAttribute('aria-checked')).toBe('true');
  expect(regCountrySwitch.getAttribute('aria-checked')).toBe('true');

  // Setting expiry > 7 days ahead shows validation error and disables Send
  const tooFar = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
  tooFar.setMinutes(tooFar.getMinutes() - tooFar.getTimezoneOffset());
  fireEvent.change(screen.getByLabelText(/Request expiry/i), {
    target: { value: tooFar.toISOString().slice(0, 16) },
  });
  expect(await screen.findByText('Request expiry can be at most 7 days ahead.')).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Send request' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
});

it('omits the Ingredient Batch VC notice for Manufacturer product custody offers', async () => {
  cleanup();
  api.list.mockResolvedValue({ offers: [] });
  api.orders.mockResolvedValue({
    actor: sender,
    role: 'MANUFACTURER',
    orders: [],
    catalogue: [],
    locations: [],
    logistics: { warehouses: [] },
  });

  render(
    <MemoryRouter>
      <CustodyOffersWorkspace role="manufacturer" />
    </MemoryRouter>,
  );

  await screen.findByText('New custody offer');
  expect(
    screen.queryByText(/Ingredient Batch VC reference is mandatory and included automatically/i),
  ).toBeNull();
});

it('displays unavailable custody offers with their failure reason alongside valid offers', async () => {
  cleanup();
  api.list.mockResolvedValue({
    offers: [structuredClone(offer)],
    unavailableOffers: [
      {
        offerId: '0x' + 'de'.repeat(32),
        code: 'OFFER_UNAVAILABLE',
        reason: 'Custody request data is temporarily unavailable.',
      },
    ],
  });

  render(
    <MemoryRouter initialEntries={['/distributor/intake']}>
      <CustodyOffersWorkspace role="distributor" receiver />
    </MemoryRouter>,
  );

  expect(await screen.findByText(/1 custody offer is temporarily unavailable:/i)).toBeTruthy();
  expect(screen.getByText(new RegExp('0x' + 'de'.repeat(32)))).toBeTruthy();
  expect(screen.getByText(/Custody request data is temporarily unavailable\./)).toBeTruthy();
  expect(screen.getByText(offer.itemName)).toBeTruthy();
});

it('asks the server for one tab and page of the sender list and shows its counts', async () => {
  api.orders.mockResolvedValue({
    actor: sender,
    role: 'SUPPLIER',
    orders: [],
    catalogue: [],
    locations: [],
    logistics: { warehouses: [] },
  });
  api.list.mockImplementation(async (options?: { tab?: string; page?: number }) => ({
    offers: [structuredClone(offer)],
    pagination: {
      page: options?.page ?? 1,
      pageSize: 10,
      total: options?.tab === 'history' ? 3 : 12,
      counts: { current: 12, history: 3 },
    },
  }));
  render(
    <MemoryRouter>
      <CustodyOffersWorkspace role="supplier" />
    </MemoryRouter>,
  );
  expect(await screen.findByText('Actual ingredient')).toBeTruthy();
  expect(api.list).toHaveBeenCalledWith({ tab: 'current', page: 1, pageSize: 10 });
  expect(screen.getByRole('button', { name: /Current.*12/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: /History.*3/ })).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  await waitFor(() =>
    expect(api.list).toHaveBeenCalledWith({ tab: 'current', page: 2, pageSize: 10 }),
  );
  fireEvent.click(screen.getByRole('button', { name: /History/ }));
  await waitFor(() =>
    expect(api.list).toHaveBeenCalledWith({ tab: 'history', page: 1, pageSize: 10 }),
  );
});

it('opens a linked offer that is not on the loaded page by fetching it on its own', async () => {
  const other = {
    ...structuredClone(offer),
    offerId: '0x' + '34'.repeat(32),
    itemName: 'Linked ingredient',
  };
  api.orders.mockResolvedValue({
    actor: sender,
    role: 'SUPPLIER',
    orders: [],
    catalogue: [],
    locations: [],
    logistics: { warehouses: [] },
  });
  api.list.mockResolvedValue({
    offers: [structuredClone(offer)],
    pagination: { page: 1, pageSize: 10, total: 12, counts: { current: 12, history: 0 } },
  });
  api.get.mockResolvedValue({ offer: other });
  render(
    <MemoryRouter initialEntries={['/?offerId=' + other.offerId]}>
      <CustodyOffersWorkspace role="supplier" />
    </MemoryRouter>,
  );
  await waitFor(() => expect(api.get).toHaveBeenCalledWith(other.offerId));
  expect((await screen.findAllByText(/Linked ingredient/)).length).toBeGreaterThan(0);
});
