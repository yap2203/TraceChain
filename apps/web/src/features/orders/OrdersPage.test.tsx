// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({
  attachCompanyCredential: vi.fn(),
  getOrders: vi.fn(),
  getUnavailableIngredientClaims: vi.fn().mockResolvedValue([]),
  getConfirmedOrder: vi.fn(),
  invalidateOrderCaches: vi.fn(),
  prepareOrder: vi.fn(),
  orderIdentity: vi.fn(),
  prepareLogistics: vi.fn(),
  getRecall: vi.fn(),
  prepareOrderEvidence: vi.fn(),
}));
vi.mock('./orders.api', () => api);
vi.mock('./ingredient-credential.api', () => ({
  getIngredientCredential: vi.fn().mockResolvedValue({ supported: false }),
  registerIngredientCredential: vi.fn(),
  revokeIngredientCredential: vi.fn(),
}));
vi.mock('./product-credential.api', () => ({
  getProductCredential: vi.fn().mockResolvedValue({ supported: false }),
  registerProductCredential: vi.fn(),
  revokeProductCredential: vi.fn(),
}));
const transaction = vi.hoisted(() => ({ submit: vi.fn() }));
vi.mock('../production-flow/production-flow.transaction', () => ({
  submitProductionTransaction: transaction.submit,
}));
const batch = vi.hoisted(() => ({ supported: vi.fn(), send: vi.fn() }));
vi.mock('../blockchain/wallet-batch', () => ({
  canSendBatch: batch.supported,
  sendPreparedBatch: batch.send,
}));
vi.mock('../auth/metamask-connection', async (original) => ({
  ...(await original<typeof import('../auth/metamask-connection')>()),
  getConnectedWalletProvider: () => ({ request: vi.fn() }),
}));
const holderProof = vi.hoisted(() => ({
  selective: vi.fn().mockResolvedValue('holder-selected-proof'),
}));
vi.mock('../production-flow/wallet-presentation', () => ({
  createWalletPresentation: holderProof.selective,
}));
import * as authApi from '../auth/auth.api';
import { OrdersPage } from './OrdersPage';
import {
  pendingRequestFor,
  resetRequestTrackingForTests,
  trackRequest,
} from './request-reconciliation';
const actor = '0x1000000000000000000000000000000000000001';
const state = {
  actor,
  chainId: 31337,
  ordersAddress: actor,
  role: 'MANUFACTURER',
  catalogue: [],
  orders: [],
  shipments: [],
  locations: [{ company: actor, location: 'factory', label: 'My factory' }],
};
describe('browse and request-only UI', () => {
  it.each([
    ['sent', 'Ingredient requests to Suppliers'],
    ['received', 'Product requests from Retailers'],
  ] as const)(
    'keeps the %s content header stable through loading with a short contextual title',
    async (fixedDirection, title) => {
      let finish!: (value: typeof state) => void;
      api.getOrders.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      render(
        <MemoryRouter>
          <OrdersPage role="manufacturer" mode="manage" fixedDirection={fixedDirection} />
        </MemoryRouter>,
      );
      const heading = screen.getByRole('heading', { name: title });
      expect(heading.closest('.workspace-page')).toBeTruthy();
      expect(
        heading.closest('header')?.contains(screen.getByRole('button', { name: 'Refresh' })),
      ).toBe(true);
      await act(async () => finish(state));
      expect(screen.getByRole('heading', { name: title })).toBe(heading);
      expect(api.getOrders).toHaveBeenCalledTimes(1);
      expect(api.prepareOrder).not.toHaveBeenCalled();
    },
  );
  it('keeps the compact request header and records during refresh, with one progress message and a retained error state', async () => {
    let resolveInitial!: (value: unknown) => void;
    api.getOrders.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveInitial = resolve;
      }),
    );
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" mode="manage" fixedDirection="received" />
      </MemoryRouter>,
    );
    const heading = screen.getByRole('heading', { name: 'Product requests from Retailers' });
    expect(
      heading.closest('header')?.querySelector('.shipment-list-heading__icon svg'),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Refresh' }).hasAttribute('disabled')).toBe(true);
    const summary = {
      ...state,
      orders: [
        {
          orderId: 'summary',
          itemId: 'product',
          seller: actor,
          buyer: 'retailer',
          buyerName: 'Retailer A',
          kind: 2,
          credentialStatus: 1,
          requested: '2',
          status: 1,
          decision: { status: 0 },
          expiresAt: 2000000000,
        },
      ],
      catalogue: [{ itemId: 'product', name: 'Chocolate bars', unit: 'each', kind: 2 }],
      pagination: { page: 1, pageSize: 10, total: 1, counts: { all: 1, attention: 1 } },
      readModel: {
        updatedAt: new Date().toISOString(),
        stale: false,
        refreshing: false,
        refreshFailed: false,
      },
    };
    await act(async () => resolveInitial(summary));
    expect(await screen.findByText('Updated just now')).toBeTruthy();
    expect(screen.getByText('1 result').closest('.shipment-results-heading')).toBeTruthy();
    let rejectRefresh!: (reason: Error) => void;
    api.getOrders.mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectRefresh = reject;
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Refreshing…')).toBeTruthy();
    expect(screen.queryByText('Updating requests…')).toBeNull();
    expect(screen.getAllByText('Chocolate bars').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Refresh' }).hasAttribute('disabled')).toBe(true);
    await act(async () => rejectRefresh(new Error('The order service is unavailable.')));
    expect(await screen.findByText(/Refresh failed · saved records/)).toBeTruthy();
    expect(screen.getAllByText('Chocolate bars').length).toBeGreaterThan(0);
    expect(api.getOrders).toHaveBeenCalledTimes(2);
    expect(api.prepareOrder).not.toHaveBeenCalled();
  });
  it('requests summary pages first and fetches full detail only when a row is opened', async () => {
    const rows = [
      {
        orderId: 'summary-order',
        itemId: 'item',
        seller: actor,
        buyer: 'manufacturer',
        requested: '12',
        status: 1,
        expiresAt: '2000000000',
      },
    ];
    const summary = {
      ...state,
      orders: rows,
      catalogue: [{ itemId: 'item', name: 'Listed ingredient', unit: 'kg' }],
      pagination: {
        page: 1,
        pageSize: 10,
        total: 41,
        counts: { all: 41, attention: 41, evidence: 0, approved: 0, closed: 0 },
      },
    };
    api.getOrders.mockImplementation(async (scope, options) =>
      scope === 'order-detail'
        ? {
            ...summary,
            pagination: undefined,
            orders: rows.map((row) => ({
              ...row,
              isRequestOnly: true,
              details: { note: 'Authorized private detail' },
            })),
          }
        : { ...summary, pagination: { ...summary.pagination, page: options?.page ?? 1 } },
    );
    render(
      <MemoryRouter>
        <OrdersPage role="supplier" />
      </MemoryRouter>,
    );
    await screen.findByText(/Page 1 of 5/);
    expect(api.getOrders.mock.calls[0][0]).toBe('order-list');
    expect(screen.queryByText('Authorized private detail')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByText(/Page 2 of 5/);
    expect(api.getOrders.mock.calls.at(-1)![1]).toMatchObject({ page: 2, direction: 'received' });
    fireEvent.click(screen.getByRole('button', { name: 'View details' }));
    await waitFor(() =>
      expect(api.getOrders.mock.calls.at(-1)).toEqual([
        'order-detail',
        { orderId: 'summary-order' },
      ]),
    );
  });
  beforeEach(() => {
    batch.supported.mockReset();
    batch.send.mockReset();
    vi.clearAllMocks();
    transaction.submit.mockReset().mockResolvedValue({});
    resetRequestTrackingForTests();
    api.getConfirmedOrder
      .mockReset()
      .mockRejectedValue({ status: 409, code: 'ORDER_INDEX_PENDING' });
    api.getOrders.mockResolvedValue(state);
  });
  afterEach(cleanup);
  const order = {
    orderId: 'request',
    itemId: 'item',
    buyer: actor,
    seller: 'supplier',
    requested: '12',
    status: '1',
    expiresAt: '2000000000',
    details: { requestOnly: true, note: 'Please review' },
  };
  const distributor = '0x2000000000000000000000000000000000000002';
  const shipmentId = `0x${'a'.repeat(64)}`;
  function manufacturerIngredientOrderState({
    withShipment = true,
    withEvidenceRequest = false,
  } = {}) {
    const detailedOrder = {
      ...order,
      sellerName: 'Rimba Cocoa Ingredients',
      buyerName: 'Melur Chocolate Works',
      requested: '4',
      requestedBatch: 'batch-cocoa',
      createdAt: '1794800000',
      decision: { status: 1, recordedAt: '1794800300' },
      identityChallenge: withEvidenceRequest ? '0x1234' : undefined,
      custodyOrder: {
        arranged: true,
        batchId: 'batch-cocoa',
        dispatched: withShipment ? '4' : '0',
        received: '0',
        distributor,
        location: 'warehouse-klang',
        receivingLocation: 'factory-shah-alam',
        warehouseName: 'Klang Food Warehouse',
        unit: 'kg',
        expectedAt: '1794900000',
      },
    };
    return {
      ...state,
      catalogue: [
        {
          itemId: 'item',
          name: 'Unsweetened Cocoa Powder',
          batchReference: 'COCOA-2026-012',
          category: 'Cocoa',
          kind: 1,
          unit: 'kg',
          batches: ['batch-cocoa'],
          batchDetails: [{ batchId: 'batch-cocoa', status: 1 }],
        },
      ],
      companies: [
        { wallet: 'supplier', companyName: 'Rimba Cocoa Ingredients', role: 'SUPPLIER' },
        { wallet: distributor, companyName: 'Bayu Food Logistics', role: 'DISTRIBUTOR' },
        { wallet: actor, companyName: 'Melur Chocolate Works', role: 'MANUFACTURER' },
      ],
      locations: [
        { company: distributor, location: 'warehouse-klang', label: 'Klang Food Warehouse' },
        { company: actor, location: 'factory-shah-alam', label: 'Shah Alam Chocolate Plant' },
      ],
      orders: [detailedOrder],
      logistics: {
        warehouses: [
          {
            distributor,
            location: 'warehouse-klang',
            name: 'Klang Food Warehouse',
          },
        ],
        positions: [],
        productStock: [],
        shipments: withShipment
          ? [
              {
                shipmentId,
                orderId: 'request',
                batchId: 'batch-cocoa',
                sender: distributor,
                recipient: actor,
                fromLocation: 'warehouse-klang',
                toLocation: 'factory-shah-alam',
                quantity: '4',
                received: '0',
                unit: 'kg',
                vehicle: 'WC 1233',
                dispatchedAt: '1794800500',
                expectedAt: '1794900000',
                status: 1,
              },
            ]
          : [],
      },
    };
  }
  it('shows the shared catalogue skeleton while authoritative data loads', () => {
    api.getOrders.mockImplementation(() => new Promise(() => undefined));
    const { container } = render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" />
      </MemoryRouter>,
    );
    expect(screen.getByRole('status', { name: 'Loading catalogue' })).toBeTruthy();
    expect(container.querySelector('.ingredient-grid--grid .ingredient-card--grid')).toBeTruthy();
  });
  it('uses the compact Supplier ingredients route heading and filter state', async () => {
    api.getOrders.mockResolvedValue({
      ...state,
      catalogue: [
        {
          itemId: 'registered',
          name: 'Cocoa powder',
          seller: 'supplier',
          kind: 1,
          unit: 'kg',
          active: true,
          batches: ['batch'],
          batchDetails: [{ batchId: 'batch', supplierAvailable: '100' }],
          custodyPositions: [
            {
              positionId: 'position',
              batchId: 'batch',
              warehouseName: 'Warehouse A',
              distributorName: 'Distributor A',
              available: '40',
              orderable: true,
            },
          ],
        },
      ],
    });
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" mode="browse" />
      </MemoryRouter>,
    );

    await screen.findByText('Cocoa powder');
    expect(screen.getByRole('heading', { name: 'Supplier ingredients' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Registered ingredients & products' })).toBeNull();
    expect(screen.getByText('1 ingredient')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Search catalogue'), {
      target: { value: 'cocoa' },
    });
    const clear = screen.getByRole('button', { name: 'Clear filters' }) as HTMLButtonElement;
    expect(clear.disabled).toBe(false);
    fireEvent.click(clear);
    expect((screen.getByLabelText('Search catalogue') as HTMLInputElement).value).toBe('');
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'View details' }));
    expect(screen.queryByRole('heading', { name: 'Supplier ingredients' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back to catalogue' }));
    expect(screen.getByRole('heading', { name: 'Supplier ingredients' })).toBeTruthy();
    expect(api.getOrders).toHaveBeenCalledTimes(1);
  });
  it('shows registered items in a grid with price and a detail view without publishing', async () => {
    api.getOrders.mockResolvedValue({
      ...state,
      catalogue: [
        {
          itemId: 'registered',
          name: 'Ingredient from chain records',
          seller: 'seller',
          kind: 1,
          unit: 'litre',
          active: true,
          price: '12.50',
          currency: 'MYR',
          batches: ['batch'],
          batchDetails: [
            { batchId: 'batch', status: '1', expiresAt: '2000000000', supplierAvailable: '500' },
          ],
          registeredBatch: true,
        },
      ],
    });
    const { container } = render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" />
      </MemoryRouter>,
    );
    await screen.findByText('Ingredient from chain records');
    expect(screen.queryByRole('button', { name: 'Publish catalogue entry' })).toBeNull();
    expect(screen.getByText('MYR 12.50 / litre')).toBeTruthy();
    expect(container.querySelector('.workspace-shell')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'View details' }));
    // Details are a page now; no modal until a request form is opened.
    expect(container.querySelectorAll('.workspace-dialog__body')).toHaveLength(0);
    expect(container.querySelector('.catalogue-detail-page')).toBeTruthy();
    expect(container.querySelector('.catalogue-dialog-content')).toBeTruthy();
    expect(container.querySelector('.catalogue-dialog-hero')).toBeTruthy();
    expect(container.querySelector('.catalogue-stock-section')).toBeTruthy();
    expect(container.querySelector('.catalogue-batch-section')).toBeTruthy();
    expect(container.querySelector('.catalogue-credential-section')).toBeTruthy();
    expect(container.querySelectorAll('.catalogue-dialog-alert')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Request evidence or information' }));
    expect(screen.getByRole('button', { name: 'Send request' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Ingredient expiry date' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Request quantity' })).toBeTruthy();
    expect(api.prepareOrder).not.toHaveBeenCalled();
  });
  it('lets the holder choose optional company claims while keeping binding claims necessary', async () => {
    api.getOrders.mockResolvedValue({
      ...state,
      orders: [{ ...order, buyer: actor, seller: 'seller', identityRequired: true }],
    });
    api.orderIdentity.mockImplementation(async (_id, input) =>
      input.action === 'material'
        ? {
            format: 'COMPANY_IDENTITY_SD_JWT',
            sdJwt: 'authority-signed-selective-material',
            holderDid: '',
            walletContext: { holder: actor },
            audience: 'supplier',
            challenge: 'challenge',
            expiresAt: '2000000000',
            requiredClaims: ['id', 'walletAddress', 'role'],
            claims: {
              id: 'did:ethr:company',
              walletAddress: actor,
              role: 'MANUFACTURER',
              companyName: 'Actual company',
              companyRegistrationNumber: 'PRIVATE-OPTIONAL',
            },
          }
        : { status: 'PRESENTED' },
    );
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" evidenceOnly initialOrderId={order.orderId} />
      </MemoryRouter>,
    );
    fireEvent.click(
      await screen.findByRole('button', { name: 'Preview requested Company Role VP' }),
    );
    expect(screen.queryByRole('navigation', { name: 'Order direction' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Back to requests' })).toBeNull();
    await screen.findByLabelText('Share companyName');
    expect(screen.queryByLabelText('Presentation key backup password')).toBeNull();
    expect((screen.getByLabelText('Share role') as HTMLInputElement).disabled).toBe(true);
    expect(
      (screen.getByLabelText('Share companyRegistrationNumber') as HTMLInputElement).checked,
    ).toBe(false);
    fireEvent.click(screen.getByLabelText('Share companyName'));
    fireEvent.click(screen.getByRole('button', { name: 'Approve selected claims & send proof' }));
    await waitFor(() =>
      expect(holderProof.selective).toHaveBeenCalledWith(
        'authority-signed-selective-material',
        ['id', 'walletAddress', 'role', 'companyName'],
        { holder: actor },
      ),
    );
  });

  it('does not expose fulfilment stages or require location setup', async () => {
    render(
      <MemoryRouter>
        <OrdersPage role="supplier" />
      </MemoryRouter>,
    );
    await screen.findByText('No incoming requests');
    expect(screen.queryByText('Your workflow')).toBeNull();
    for (const name of [
      /reserve stock/i,
      /physical dispatch/i,
      /Finalize receipt/,
      /Register location/,
      /Recall & tracing/,
      /Propose & reserve/,
    ])
      expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Browse items' })).toBeNull();
    expect(screen.getByText('No incoming requests')).toBeTruthy();
    expect(api.prepareOrder).not.toHaveBeenCalled();
  });
  it('submits a quantity request against Distributor stock with the owned receiving location', async () => {
    transaction.submit.mockImplementationOnce(async (_prepared, _actor, options) => {
      options.onSubmitted(`0x${'c'.repeat(64)}`);
      return { status: 1, hash: `0x${'c'.repeat(64)}` };
    });
    Object.defineProperty(window, 'ethereum', { configurable: true, value: { request: vi.fn() } });
    api.getOrders.mockResolvedValue({
      ...state,
      catalogue: [
        {
          itemId: 'item',
          name: 'Registered ingredient',
          seller: 'supplier',
          kind: 1,
          unit: 'g',
          active: true,
          batches: ['batch'],
          batchDetails: [],
          custodyPositions: [
            {
              positionId: 'position',
              batchId: 'batch',
              available: '20',
              orderable: true,
              warehouseName: 'Warehouse A',
            },
          ],
        },
      ],
    });
    api.prepareOrder.mockResolvedValue({
      resultId: 'request',
      transaction: { chainId: 31337, to: actor, data: '0x1234', value: '0x0' },
    });
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" />
      </MemoryRouter>,
    );
    await screen.findByText('Registered ingredient');
    fireEvent.click(screen.getByRole('button', { name: 'View details' }));
    fireEvent.click(screen.getByRole('button', { name: 'Request quantity' }));
    fireEvent.change(screen.getByLabelText(/Requested quantity/), { target: { value: '12' } });
    fireEvent.change(screen.getByLabelText(/Response deadline/), {
      target: { value: '2099-01-01T10:00' },
    });
    fireEvent.change(screen.getByLabelText(/Your receiving location/), {
      target: { value: 'factory' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Submit request' }));
    await screen.findByText('Request confirmed. Updating your orders…');
    expect(screen.queryByText('No requests yet')).toBeNull();
    expect(transaction.submit).toHaveBeenCalledTimes(1);
    expect(api.prepareOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'request',
        requestOnly: true,
        batchId: 'batch',
        kind: 1,
        quantity: '12',
        evidenceRequired: false,
      }),
    );
    expect(api.prepareOrder.mock.calls[0][0].location).toBe('factory');
  });
  it.each(['REJECTED', 'REVERTED', 'RPC_ERROR'])(
    'preserves the actual %s outcome without replaying a request',
    async (code) => {
      api.getOrders.mockResolvedValue({
        ...state,
        catalogue: [
          {
            itemId: 'item',
            name: 'Product to request',
            seller: 'manufacturer',
            kind: 2,
            credentialStatus: 1,
            unit: 'each',
            active: true,
            batches: ['batch'],
            batchDetails: [],
            storageLocations: [
              {
                distributor: actor,
                location: 'warehouse',
                available: '20',
                warehouseName: 'Warehouse A',
              },
            ],
          },
        ],
      });
      api.prepareOrder.mockResolvedValue({
        resultId: 'request',
        transaction: { chainId: 31337, to: actor, data: '0x1234', value: '0x0' },
      });
      transaction.submit.mockRejectedValueOnce(
        Object.assign(new Error(`Wallet ${code}`), {
          code,
          phase: code === 'REVERTED' ? 'mined' : 'submission',
        }),
      );
      render(
        <MemoryRouter>
          <OrdersPage role="retailer" />
        </MemoryRouter>,
      );
      await screen.findByText('Product to request');
      fireEvent.click(screen.getByRole('button', { name: 'View details' }));
      fireEvent.click(screen.getByRole('button', { name: 'Request quantity' }));
      fireEvent.change(screen.getByLabelText(/Requested quantity/), { target: { value: '2' } });
      fireEvent.change(screen.getByLabelText(/Response deadline/), {
        target: { value: '2099-01-01T10:00' },
      });
      fireEvent.change(screen.getByLabelText(/Your receiving location/), {
        target: { value: 'factory' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Submit request' }));
      if (code === 'RPC_ERROR') {
        await screen.findByText('Checking your submitted request…');
        expect(screen.queryByText('No requests yet')).toBeNull();
        expect(screen.queryByText('Request confirmed. Updating your orders…')).toBeNull();
      } else await screen.findByText(`Wallet ${code}`);
      expect(api.prepareOrder).toHaveBeenCalledTimes(1);
      expect(transaction.submit).toHaveBeenCalledTimes(1);
    },
  );
  it.each(['supplier', 'manufacturer', 'retailer', 'distributor'] as const)(
    'keeps %s Orders pending until the exact request resolves, then updates the current view once',
    async (role) => {
      const requestId = `0x${'a'.repeat(64)}`;
      trackRequest({
        wallet: actor,
        chainId: 31337,
        contractAddress: actor,
        requestId,
        itemId: `0x${'b'.repeat(64)}`,
        stage: 'confirmed',
      });
      let finish!: (value: unknown) => void;
      api.getConfirmedOrder.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      render(
        <MemoryRouter>
          <OrdersPage role={role} mode="manage" />
        </MemoryRouter>,
      );
      await screen.findByText('Request confirmed. Updating your orders…');
      expect(screen.queryByText('No requests yet')).toBeNull();
      expect(screen.queryByText('No incoming requests')).toBeNull();
      expect(screen.queryByText('0 results')).toBeNull();
      expect(screen.queryByText('Updated just now')).toBeNull();
      await waitFor(() => expect(typeof finish).toBe('function'));
      api.getOrders.mockResolvedValue({
        ...state,
        orders: [
          {
            ...order,
            orderId: requestId,
            buyer: role === 'supplier' ? 'buyer' : actor,
            seller: role === 'supplier' ? actor : 'supplier',
          },
        ],
      });
      await act(async () =>
        finish({ actor, chainId: 31337, ordersAddress: actor, order: { orderId: requestId } }),
      );
      await screen.findByText('Request available.');
      expect(api.getOrders).toHaveBeenCalledTimes(2);
      expect(api.prepareOrder).not.toHaveBeenCalled();
      expect(api.invalidateOrderCaches).toHaveBeenCalledTimes(1);
    },
  );
  it('shows a confirmed request before the list catches up, and a stale list keeps it', async () => {
    const requestId = `0x${'c'.repeat(64)}`;
    const pagination = { page: 1, pageSize: 10, total: 0, counts: { all: 0 } };
    const stale = { ...state, pagination };
    // Every read after the first is still held for the index.
    api.getOrders.mockResolvedValueOnce(stale).mockImplementation(() => new Promise(() => {}));
    api.getConfirmedOrder.mockResolvedValue({
      actor,
      chainId: 31337,
      ordersAddress: actor,
      order: {
        orderId: requestId,
        itemId: 'item',
        buyer: actor,
        seller: 'supplier',
        requested: '12',
        status: '1',
        expiresAt: '2000000000',
        item: { itemId: 'item', name: 'Just requested cocoa', kind: 1, unit: 'kg' },
      },
    });
    trackRequest({
      wallet: actor,
      chainId: 31337,
      contractAddress: actor,
      requestId,
      itemId: `0x${'b'.repeat(64)}`,
      stage: 'confirmed',
    });
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" mode="manage" />
      </MemoryRouter>,
    );
    await screen.findByText('Request available.');
    expect(screen.getAllByText('Just requested cocoa').length).toBeGreaterThan(0);
    expect(api.getOrders).toHaveBeenCalledTimes(2); // the list follows behind
    expect(screen.queryByText(/\b\d+ results?\b/)).toBeNull();

    // An older list answer without the row does not drop it.
    cleanup();
    api.getOrders.mockReset().mockResolvedValue(stale);
    trackRequest({
      wallet: actor,
      chainId: 31337,
      contractAddress: actor,
      requestId,
      itemId: `0x${'b'.repeat(64)}`,
      stage: 'confirmed',
    });
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" mode="manage" />
      </MemoryRouter>,
    );
    await screen.findByText('Request available.');
    await waitFor(() => expect(api.getOrders.mock.calls.length).toBeGreaterThan(1));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Refresh' }).hasAttribute('disabled')).toBe(false),
    );
    expect(screen.getAllByText('Just requested cocoa').length).toBeGreaterThan(0);

    // A new page shows it while its own list read is still held for the index.
    cleanup();
    api.getOrders.mockImplementation(() => new Promise(() => {}));
    trackRequest({
      wallet: actor,
      chainId: 31337,
      contractAddress: actor,
      requestId,
      itemId: `0x${'b'.repeat(64)}`,
      stage: 'confirmed',
    });
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" mode="manage" />
      </MemoryRouter>,
    );
    await screen.findByText('Updating your order list…');
    expect(screen.getAllByText('Just requested cocoa').length).toBeGreaterThan(0);
  });
  it('explains an indexed request outside the selected filters without inventing a row or count', async () => {
    const requestId = `0x${'a'.repeat(64)}`;
    trackRequest({
      wallet: actor,
      chainId: 31337,
      contractAddress: actor,
      requestId,
      itemId: `0x${'b'.repeat(64)}`,
      stage: 'confirmed',
    });
    let finish!: (value: unknown) => void;
    api.getConfirmedOrder.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    api.getOrders.mockResolvedValue({
      ...state,
      pagination: { page: 1, pageSize: 10, total: 0, counts: { all: 0 } },
    });
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" mode="manage" />
      </MemoryRouter>,
    );
    const search = await screen.findByLabelText('Search requests');
    fireEvent.change(search, { target: { value: 'not this request' } });
    await waitFor(() =>
      expect(api.getOrders).toHaveBeenLastCalledWith(
        'order-list',
        expect.objectContaining({ search: 'not this request' }),
      ),
    );
    await act(async () =>
      finish({ actor, chainId: 31337, ordersAddress: actor, order: { orderId: requestId } }),
    );
    await screen.findByText('Request available outside the current filters, direction or page.');
    expect(api.getOrders).toHaveBeenLastCalledWith(
      'order-list',
      expect.objectContaining({ search: 'not this request', refresh: true }),
    );
    expect(screen.queryByText('No requests yet')).toBeNull();
    expect(screen.getByText('No requests match these filters')).toBeTruthy();
    expect(api.prepareOrder).not.toHaveBeenCalled();
  });
  it('keeps existing rows when a stale zero snapshot arrives during reconciliation', async () => {
    trackRequest({
      wallet: actor,
      chainId: 31337,
      contractAddress: actor,
      requestId: `0x${'a'.repeat(64)}`,
      itemId: `0x${'b'.repeat(64)}`,
      stage: 'confirmed',
    });
    api.getConfirmedOrder.mockImplementationOnce(() => new Promise(() => {}));
    const pagination = { page: 1, pageSize: 10, total: 1, counts: { all: 1 } };
    api.getOrders.mockResolvedValue({ ...state, orders: [order], pagination });
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" mode="manage" />
      </MemoryRouter>,
    );
    await screen.findAllByRole('button', { name: 'View details' });
    api.getOrders.mockResolvedValue({
      ...state,
      pagination: { ...pagination, total: 0, counts: { all: 0 } },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(api.getOrders).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Refresh' }).hasAttribute('disabled')).toBe(false),
    );
    expect(screen.getAllByRole('button', { name: 'View details' }).length).toBeGreaterThan(0);
    expect(screen.queryByText('No requests yet')).toBeNull();
    expect(screen.queryByText('0 results')).toBeNull();
  });
  it('allows a recipient to request company evidence before any physical process', async () => {
    api.getOrders.mockResolvedValue({
      ...state,
      orders: [{ ...order, seller: actor, buyer: 'buyer' }],
    });
    render(
      <MemoryRouter>
        <OrdersPage role="supplier" />
      </MemoryRouter>,
    );
    await screen.findAllByRole('button', { name: 'View details' });
    fireEvent.click(screen.getAllByRole('button', { name: 'View details' })[0]);
    expect(await screen.findByRole('button', { name: 'Request company evidence' })).toBeTruthy();
    expect(screen.queryByLabelText('Dispatch quantity')).toBeNull();
    expect(screen.queryByLabelText('Allocation quantity')).toBeNull();
    expect(screen.queryByText(/This request does not reserve stock/)).toBeNull();
    expect(api.prepareOrder).not.toHaveBeenCalled();
  });
  it('searches, filters and clears a mixed responsive catalogue without commerce controls', async () => {
    api.getOrders.mockResolvedValue({
      ...state,
      catalogue: [
        {
          itemId: 'cocoa',
          name: 'Single Origin Fermented Cocoa Beans With A Deliberately Long Catalogue Name',
          seller: 'supplier-a',
          sellerName: 'Sabah Cocoa Cooperative',
          category: 'Cocoa',
          countryOfOrigin: 'Malaysia',
          kind: 1,
          unit: 'kg',
          active: true,
          credentialStatus: 1,
          registeredBlock: 10,
          batches: ['batch-a'],
          batchDetails: [{ status: 1, expiresAt: 2000000000, supplierAvailable: '20' }],
        },
        {
          itemId: 'oil',
          name: 'Refined Sunflower Oil',
          seller: 'supplier-b',
          sellerName: 'Eastern Oils Sdn. Bhd.',
          category: 'Oil',
          countryOfOrigin: 'Thailand',
          kind: 1,
          unit: 'litre',
          active: false,
          credentialStatus: 0,
          registeredBlock: 20,
          batches: ['batch-b'],
          batchDetails: [{ status: 2, expiresAt: 2000000000, supplierAvailable: '0' }],
        },
      ],
    });
    const { container } = render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" />
      </MemoryRouter>,
    );
    await screen.findByText(/Single Origin Fermented Cocoa Beans/);
    expect(container.querySelector('.catalogue-grid')).toBeTruthy();
    expect(screen.getByLabelText('Cocoa image placeholder')).toBeTruthy();
    expect(screen.getByLabelText('Sabah Cocoa Cooperative initials')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /cart|checkout|buy|pay/i })).toBeNull();
    fireEvent.change(screen.getByLabelText('Search catalogue'), {
      target: { value: 'sunflower' },
    });
    expect(screen.queryByText(/Single Origin Fermented Cocoa Beans/)).toBeNull();
    expect(screen.getByText('Refined Sunflower Oil')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Credential status'), {
      target: { value: 'active' },
    });
    expect(screen.getByText('No items match these filters')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0]);
    expect(screen.getByText(/Single Origin Fermented Cocoa Beans/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Sort'), { target: { value: 'newest' } });
    expect(container.querySelector('.catalogue-card h4')?.textContent).toBe(
      'Refined Sunflower Oil',
    );
    const longName = screen.getByText(
      'Single Origin Fermented Cocoa Beans With A Deliberately Long Catalogue Name',
    );
    const longNameCard = longName.closest('.catalogue-card');
    expect(longNameCard).toBeTruthy();
    fireEvent.click(
      within(longNameCard as HTMLElement).getByRole('button', { name: 'View details' }),
    );
    const dialog = document.querySelector('.catalogue-detail-page') as HTMLElement;
    expect(dialog.querySelector('.catalogue-dialog-hero')).toBeTruthy();
    expect(dialog.textContent).toContain(
      'Single Origin Fermented Cocoa Beans With A Deliberately Long Catalogue Name',
    );
    expect(dialog.textContent).toContain('Sabah Cocoa Cooperative');
  });
  it('keeps invalid quantity requests disabled and presents desktop and mobile request views', async () => {
    api.getOrders.mockResolvedValue({
      ...state,
      catalogue: [
        {
          itemId: 'item',
          name: 'Registered ingredient',
          seller: 'supplier',
          sellerName: 'Supplier Company',
          kind: 1,
          unit: 'g',
          active: true,
          batches: ['batch'],
          batchDetails: [{ status: 1, expiresAt: '2000000000', supplierAvailable: '50' }],
        },
      ],
      orders: [{ ...order, sellerName: 'Supplier Company' }],
    });
    const { container } = render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" />
      </MemoryRouter>,
    );
    await screen.findByText('Registered ingredient');
    fireEvent.click(screen.getByRole('button', { name: 'Request quantity' }));
    const submit = screen.getByRole('button', { name: 'Submit request' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Requested quantity/), { target: { value: '0' } });
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Close dialog'));
    fireEvent.click(screen.getByRole('tab', { name: 'My requests' }));
    await screen.findAllByRole('button', { name: 'View details' });
    expect(container.querySelector('.requests-desktop')).toBeTruthy();
    expect(container.querySelector('.requests-mobile')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'View details' })).toHaveLength(2);
  });
  it('prevents a duplicate quantity submission while preparation is active', async () => {
    Object.defineProperty(window, 'ethereum', { configurable: true, value: { request: vi.fn() } });
    api.getOrders.mockResolvedValue({
      ...state,
      catalogue: [
        {
          itemId: 'item',
          name: 'Duplicate-safe ingredient',
          seller: 'supplier',
          sellerName: 'Supplier Company',
          kind: 1,
          unit: 'kg',
          active: true,
          batches: ['batch'],
          batchDetails: [{ status: 1, expiresAt: 2000000000, supplierAvailable: '50' }],
          custodyPositions: [
            {
              positionId: 'position',
              batchId: 'batch',
              available: '20',
              orderable: true,
              warehouseName: 'Warehouse A',
            },
          ],
        },
      ],
    });
    let resolvePreparation!: (value: any) => void;
    api.prepareOrder.mockImplementation(
      () => new Promise((resolve) => (resolvePreparation = resolve)),
    );
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" />
      </MemoryRouter>,
    );
    await screen.findByText('Duplicate-safe ingredient');
    fireEvent.click(screen.getByRole('button', { name: 'Request quantity' }));
    fireEvent.change(screen.getByLabelText(/Requested quantity/), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText(/Response deadline/), {
      target: { value: '2030-01-01T00:00' },
    });
    fireEvent.change(screen.getByLabelText(/Your receiving location/), {
      target: { value: 'factory' },
    });
    const submit = screen.getByRole('button', { name: 'Submit request' });
    fireEvent.click(submit);
    fireEvent.click(submit);
    expect(api.prepareOrder).toHaveBeenCalledTimes(1);
    resolvePreparation({
      resultId: 'request',
      transaction: { chainId: 31337, to: actor, data: '0x1234', value: '0x0' },
    });
    await screen.findByText(/Checking your submitted request/);
  });
  it('shows errors without inserting sample items', async () => {
    api.getOrders.mockRejectedValue(new Error('The order service is unavailable.'));
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" />
      </MemoryRouter>,
    );
    await screen.findByText('The order service is unavailable. Try again shortly.');
    expect(screen.queryByRole('button', { name: 'View details' })).toBeNull();
  });
  it('embeds Supplier ingredient details in Products without Browse or order tabs', async () => {
    api.getOrders.mockResolvedValue({
      ...state,
      catalogue: [
        {
          itemId: 'ingredient',
          name: 'Real ingredient',
          seller: 'supplier',
          sellerName: 'Supplier A',
          kind: 1,
          unit: 'kg',
          batches: ['batch'],
          custodyPositions: [
            {
              positionId: 'position',
              batchId: 'batch',
              warehouseName: 'Warehouse A',
              distributorName: 'Distributor A',
              available: '40',
              orderable: true,
            },
          ],
        },
        {
          itemId: 'product',
          name: 'Own finished product',
          seller: actor,
          kind: 2,
          credentialStatus: 1,
          batches: ['finished'],
        },
      ],
    });
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" mode="browse" initialBatchId="batch" />
      </MemoryRouter>,
    );
    await screen.findByRole('button', { name: 'Request quantity' });
    expect(screen.queryByRole('button', { name: 'Request evidence or information' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Browse items' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'My requests' })).toBeNull();
    expect(screen.queryByText('Own finished product')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back to catalogue' }));
    expect(screen.getByRole('searchbox', { name: 'Search catalogue' })).toBeTruthy();
    expect(screen.queryByText('Own finished product')).toBeNull();
    expect(api.prepareOrder).not.toHaveBeenCalled();
  });
  it('renders the compact Manufacturer ingredient order and shipment workflow without writes', async () => {
    api.getOrders.mockResolvedValue(
      manufacturerIngredientOrderState({ withShipment: true, withEvidenceRequest: true }),
    );
    const { container } = render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" mode="manage" initialOrderId="request" />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('heading', { name: 'Unsweetened Cocoa Powder' })).toBeTruthy();
    expect(screen.getAllByRole('heading', { name: 'Unsweetened Cocoa Powder' })).toHaveLength(1);
    expect(screen.queryByRole('heading', { name: 'Order request' })).toBeNull();
    expect(screen.getByRole('button', { name: /Back to orders/ })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Ingredient order' })).toBeTruthy();
    const progress = screen.getByRole('list', { name: 'Order progress' });
    expect(screen.getAllByRole('list', { name: 'Order progress' })).toHaveLength(1);
    for (const stage of [
      'Requested',
      'Supplier review',
      'Delivery arrangement',
      'Dispatch',
      'Received',
    ])
      expect(within(progress).getByText(stage)).toBeTruthy();
    expect(within(progress).getByText('Received').closest('li')?.getAttribute('aria-current')).toBe(
      'step',
    );
    expect(
      screen.queryByRole('list', { name: 'Supplier to Manufacturer delivery route' }),
    ).toBeNull();
    expect(screen.getByRole('region', { name: 'Next action' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'View shipment & receipt' })).toBeTruthy();
    expect(screen.getByText('COCOA-2026-012')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Respond to evidence request' })).toBeTruthy();
    expect(screen.getByText('Technical details').closest('details')?.open).toBe(false);
    expect(container.querySelector('.manufacturer-order-detail__columns')).toBeNull();
    expect(api.prepareOrder).not.toHaveBeenCalled();
  });
  it.each([
    ['manufacturer', 1, 'Waiting for Supplier', 'Supplying company'],
    ['retailer', 2, 'Waiting for Manufacturer', 'Manufacturing company'],
  ] as const)(
    'uses the actual item type on the %s order detail when the order has no top-level kind',
    async (role, kind, waiting, company) => {
      api.getOrders.mockResolvedValue({
        ...state,
        catalogue: [
          { itemId: 'item', name: 'Ordered batch', kind, unit: 'each', batches: ['batch'] },
        ],
        orders: [{ ...order, buyer: actor, seller: 'seller', decision: { status: 0 } }],
      });
      render(
        <MemoryRouter>
          <OrdersPage role={role} mode="manage" initialOrderId={order.orderId} />
        </MemoryRouter>,
      );
      await screen.findAllByText(waiting);
      expect(screen.getAllByText(company).length).toBeGreaterThan(0);
      expect(
        screen.queryByText(
          role === 'retailer' ? 'Waiting for Supplier' : 'Waiting for Manufacturer',
        ),
      ).toBeNull();
      expect(api.prepareOrder).not.toHaveBeenCalled();
      expect(transaction.submit).not.toHaveBeenCalled();
    },
  );
  it('shows a clear waiting state until the Distributor creates a shipment', async () => {
    api.getOrders.mockResolvedValue(manufacturerIngredientOrderState({ withShipment: false }));
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" mode="manage" initialOrderId="request" />
      </MemoryRouter>,
    );

    await screen.findByRole('region', { name: 'Next action' });
    expect(screen.getByText('Waiting for Bayu Food Logistics to dispatch')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'View shipment & receipt' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Confirm receipt with MetaMask' })).toBeNull();
    expect(api.prepareOrder).not.toHaveBeenCalled();
  });
  it('separates Manufacturer sent and received orders and exposes seller decisions', async () => {
    api.getOrders.mockResolvedValue({
      ...state,
      catalogue: [{ itemId: 'item', name: 'Registered item', unit: 'kg' }],
      orders: [
        { ...order, orderId: 'sent-order', sellerName: 'Supplier A' },
        {
          ...order,
          orderId: 'incoming',
          seller: actor,
          buyer: 'retailer',
          buyerName: 'Retailer A',
          isRequestOnly: true,
          decision: { status: 0 },
        },
      ],
    });
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" mode="manage" />
      </MemoryRouter>,
    );
    await screen.findAllByText('Supplier A');
    expect(screen.queryByText('Retailer A')).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Browse items' })).toBeNull();
    expect(screen.getByRole('table')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Received from buyers' }));
    expect((await screen.findAllByText('Retailer A')).length).toBeGreaterThan(0);
    expect(screen.queryByText('Supplier A')).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'View details' })[0]);
    expect((await screen.findByRole('button', { name: 'Approve' })).hasAttribute('disabled')).toBe(
      false,
    );
    expect(screen.getByRole('button', { name: 'Reject' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Request company evidence' })).toBeTruthy();
    expect(api.prepareOrder).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    expect(screen.getByRole('dialog', { name: 'Reject request' })).toBeTruthy();
    expect(api.prepareOrder).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Reject request' })).toBeNull();
    expect(api.prepareOrder).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Approve' }).hasAttribute('disabled')).toBe(false);
  });
  it('does not offer direct receipt for an approved request without a custody shipment', async () => {
    api.getOrders.mockResolvedValue({
      ...state,
      catalogue: [{ itemId: 'item', name: 'Cocoa', kind: 1, unit: 'g' }],
      orders: [{ ...order, decision: { status: 1 }, isRequestOnly: true }],
    });
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" mode="manage" initialOrderId="request" />
      </MemoryRouter>,
    );
    await screen.findAllByText('Cocoa');
    expect(screen.queryByRole('button', { name: 'Confirm receipt with MetaMask' })).toBeNull();
    expect(api.prepareOrder).not.toHaveBeenCalled();
  });
  it.each([
    ['Approve', 'Confirm approval', 0],
    ['Reject', 'Confirm rejection', 0],
  ])(
    'records a Product decision without a follow-up seller transaction: %s',
    async (choice, confirm, releases) => {
      api.prepareLogistics.mockReset();
      api.getOrders.mockResolvedValue({
        ...state,
        productDeliverySupported: true,
        catalogue: [
          {
            itemId: 'item',
            name: 'Custody product',
            kind: 2,
            credentialStatus: 1,
            unit: 'each',
            batches: ['batch'],
            storageLocations: [],
          },
        ],
        orders: [
          {
            ...order,
            seller: actor,
            buyer: distributor,
            isRequestOnly: true,
            decision: { status: 0 },
            details: { custodySource: { distributor: 'carrier', location: 'warehouse' } },
            deliveryReceivingLocation: 'shop',
          },
        ],
      });
      const prepared = { transaction: { chainId: 31337, to: actor, data: '0x', value: '0x0' } };
      api.prepareOrder.mockResolvedValue(prepared);
      api.prepareLogistics.mockResolvedValue(prepared);
      render(
        <MemoryRouter>
          <OrdersPage role="manufacturer" mode="manage" initialOrderId="request" />
        </MemoryRouter>,
      );
      fireEvent.click(await screen.findByRole('button', { name: choice }));
      expect(api.prepareLogistics).not.toHaveBeenCalled();
      if (choice === 'Reject') {
        fireEvent.change(screen.getByLabelText(/Decision reason/), {
          target: { value: 'Checked' },
        });
        fireEvent.click(screen.getByRole('button', { name: confirm }));
      }
      await waitFor(() => expect(api.prepareLogistics).toHaveBeenCalledTimes(releases));
      await waitFor(() => expect(api.getOrders.mock.calls.length).toBeGreaterThan(1));
      expect(api.prepareLogistics).toHaveBeenCalledTimes(releases);
      if (releases)
        expect(api.prepareLogistics).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'product-order-select',
            mode: 2,
            distributor: 'carrier',
            fromLocation: 'warehouse',
            toLocation: 'shop',
          }),
        );
    },
  );
  it.each([
    ['confirmed', true, 0, 0],
    ['unsupported', true, 0, 0],
    ['no release needed', false, 0, 0],
  ])(
    'never submits a second custody release after approval: %s',
    async (outcome, hasRelease, batches, separateReleases) => {
      batch.supported.mockResolvedValue(true);
      batch.send.mockReset().mockResolvedValue(outcome);
      api.prepareLogistics.mockReset();
      api.getOrders.mockResolvedValue({
        ...state,
        shipmentReviewSupported: true,
        catalogue: [{ itemId: 'item', name: 'Cocoa', kind: 1, unit: 'g', batches: ['batch'] }],
        orders: [
          {
            ...order,
            seller: actor,
            buyer: distributor,
            isRequestOnly: true,
            decision: { status: 0 },
            custodyOrder: { arranged: false, dispatched: '0', received: '0' },
          },
        ],
      });
      const transaction = { chainId: 31337, to: actor, data: '0x01', value: '0x0' };
      api.prepareOrder.mockReset().mockResolvedValue({
        transaction,
        ...(hasRelease ? { releaseTransaction: transaction } : {}),
      });
      api.prepareLogistics.mockResolvedValue({ transaction });
      render(
        <MemoryRouter>
          <OrdersPage role="supplier" mode="manage" initialOrderId="request" />
        </MemoryRouter>,
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
      await waitFor(() => expect(api.getOrders.mock.calls.length).toBeGreaterThan(1));
      expect(api.prepareOrder.mock.calls[0][0]).not.toHaveProperty('withRelease');
      expect(batch.send).toHaveBeenCalledTimes(batches);
      expect(api.prepareLogistics).toHaveBeenCalledTimes(separateReleases);
    },
  );
  it('never offers a second seller action after a confirmed approval, even during stale readback', async () => {
    api.getOrders.mockResolvedValue({
      ...state,
      productDeliverySupported: true,
      catalogue: [
        {
          itemId: 'item',
          name: 'Confirmed product',
          kind: 2,
          credentialStatus: 1,
          unit: 'each',
          batches: ['batch'],
          storageLocations: [],
        },
      ],
      orders: [
        {
          ...order,
          seller: actor,
          buyer: distributor,
          isRequestOnly: true,
          decision: { status: 0 },
          productDelivery: { stage: 0 },
          deliveryReceivingLocation: 'shop',
        },
      ],
    });
    api.prepareOrder.mockResolvedValue({
      transaction: { chainId: 31337, to: actor, data: '0x1234', value: '0x0' },
    });
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" mode="manage" initialOrderId="request" />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(api.getOrders.mock.calls.length).toBeGreaterThan(1));
    expect(screen.queryByRole('button', { name: 'Arrange delivery' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Release delivery to Distributor' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
    expect(api.prepareOrder).toHaveBeenCalledTimes(1);
    expect(api.prepareOrder.mock.calls[0][0].action).toBe('decide-request');
  });
  it('requests scoped browse mode on browse views instead of unscoped order state', async () => {
    api.getOrders.mockResolvedValue({
      ...state,
      catalogue: [
        {
          itemId: 'ingredient',
          name: 'Browse Ingredient',
          seller: 'supplier',
          sellerName: 'Supplier A',
          kind: 1,
          unit: 'kg',
          batches: ['batch'],
          custodyPositions: [
            {
              positionId: 'position',
              batchId: 'batch',
              warehouseName: 'Warehouse A',
              distributorName: 'Distributor A',
              available: '40',
              orderable: true,
            },
          ],
        },
      ],
    });
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" mode="browse" />
      </MemoryRouter>,
    );
    expect(await screen.findByText('Browse Ingredient')).toBeTruthy();
    expect(api.getOrders).toHaveBeenCalledWith('browse', { refresh: false });
  });
});

it('gives a Retailer product order one credential section, delivery facts and a shipment link', async () => {
  const distributor = '0x2000000000000000000000000000000000000002';
  api.getOrders.mockResolvedValue({
    ...state,
    role: 'RETAILER',
    productDeliverySupported: true,
    catalogue: [
      {
        itemId: 'item',
        name: 'Shop product',
        kind: 2,
        credentialStatus: 1,
        unit: 'each',
        batches: ['batch'],
        storageLocations: [],
      },
    ],
    orders: [
      {
        orderId: 'request',
        itemId: 'item',
        seller: distributor,
        buyer: actor,
        requested: '5',
        expiresAt: 4_000_000_000,
        decision: { status: 1 },
        productDelivery: { mode: 2, stage: 4, distributor, transferId: 'transfer' },
      },
    ],
    logistics: {
      warehouses: [],
      shipments: [
        {
          orderId: 'request',
          shipmentId: 'transfer',
          kind: 'product',
          sender: distributor,
          recipient: actor,
          quantity: '5',
          received: '0',
          status: 1,
        },
      ],
    },
  });
  render(
    <MemoryRouter>
      <OrdersPage role="retailer" mode="manage" initialOrderId="request" />
    </MemoryRouter>,
  );
  expect(await screen.findByText('Distributor stock delivery')).toBeTruthy();
  expect(screen.getByRole('button', { name: /View shipment & receipt/ })).toBeTruthy();
  expect(screen.getByText('Awaiting receipt')).toBeTruthy();
  await waitFor(() => expect(screen.getAllByText('Company credentials')).toHaveLength(1));
});

it('preserves confirmed order tracking and navigates to orders when optional Company Role VC attachment fails', async () => {
  Object.defineProperty(window, 'ethereum', { configurable: true, value: { request: vi.fn() } });
  const identitySpy = vi.spyOn(authApi, 'getMyCompanyIdentity').mockResolvedValue({
    identity: {
      registryCredentialId: '0x' + 'aa'.repeat(32),
      credentialId: '0x' + 'aa'.repeat(32),
      lifecycleStatus: 'ACTIVE',
      companyName: 'Buyer Co',
      role: 'MANUFACTURER',
    },
  } as Awaited<ReturnType<typeof authApi.getMyCompanyIdentity>>);
  api.getOrders.mockResolvedValue({
    ...state,
    catalogue: [
      {
        itemId: 'item',
        name: 'Tracked ingredient',
        seller: 'supplier',
        sellerName: 'Supplier Company',
        kind: 1,
        unit: 'kg',
        active: true,
        batches: ['batch'],
        batchDetails: [{ status: 1, expiresAt: '2000000000', supplierAvailable: '50' }],
        custodyPositions: [
          {
            positionId: 'position',
            batchId: 'batch',
            available: '20',
            orderable: true,
            warehouseName: 'Warehouse A',
          },
        ],
      },
    ],
  });
  api.prepareOrder.mockResolvedValue({
    resultId: '0x' + 'bb'.repeat(32),
    transaction: { chainId: 31337, to: actor, data: '0x1234', value: '0x0' },
  });
  transaction.submit.mockResolvedValueOnce({
    status: 1,
    hash: '0x' + 'cc'.repeat(64),
    blockNumber: 42,
  });
  api.attachCompanyCredential.mockRejectedValueOnce(
    Object.assign(new Error('The wallet request was cancelled.'), { code: 'REJECTED' }),
  );
  const notices: Array<{ message: string; type: string }> = [];
  const onNotice = (event: Event) => {
    notices.push((event as CustomEvent<{ message: string; type: string }>).detail);
  };
  window.addEventListener('tracechain:notice', onNotice);
  try {
    render(
      <MemoryRouter>
        <OrdersPage role="manufacturer" />
      </MemoryRouter>,
    );
    await screen.findByText('Tracked ingredient');
    fireEvent.click(screen.getByRole('button', { name: 'Request quantity' }));
    const vcSwitch = await screen.findByRole('switch', { name: 'Attach company credential' });
    fireEvent.click(vcSwitch);
    fireEvent.change(screen.getByLabelText(/Requested quantity/), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText(/Response deadline/), {
      target: { value: '2030-01-01T00:00' },
    });
    fireEvent.change(screen.getByLabelText(/Your receiving location/), {
      target: { value: 'factory' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Submit request' }));

    await waitFor(() => expect(api.attachCompanyCredential).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Submit request' })).toBeNull(),
    );
    const tracked = pendingRequestFor({
      wallet: actor,
      chainId: 31337,
      contractAddress: actor,
    });
    expect(tracked).toMatchObject({
      requestId: '0x' + 'bb'.repeat(32),
      stage: 'confirmed',
    });
    expect(
      notices.some((entry) =>
        /Order confirmed, but your Company Role VC was not attached/i.test(entry.message),
      ),
    ).toBe(true);
  } finally {
    window.removeEventListener('tracechain:notice', onNotice);
    identitySpy.mockRestore();
  }
});
