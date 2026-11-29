// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { BackNavigation } from './BackNavigation';
import { safeListReturn, useRecordId } from './ListNavigation';
import { WorkspaceLayout } from '../../features/workspaces/WorkspaceLayout';
import { workspacePath } from '../../features/workspaces/workspace-paths';
import type { WorkspaceRole } from '../../features/workspaces/workspace-navigation';
import { ShipmentList } from '../../features/orders/ShipmentList';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const rows = Array.from({ length: 34 }, (_, index) => ({
  shipmentId: `shipment-${index}`,
  itemName: `Item ${String(index).padStart(2, '0')}`,
  kind: 'ingredient',
  sender: 'sender',
  recipient: 'recipient',
  status: 1,
  dispatchedAt: 1800000000 + index,
  quantity: '4',
  unit: 'kg',
}));
function Records() {
  const [id, select] = useRecordId('shipmentId');
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output aria-label="Current location">{location.pathname + location.search}</output>
      <button onClick={() => navigate(-1)}>Browser Back</button>
      <button onClick={() => navigate(1)}>Browser Forward</button>
      {id ? (
        <section>
          <BackNavigation onClick={() => select('')}>Back to shipments</BackNavigation>
          <h2>Shipment details</h2>
          <div role="tablist" aria-label="Record sections">
            <button role="tab" aria-selected>
              History
            </button>
            <button role="tab" aria-selected={false}>
              Documents
            </button>
          </div>
        </section>
      ) : (
        <ShipmentList
          shipments={rows}
          catalogue={[]}
          locationName={() => 'Warehouse'}
          statusLabel={() => 'In transit'}
          onOpen={select}
        />
      )}
    </>
  );
}
function Shell({
  role = 'manufacturer',
  wallet = 'wallet-a',
}: {
  role?: WorkspaceRole;
  wallet?: string;
}) {
  return (
    <WorkspaceLayout
      role={role}
      page="shipments"
      pathForPage={(page) => workspacePath(role, page)}
      status="Wallet authorized"
      identity={{ companyName: 'Company', credentialStatus: 'ACTIVE', role, walletAddress: wallet }}
    >
      <Records />
    </WorkspaceLayout>
  );
}

