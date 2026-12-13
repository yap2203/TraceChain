// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { CatalogueBrowser } from './CatalogueBrowser';
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Retailer product catalogue data', () => {
  it('requests a product only from Distributor warehouse stock', () => {
    const request = vi.fn();
    const item = {
      itemId: 'product-item',
      batches: ['product-batch'],
      name: 'Dark chocolate bar',
      kind: 2,
      credentialStatus: 1,
      seller: 'manufacturer',
      active: true,
      unit: 'each',
      batchDetails: [{ batchId: 'product-batch', manufacturerAvailable: '42' }],
      storageLocations: [
        {
          batchId: 'product-batch',
          distributor: 'carrier',
          location: 'warehouse',
          warehouseName: 'Warehouse A',
          available: '20',
        },
      ],
    };
    render(
      <MemoryRouter>
        <CatalogueBrowser
          actor="retailer"
          role="retailer"
          items={[item]}
          busy={false}
          onQuantityRequest={request}
          onEvidenceRequest={vi.fn()}
          onOpenEvidence={vi.fn()}
          locations={[{ location: 'shop', label: 'My shop' }]}
        />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Request quantity' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByRole('option', { name: /Seller stock/ })).toBeNull();
    expect(within(dialog).getByRole('option', { name: /Warehouse A/ })).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText(/Requested quantity/), {
      target: { value: '2' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Response deadline/), {
      target: { value: '2099-01-01T12:00' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Your receiving location/), {
      target: { value: 'shop' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit request' }));
    expect(request).toHaveBeenCalledWith(
      item,
      expect.objectContaining({
        custodySource: { distributor: 'carrier', location: 'warehouse' },
      }),
    );
  });

  it('shows orderable inventory, recorded origin and current linked-credential status', () => {
    render(
      <CatalogueBrowser
        actor="retailer"
        role="retailer"
        items={[
          {
            itemId: 'product-item',
            batches: ['product-batch'],
            name: 'Dark chocolate bar',
            kind: 2,
            credentialStatus: 1,
            seller: 'manufacturer',
            sellerName: 'Actual Manufacturer',
            active: true,
            countryOfOrigin: 'Malaysia',
            credentialLabel: 'Linked credentials active',
            unit: 'each',
            batchDetails: [{ batchId: 'product-batch', manufacturerAvailable: '42' }],
          },
        ]}
        busy={false}
        onQuantityRequest={vi.fn()}
        onEvidenceRequest={vi.fn()}
        onOpenEvidence={vi.fn()}
        locations={[]}
      />,
    );

    const card = screen.getByText('Dark chocolate bar').closest('.catalogue-card') as HTMLElement;
    expect(within(card).getByText('Malaysia')).toBeTruthy();
    expect(within(card).getByText('42 each')).toBeTruthy();
    expect(within(card).getByText('Linked credentials active')).toBeTruthy();
    expect(card.textContent).not.toContain('Not published');
    expect(within(card).queryByText('Indicative price')).toBeNull();
  });
});
const manufacturerPresentation = {
  hideIntro: true,
  resultNoun: { singular: 'ingredient', plural: 'ingredients' },
  ingredientStockLabels: { supplier: 'At supplier', distributor: 'At distributor' },
};
describe('Manufacturer requests with Supplier-selected fulfilment', () => {
  it('uses a compact, action-first request modal with a portrait image and long values', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    window.dispatchEvent(new Event('resize'));
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:portrait-ingredient'),
      revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(new Blob(['portrait'], { type: 'image/webp' }), { status: 200 }),
        ),
    );
    const item = {
      itemId: 'portrait-item',
      batches: ['batch'],
      name: 'Single Origin Fermented Cocoa Powder With A Long Ingredient Name',
      kind: 1,
      seller: 'supplier',
      sellerName: 'Highland Sustainable Ingredients Cooperative With A Long Name',
      sellerRole: 'SUPPLIER',
      sellerLogoPath: undefined,
      imagePath: '/catalogue/portrait-item/image',
      active: true,
      credentialStatus: 1,
      evidenceAvailability:
        'Active credential with Supplier-provided evidence available through the existing request workflow',
      category: 'Cocoa and chocolate ingredients',
      countryOfOrigin: 'Malaysia',
      batchReference: 'COCOA-PORTRAIT-2026-LONG-REFERENCE',
      price: '50.00',
      currency: 'MYR',
      unit: 'kg',
      batchDetails: [
        {
          batchId: 'batch',
          supplierAvailable: '100',
          totalQuantity: '125',
          producedAt: '2000000000',
          expiresAt: '2100000000',
        },
      ],
      custodyPositions: [],
    };
    render(
      <CatalogueBrowser
        actor="manufacturer"
        role="manufacturer"
        items={[item]}
        busy={false}
        onQuantityRequest={vi.fn()}
        onEvidenceRequest={vi.fn()}
        onOpenEvidence={vi.fn()}
        locations={[{ location: 'factory', label: 'My factory' }]}
        presentation={manufacturerPresentation}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Request quantity' }));
    // Details are on the page; the quantity form opens in a modal on top.
    const page = document.querySelector('.catalogue-detail-page') as HTMLElement;
    const dialog = screen.getByRole('dialog');
    const photo = await within(page).findByAltText(`Supplier-provided image of ${item.name}`);
    expect(photo.classList.contains('catalogue-image--large')).toBe(true);
    expect(within(page).getByText(item.sellerName)).toBeTruthy();
    expect(within(page).getByText('MYR 50.00 / kg')).toBeTruthy();
    const stock = page.querySelector('.catalogue-stock-section') as HTMLElement;
    expect(within(stock).getByText('At supplier').nextElementSibling?.textContent).toBe('100 kg');
    expect(within(stock).getByText('At distributor').nextElementSibling?.textContent).toBe(
      'No stock',
    );
    expect(within(stock).getAllByText('No stock')).toHaveLength(1);
    expect(within(dialog).getByLabelText(/Requested quantity \(kg\)/)).toBeTruthy();
    expect(within(page).getByRole('heading', { name: 'Batch details' })).toBeTruthy();
    expect(within(page).getByText(item.batchReference)).toBeTruthy();
    expect(within(page).getByText('Credential lifecycle').nextElementSibling?.textContent).toBe(
      'Active',
    );
  });

  it('keeps Supplier, Distributor and unavailable stock balances separate', () => {
    const items = [
      {
        itemId: 'without-custody',
        batches: ['batch-a'],
        name: 'Cocoa powder',
        kind: 1,
        seller: 'supplier',
        active: true,
        unit: 'kg',
        batchDetails: [{ batchId: 'batch-a', supplierAvailable: '100' }],
        custodyPositions: [],
      },
      {
        itemId: 'with-custody',
        batches: ['batch-b'],
        name: 'Rice flour',
        kind: 1,
        seller: 'supplier',
        active: true,
        unit: 'kg',
        batchDetails: [{ batchId: 'batch-b', supplierAvailable: '75' }],
        custodyPositions: [
          { batchId: 'batch-b', available: '12', orderable: true },
          { batchId: 'batch-b', available: '8', orderable: true },
        ],
      },
      {
        itemId: 'stock-unavailable',
        batches: ['batch-c'],
        name: 'Unknown stock ingredient',
        kind: 1,
        seller: 'supplier',
        active: true,
        unit: 'kg',
        batchDetails: [{ batchId: 'batch-c' }],
      },
    ];
    const { container } = render(
      <CatalogueBrowser
        actor="manufacturer"
        role="manufacturer"
        items={items}
        busy={false}
        onQuantityRequest={vi.fn()}
        onEvidenceRequest={vi.fn()}
        onOpenEvidence={vi.fn()}
        presentation={manufacturerPresentation}
      />,
    );

    expect(screen.getByText('3 ingredients')).toBeTruthy();
    const noCustody = screen.getByText('Cocoa powder').closest('.catalogue-card') as HTMLElement;
    expect(within(noCustody).getByText('At supplier').nextElementSibling?.textContent).toBe(
      '100 kg',
    );
    expect(within(noCustody).getByText('At distributor').nextElementSibling?.textContent).toBe(
      'No stock',
    );
    const positiveCustody = screen
      .getByText('Rice flour')
      .closest('.catalogue-card') as HTMLElement;
    expect(
      within(positiveCustody).getByText('At distributor').nextElementSibling?.textContent,
    ).toBe('20 kg');
    const unavailable = screen
      .getByText('Unknown stock ingredient')
      .closest('.catalogue-card') as HTMLElement;
    expect(within(unavailable).getAllByText('Stock unavailable')).toHaveLength(2);
    expect(container.textContent).not.toContain('Supplier:');
  });

  it('shows the conditional no-custody message without removing View details', () => {
    render(
      <CatalogueBrowser
        actor="manufacturer"
        role="manufacturer"
        items={[
          {
            itemId: 'item',
            batches: ['batch'],
            name: 'Warehouse-only ingredient',
            kind: 1,
            seller: 'supplier',
            active: true,
            unit: 'kg',
            batchDetails: [{ batchId: 'batch', supplierAvailable: '100' }],
            custodyPositions: [],
          },
        ]}
        busy={false}
        onQuantityRequest={vi.fn()}
        onEvidenceRequest={vi.fn()}
        onOpenEvidence={vi.fn()}
        presentation={{ ...manufacturerPresentation, distributorStockRequired: true }}
      />,
    );
    expect(screen.getByText('Not yet available to request')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'View details' })).toBeTruthy();
  });

  it('requires a receiving location and requests from Distributor warehouse stock', () => {
    const request = vi.fn().mockResolvedValue(undefined);
    const item = {
      itemId: 'item',
      batches: ['batch'],
      name: 'Actual flour',
      kind: 1,
      seller: 'supplier',
      sellerName: 'Supplier Company',
      active: true,
      unit: 'kg',
      batchDetails: [{ batchId: 'batch', supplierAvailable: '1000' }],
      custodyPositions: [
        {
          positionId: 'position',
          batchId: 'batch',
          warehouseName: 'Warehouse A',
          quantity: '50',
          reserved: '30',
          available: '20',
          orderable: true,
        },
      ],
    };
    render(
      <CatalogueBrowser
        actor="manufacturer"
        role="manufacturer"
        items={[item]}
        busy={false}
        onQuantityRequest={request}
        onEvidenceRequest={vi.fn()}
        onOpenEvidence={vi.fn()}
        locations={[{ location: 'factory', label: 'My factory' }]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Request quantity' }));
    const dialog = screen.getByRole('dialog');
    expect(screen.getByRole('img', { name: 'Ingredient image placeholder' })).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText(/Requested quantity/), {
      target: { value: '12' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Response deadline/), {
      target: { value: '2099-01-01T12:00' },
    });
    const submit = within(dialog).getByRole('button', {
      name: 'Submit request',
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(within(dialog).queryByRole('option', { name: /Seller stock/ })).toBeNull();
    fireEvent.change(within(dialog).getByLabelText(/Your receiving location/), {
      target: { value: 'factory' },
    });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    expect(request).toHaveBeenCalledWith(
      item,
      expect.objectContaining({
        location: 'factory',
        quantity: '12',
        positionId: 'position',
      }),
    );
  });
});

describe('Manufacturer custody-only ingredient browsing', () => {
  const now = Math.floor(Date.now() / 1000);
  const ingredient = (name: string, expiresAt: number, positions: object[]) => ({
    itemId: name,
    batches: ['batch-' + name],
    name,
    kind: 1,
    seller: 'supplier',
    sellerName: 'Supplier Co',
    active: true,
    credentialStatus: 1,
    unit: 'g',
    batchDetails: [{ batchId: 'batch-' + name, supplierAvailable: '500', expiresAt }],
    custodyPositions: positions.map((position) => ({ batchId: 'batch-' + name, ...position })),
  });
  const held = {
    positionId: 'p1',
    distributor: 'distributor',
    location: 'warehouse',
    warehouseName: 'North warehouse',
    distributorName: 'Bayu Logistics',
    available: '120',
    orderable: true,
  };
  it('shows only unexpired ingredients in custody, naming the custody that holds them', () => {
    render(
      <MemoryRouter>
        <CatalogueBrowser
          actor="manufacturer"
          role="manufacturer"
          items={[
            ingredient('Held cocoa', now + 86_400 * 60, [held]),
            ingredient('Supplier only', now + 86_400 * 60, []),
            ingredient('Expired in custody', now - 60, [{ ...held, positionId: 'p2' }]),
            ingredient('Empty custody', now + 86_400 * 60, [
              { ...held, positionId: 'p3', available: '0' },
            ]),
          ]}
          busy={false}
          onQuantityRequest={vi.fn()}
          onEvidenceRequest={vi.fn()}
          onOpenEvidence={vi.fn()}
          presentation={{ ...manufacturerPresentation, custodyOnly: true }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('Held cocoa')).toBeTruthy();
    expect(screen.queryByText('Supplier only')).toBeNull();
    expect(screen.queryByText('Expired in custody')).toBeNull();
    expect(screen.queryByText('Empty custody')).toBeNull();
    expect(screen.getByText('North warehouse · Bayu Logistics · 120 g')).toBeTruthy();
    expect(screen.queryByText('At supplier')).toBeNull();
    // Laid out like the Supplier's "My ingredients", with a request action on each card.
    expect(screen.getByText('Ingredients in custody')).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Ingredient view' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Request quantity' }));
    expect(screen.getByRole('dialog', { name: /Request quantity — Held cocoa/ })).toBeTruthy();
  });
});

describe('CatalogueBrowser list/grid view and clickable cards', () => {
  it('supports list and grid views, opens details on card click, and shows custody stock on product cards', () => {
    window.localStorage.removeItem('tracechain:catalogue-view');
    const item = {
      itemId: 'product-custody-item',
      batches: ['product-batch'],
      name: 'Custody Chocolate Bar',
      kind: 2,
      credentialStatus: 1,
      seller: 'manufacturer',
      sellerName: 'Acme Foods',
      active: true,
      unit: 'each',
      batchDetails: [{ batchId: 'product-batch', manufacturerAvailable: '0' }],
      storageLocations: [
        {
          batchId: 'product-batch',
          distributor: 'carrier',
          location: 'warehouse',
          warehouseName: 'Warehouse A',
          available: '20',
        },
      ],
    };
    const { container } = render(
      <MemoryRouter>
        <CatalogueBrowser
          actor="retailer"
          role="retailer"
          items={[item]}
          busy={false}
          onQuantityRequest={vi.fn()}
          onEvidenceRequest={vi.fn()}
          onOpenEvidence={vi.fn()}
          locations={[{ location: 'shop', label: 'My shop' }]}
        />
      </MemoryRouter>,
    );

    expect(container.querySelector('.ingredient-grid--list')).toBeTruthy();
    expect(screen.getByText('20 each in custody')).toBeTruthy();

    const toggle = screen.getByRole('group', { name: 'Catalogue view' });
    fireEvent.click(within(toggle).getByRole('button', { name: 'Grid view' }));
    expect(container.querySelector('.ingredient-grid--grid')).toBeTruthy();
    expect(window.localStorage.getItem('tracechain:catalogue-view')).toBe('grid');

    const card = container.querySelector('.ingredient-card.is-clickable');
    expect(card).toBeTruthy();
    fireEvent.click(card!);
    expect(screen.getByRole('button', { name: /Back to catalogue/ })).toBeTruthy();
  });

  it('renders attached product VC panel for Retailer when storageLocations is empty', async () => {
    const item = {
      itemId: 'product-item',
      batches: ['0x' + '11'.repeat(32)],
      name: 'Dark chocolate bar',
      kind: 2,
      credentialStatus: 1,
      seller: '0x3000000000000000000000000000000000000003',
      sellerName: 'Actual Manufacturer',
      active: true,
      unit: 'each',
      batchDetails: [{ batchId: '0x' + '11'.repeat(32), manufacturerAvailable: '310' }],
      storageLocations: [],
      credentialPanelResourceId: '0x' + '11'.repeat(32),
      credentialPanel: {
        counts: { attached: 1, pendingVp: 0, verified: 0 },
        items: [
          {
            credentialKind: 'PRODUCT_BATCH',
            label: 'Product batch credential',
            holderWallet: '0x3000000000000000000000000000000000000003',
            holderRole: 'MANUFACTURER',
            attached: true,
            attachmentStatus: 'ACTIVE',
            vpStatus: 'NOT_REQUESTED',
            canRequestVp: true,
            canSubmitVp: false,
            canVerifyVp: false,
          },
        ],
      },
    };
    const { container } = render(
      <MemoryRouter>
        <CatalogueBrowser
          actor="0x4000000000000000000000000000000000000004"
          role="retailer"
          items={[item]}
          busy={false}
          onQuantityRequest={vi.fn()}
          onEvidenceRequest={vi.fn()}
          onOpenEvidence={vi.fn()}
          locations={[{ location: 'shop', label: 'My shop' }]}
        />
      </MemoryRouter>,
    );

    fireEvent.click(container.querySelector('.ingredient-card.is-clickable')!);
    expect(screen.getAllByText('Product batch credential').length).toBeGreaterThan(0);
    expect(await screen.findByRole('button', { name: /Request details/i })).toBeTruthy();
  });
});