it.each(['supplier', 'manufacturer', 'distributor', 'retailer', 'admin'] as const)(
  'uses one Back control and removes only parent tabs for %s details',
  async (role) => {
    render(
      <MemoryRouter initialEntries={[`/${role}/shipments`]}>
        <Shell role={role} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getAllByRole('button', { name: 'View details' })[0]);
    expect(screen.getByRole('heading', { name: 'Shipment details' })).toBeTruthy();
    expect(document.querySelector('.workspace-section-tabs')).toBeNull();
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.queryByLabelText('Table pagination')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Back to shipments' })).toHaveLength(1);
    expect(screen.getByRole('tablist', { name: 'Record sections' })).toBeTruthy();
    const back = screen.getByRole('button', { name: 'Back to shipments' });
    expect(
      back.compareDocumentPosition(screen.getByRole('heading', { name: 'Shipment details' })) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(document.querySelector('.workspace-sidebar')).toBeTruthy();
    fireEvent.click(back);
    await screen.findByRole('searchbox');
    expect(screen.getByLabelText('Current location').textContent).toBe(`/${role}/shipments`);
  },
);

it('restores list controls, pagination and scroll after the list is unmounted for a detail', async () => {
  render(
    <StrictMode>
      <MemoryRouter initialEntries={['/manufacturer/shipments']}>
        <Shell />
      </MemoryRouter>
    </StrictMode>,
  );
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Item' } });
  fireEvent.change(screen.getByRole('combobox', { name: 'Sort' }), { target: { value: 'item' } });
  fireEvent.change(screen.getByRole('combobox', { name: 'Records per page' }), {
    target: { value: '25' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  const content = document.getElementById('workspace-content')!;
  content.scrollTop = 240;
  fireEvent.scroll(content);
  fireEvent.click(screen.getAllByRole('button', { name: 'View details' })[0]);
  content.scrollTop = 0;
  fireEvent.click(screen.getByRole('button', { name: 'Back to shipments' }));
  await screen.findByRole('searchbox');
  expect(screen.getByRole('searchbox')).toHaveProperty('value', 'Item');
  expect(screen.getByRole('combobox', { name: 'Sort' })).toHaveProperty('value', 'item');
  expect(screen.getByRole('combobox', { name: 'Records per page' })).toHaveProperty('value', '25');
  expect(screen.getByText('26–34 of 34')).toBeTruthy();
  await waitFor(() => expect(content.scrollTop).toBe(240));
});

it('retains deep links and Browser Back/Forward without relying on history for the explicit Back control', async () => {
  render(
    <MemoryRouter initialEntries={['/manufacturer/shipments']}>
      <Shell />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getAllByRole('button', { name: 'View details' })[0]);
  const detail = screen.getByLabelText('Current location').textContent;
  fireEvent.click(screen.getByRole('button', { name: 'Browser Back' }));
  await screen.findByRole('searchbox');
  fireEvent.click(screen.getByRole('button', { name: 'Browser Forward' }));
  await screen.findByRole('heading', { name: 'Shipment details' });
  expect(screen.getByLabelText('Current location').textContent).toBe(detail);
});

it('has a reliable parent fallback for a direct/new-tab/reloaded detail even with an outside history entry', () => {
  render(
    <MemoryRouter
      initialEntries={['/outside', '/manufacturer/shipments?shipmentId=direct']}
      initialIndex={1}
    >
      <Shell />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Back to shipments' }));
  expect(screen.getByRole('searchbox')).toBeTruthy();
  expect(screen.getByLabelText('Current location').textContent).toBe('/manufacturer/shipments');
});

it('discards list settings when the wallet changes', () => {
  const { rerender } = render(
    <MemoryRouter initialEntries={['/manufacturer/shipments']}>
      <Shell />
    </MemoryRouter>,
  );
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Item 01' } });
  rerender(
    <MemoryRouter initialEntries={['/manufacturer/shipments']}>
      <Shell wallet="wallet-b" />
    </MemoryRouter>,
  );
  expect(screen.getByRole('searchbox')).toHaveProperty('value', '');
});

it.each([
  'https://evil.example',
  '//evil.example/manufacturer/orders',
  '/supplier/orders',
  '/manufacturer/shipments?shipmentId=record',
  '/manufacturer/product-batches?view=products-new',
  '/manufacturer/orders#fragment',
  '/manufacturer/orders?returnTo=//evil.example',
  '/manufacturer\\orders',
])('rejects unsafe or non-list return destinations: %s', (value) => {
  expect(safeListReturn(value, 'manufacturer')).toBeUndefined();
});

it('allows the original direction tab while rejecting detail return destinations', () => {
  expect(safeListReturn('/manufacturer/product-orders?direction=received', 'manufacturer')).toBe(
    '/manufacturer/product-orders?direction=received',
  );
});

it('returns to the originating list when a record opens on a different page', async () => {
  function CrossPage() {
    const location = useLocation();
    const navigate = useNavigate();
    const detail = location.pathname.includes('product-batches');
    return (
      <WorkspaceLayout
        role="manufacturer"
        page={detail ? 'products' : 'ingredients'}
        pathForPage={(page) => workspacePath('manufacturer', page)}
        status="Wallet authorized"
      >
        {detail ? (
          <>
            <BackNavigation onClick={() => navigate('/manufacturer/product-batches')}>
              Back to products
            </BackNavigation>
            <h2>Product detail</h2>
          </>
        ) : (
          <>
            <h2>Supplier catalogue</h2>
            <button
              onClick={() => navigate('/manufacturer/product-batches?view=product-detail&id=batch')}
            >
              Open product
            </button>
          </>
        )}
      </WorkspaceLayout>
    );
  }
  render(
    <MemoryRouter initialEntries={['/manufacturer/ingredients']}>
      <CrossPage />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Open product' }));
  fireEvent.click(screen.getByRole('button', { name: 'Back to ingredients' }));
  expect(await screen.findByRole('heading', { name: 'Supplier catalogue' })).toBeTruthy();
});

it('uses the most recently visited list rather than an earlier tab as the record origin', async () => {
  function TabbedOrders() {
    const location = useLocation();
    const navigate = useNavigate();
    const page = location.pathname.endsWith('product-orders') ? 'product-orders' : 'orders';
    return (
      <WorkspaceLayout
        role="manufacturer"
        page={page}
        pathForPage={(id) => workspacePath('manufacturer', id)}
        status="Wallet authorized"
      >
        <OrderSelection />
        <button onClick={() => navigate('/manufacturer/product-orders')}>Change order list</button>
      </WorkspaceLayout>
    );
  }
  function OrderSelection() {
    const [id, select] = useRecordId('orderId');
    const location = useLocation();
    return (
      <>
        <output aria-label="Orders location">{location.pathname + location.search}</output>
        {id ? (
          <>
            <BackNavigation onClick={() => select('')}>Back to orders</BackNavigation>
            <h2>Order details</h2>
          </>
        ) : (
          <button onClick={() => select('order')}>Open order</button>
        )}
      </>
    );
  }
  render(
    <MemoryRouter initialEntries={['/manufacturer/orders']}>
      <TabbedOrders />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Change order list' }));
  fireEvent.click(screen.getByRole('button', { name: 'Open order' }));
  fireEvent.click(screen.getByRole('button', { name: 'Back to orders' }));
  await waitFor(() =>
    expect(screen.getByLabelText('Orders location').textContent).toBe(
      '/manufacturer/product-orders',
    ),
  );
});
