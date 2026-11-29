import { authRequestScope, resetAuthRequestScope } from '../auth/auth-request-scope';
import { beginNavigationData, observeNavigationData } from './action-counts';
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { useListState } from '../../components/ui/ListNavigation';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceLayout } from './WorkspaceLayout';
import { WorkspacePageHeading } from './shared/WorkspacePageHeading';
import { WorkspaceGuide } from './WorkspaceGuide';
import {
  workspaceNavigation,
  workspaceNavigationGroups,
  workspaceSection,
  type WorkspaceRole,
} from './workspace-navigation';
import { workspacePath, workspacePage } from './workspace-paths';

afterEach(() => {
  cleanup();
  resetAuthRequestScope();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'clipboard');
});
const wallet = '0x1000000000000000000000000000000000000001';
function StatefulList() {
  const [search, setSearch] = useListState('test.search', '');
  const [page, setPage] = useListState('test.page', 1);
  return (
    <>
      <input
        aria-label="List search"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <button onClick={() => setPage(3)}>Third page</button>
      <output aria-label="List page">{page}</output>
    </>
  );
}
function RoutedWorkspace({ role = 'manufacturer' }: { role?: WorkspaceRole }) {
  const location = useLocation(),
    navigate = useNavigate();
  const page = workspacePage(role, location.pathname.replace(`/${role}/`, ''));
  return (
    <>
      <output aria-label="Route">{location.pathname + location.search}</output>
      <button onClick={() => navigate(-1)}>Browser Back</button>
      <button onClick={() => navigate(1)}>Browser Forward</button>
      <WorkspaceLayout
        role={role}
        page={page}
        pathForPage={(id) => workspacePath(role, id)}
        status="Authorized"
        identity={{
          companyName: 'Registered company',
          credentialStatus: 'ACTIVE',
          role,
          walletAddress: wallet,
        }}
      >
        <StatefulList />
      </WorkspaceLayout>
    </>
  );
}
function show(page = 'overview', role: WorkspaceRole = 'supplier') {
  return render(
    <MemoryRouter initialEntries={[workspacePath(role, page)]}>
      <WorkspaceLayout
        role={role}
        page={page}
        pathForPage={(id) => workspacePath(role, id)}
        status="Wallet authorized"
        identity={{
          companyName: 'Registered company',
          credentialStatus: 'ACTIVE',
          role,
          walletAddress: wallet,
        }}
        accountAction={<button>Sign out</button>}
      >
        <p>Workspace contents</p>
      </WorkspaceLayout>
    </MemoryRouter>,
  );
}

it('toggles the whole parent row without navigating and opens the selected child', () => {
  render(
    <MemoryRouter initialEntries={['/manufacturer/overview']}>
      <RoutedWorkspace />
    </MemoryRouter>,
  );
  const button = screen.getByRole('button', { name: /^Expand Orders/ });
  fireEvent.click(within(button).getByText('Orders'));
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByLabelText('Route').textContent).toBe('/manufacturer/overview');
  fireEvent.click(button);
  expect(button.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(button);
  fireEvent.click(screen.getByRole('link', { name: /^Product requests/ }));
  expect(screen.getByLabelText('Route').textContent).toBe('/manufacturer/product-orders');
});

it('synchronizes child links and page tabs, preserving list state and browser Back/Forward without fetching', () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  render(
    <MemoryRouter initialEntries={['/manufacturer/orders']}>
      <RoutedWorkspace />
    </MemoryRouter>,
  );
  const nav = screen.getByRole('navigation', { name: /navigation$/ });
  fireEvent.change(screen.getByLabelText('List search'), { target: { value: 'Cocoa' } });
  fireEvent.click(screen.getByRole('button', { name: 'Third page' }));
  fireEvent.click(within(nav).getByRole('link', { name: /Product requests/ }));
  expect(screen.getByLabelText('Route').textContent).toBe('/manufacturer/product-orders');
  expect(screen.getByRole('tab', { name: /Product requests/ }).getAttribute('aria-selected')).toBe(
    'true',
  );
  fireEvent.click(screen.getByRole('tab', { name: 'Ingredient requests to Suppliers' }));
  expect((screen.getByLabelText('List search') as HTMLInputElement).value).toBe('Cocoa');
  expect(screen.getByLabelText('List page').textContent).toBe('3');
  fireEvent.click(screen.getByRole('button', { name: 'Browser Back' }));
  expect(screen.getByLabelText('Route').textContent).toBe('/manufacturer/product-orders');
  fireEvent.click(screen.getByRole('button', { name: 'Browser Forward' }));
  expect(screen.getByLabelText('Route').textContent).toBe('/manufacturer/orders');
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it('retains child highlighting on a direct detail link without showing parent list tabs', () => {
  render(
    <MemoryRouter initialEntries={['/manufacturer/product-orders?orderId=existing-order']}>
      <RoutedWorkspace />
    </MemoryRouter>,
  );
  const nav = screen.getByRole('navigation', { name: /navigation$/ });
  expect(
    within(nav)
      .getByRole('link', { name: /Product requests/ })
      .getAttribute('aria-current'),
  ).toBe('page');
  expect(screen.queryByRole('tablist')).toBeNull();
  expect(
    screen.getByRole('button', { name: /^Collapse Orders/ }).getAttribute('aria-expanded'),
  ).toBe('true');
});

it('uses the same expandable links inside the mobile drawer and closes after choosing a child', () => {
  render(
    <MemoryRouter initialEntries={['/manufacturer/overview']}>
      <RoutedWorkspace />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Open navigation' }));
  fireEvent.click(screen.getByRole('button', { name: /^Expand Orders/ }));
  fireEvent.click(screen.getByRole('link', { name: /Product requests/ }));
  expect(screen.getByLabelText('Route').textContent).toBe('/manufacturer/product-orders');
  expect(
    screen.getByRole('button', { name: 'Open navigation' }).getAttribute('aria-expanded'),
  ).toBe('false');
  expect(document.body.style.overflow).toBe('');
});

describe('workspace navigation and guidance', () => {
  it.each([
    ['supplier', 'transfers', 'Custody'],
    ['manufacturer', 'product-orders', 'Orders'],
    ['manufacturer', 'product-shipments', 'Shipments'],
    ['manufacturer', 'transfers', 'Custody'],
    ['distributor', 'product-shipments', 'Deliveries'],
    ['distributor', 'product-inventory', 'Warehouse stock'],
    ['retailer', 'history', 'Deliveries'],
    ['retailer', 'scan', 'Trace a product'],
    ['supplier', 'sent-requests', 'Evidence Exchange'],
    ['manufacturer', 'sent-requests', 'Evidence Exchange'],
    ['distributor', 'sent-requests', 'Evidence Exchange'],
    ['retailer', 'sent-requests', 'Evidence Exchange'],
  ] as const)(
    'expands %s %s on direct load using shared section destinations',
    (role, page, label) => {
      show(page, role);
      const navigation = screen.getByRole('navigation', { name: /navigation$/ });
      const disclosure = within(navigation).getByRole('button', {
        name: new RegExp(`^Collapse ${label}(?:,|$)`),
      });
      expect(disclosure.getAttribute('aria-expanded')).toBe('true');
      const children = document.getElementById(disclosure.getAttribute('aria-controls')!)!;
      expect(
        within(children)
          .getAllByRole('link')
          .map((link) => link.getAttribute('href')),
      ).toEqual(workspaceSection(role, page)!.pages.map(([id]) => workspacePath(role, id)));
      expect(
        within(children)
          .getAllByRole('link')
          .find((link) => link.getAttribute('aria-current') === 'page')
          ?.getAttribute('href'),
      ).toBe(workspacePath(role, page));
      fireEvent.click(disclosure);
      expect(
        within(navigation)
          .getByRole('button', { name: new RegExp(`^Expand ${label}(?:,|$)`) })
          .getAttribute('aria-expanded'),
      ).toBe('false');
      expect(within(children).queryByRole('link')).toBeNull();
    },
  );
  it('keeps single-view Supplier Orders and Shipments as ordinary links', () => {
    show('orders');
    const nav = screen.getByRole('navigation', { name: /navigation$/ });
    expect(
      within(nav).queryByRole('button', { name: /(?:Expand|Collapse) (?:Orders|Shipments)/ }),
    ).toBeNull();
    expect(
      within(nav)
        .getByRole('link', { name: /Ingredient requests from Manufacturers/ })
        .getAttribute('href'),
    ).toBe('/supplier/orders');
  });
  it.each(['manufacturer', 'distributor', 'retailer'] as const)(
    'places an opted-in %s shipment heading before unchanged navigation tabs',
    (role) => {
      render(
        <MemoryRouter>
          <WorkspaceLayout
            role={role}
            page="shipments"
            pathForPage={(id) => workspacePath(role, id)}
            status="Wallet authorized"
          >
            <WorkspacePageHeading>
              <h2>Shipments</h2>
            </WorkspacePageHeading>
            <div aria-label="Shipment filters">Search and statuses</div>
          </WorkspaceLayout>
        </MemoryRouter>,
      );
      const heading = screen.getByRole('heading', { name: 'Shipments', level: 2 });
      const tabs = document.querySelector('.workspace-section-tabs')!;
      expect(heading.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(
        tabs.compareDocumentPosition(screen.getByLabelText('Shipment filters')) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(within(tabs as HTMLElement).getAllByRole('tab').length).toBeGreaterThan(1);
      expect(within(tabs as HTMLElement).getByRole('tab', { selected: true })).toBeTruthy();
    },
  );
  it('groups every existing role route exactly once and starts with Overview', () => {
    for (const role of Object.keys(workspaceNavigation) as WorkspaceRole[]) {
      const ids = workspaceNavigationGroups(role).flatMap((group) => group.items.map(([id]) => id));
      expect(ids[0]).toBe('overview');
      expect(new Set(ids).size).toBe(ids.length);
      expect(workspaceNavigation[role].map(([id]) => id)).toEqual(expect.arrayContaining(ids));
    }
  });
  it('preserves canonical links and marks the active page', () => {
    show('batches');
    const navigation = screen.getByRole('navigation', { name: 'Supplier navigation' });
    const link = within(navigation).getByRole('link', { name: 'My ingredients' });
    expect(link.getAttribute('href')).toBe(workspacePath('supplier', 'batches'));
    expect(link.getAttribute('aria-current')).toBe('page');
    expect(within(navigation).getByRole('region', { name: 'Company' })).toBeTruthy();
  });
  it('shows merged pages as one sidebar entry with tabs for each page', () => {
    show('product-orders', 'manufacturer');
    const navigation = screen.getByRole('navigation', { name: 'Manufacturer navigation' });
    const orders = within(navigation).getByRole('button', {
      name: 'Collapse Orders, action count unavailable',
    });
    expect(orders.getAttribute('aria-expanded')).toBe('true');
    expect(orders.querySelector('a')).toBeNull();
    expect(
      within(navigation)
        .getByRole('link', { name: 'Product requests, action count unavailable' })
        .getAttribute('aria-current'),
    ).toBe('page');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Orders');
    expect(
      screen
        .getByRole('tab', { name: 'Product requests from Retailers, action count unavailable' })
        .getAttribute('aria-selected'),
    ).toBe('true');
    expect(screen.getByRole('tab', { name: 'Ingredient requests to Suppliers' })).toBeTruthy();
  });
  it('moves focus between section tabs with arrow keys without opening them', () => {
    show('product-orders', 'manufacturer');
    const selling = screen.getByRole('tab', {
      name: 'Product requests from Retailers, action count unavailable',
    });
    const buying = screen.getByRole('tab', { name: 'Ingredient requests to Suppliers' });
    expect(selling.tabIndex).toBe(0);
    expect(buying.tabIndex).toBe(-1);
    selling.focus();
    fireEvent.keyDown(selling, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(buying);
    expect(selling.getAttribute('aria-selected')).toBe('true');
  });
  it.each(['supplier', 'manufacturer', 'distributor', 'retailer'] as const)(
    'highlights only the exact information-request page for %s',
    (role) => {
      for (const page of ['requests']) {
        const view = show(page, role);
        const nav = screen.getByRole('navigation', { name: /navigation$/ });
        const active = within(nav)
          .getAllByRole('link')
          .filter((link) => link.getAttribute('aria-current') === 'page');
        expect(active).toHaveLength(1);
        expect(active[0].getAttribute('href')).toBe(workspacePath(role, page));
        view.unmount();
      }
    },
  );
  it('shows role-specific quick actions on the overview', () => {
    render(
      <MemoryRouter initialEntries={[workspacePath('manufacturer', 'overview')]}>
        <WorkspaceGuide />
      </MemoryRouter>,
    );
    const quick = screen.getByRole('region', { name: 'Quick actions' });
    expect(
      within(quick)
        .getByRole('link', { name: /Manage products/ })
        .getAttribute('href'),
    ).toBe(workspacePath('manufacturer', 'products'));
    expect(within(quick).getAllByRole('link')).toHaveLength(3);
  });
  it('uses role-specific sidebar destinations instead of a page guidance panel', () => {
    show('orders');
    expect(screen.queryByText('How to use this page')).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Expand Evidence Exchange, action count unavailable' }),
    ).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Sent requests' })).toBeNull();
  });
  it('closes mobile navigation with Escape and restores focus and scroll', () => {
    show();
    const trigger = screen.getByRole('button', { name: 'Open navigation' });
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.body.style.overflow).toBe('hidden');
    expect(
      screen.getByText('Workspace contents').closest('.workspace-main')?.hasAttribute('inert'),
    ).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.body.style.overflow).toBe('');
    expect(document.activeElement).toBe(trigger);
  });
  it('traps mobile focus and closes after selecting a page', () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation' }));
    screen.getByRole('button', { name: 'Sign out' }).focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByRole('link', { name: /TraceChain/ }));
    fireEvent.click(
      screen.getByRole('link', {
        name: 'Ingredient requests from Manufacturers, action count unavailable',
      }),
    );
    expect(
      screen.getByRole('button', { name: 'Open navigation' }).getAttribute('aria-expanded'),
    ).toBe('false');
  });
  it('reports wallet-copy success without replacing the page', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    show();
    fireEvent.click(screen.getByText('Account details'));
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('Wallet address copied.'),
    );
    expect(writeText).toHaveBeenCalledWith(wallet);
    expect(screen.getByText('Workspace contents')).toBeTruthy();
  });
});

it('shares an accessible red needs-action count between sidebar and destination tabs', async () => {
  show('product-orders', 'manufacturer');
  const pending = {
    orderId: 'only-once',
    seller: wallet,
    buyer: 'other',
    status: 1,
    decision: { status: 0 },
    expiresAt: Date.now() / 1000 + 3600,
  };
  act(() =>
    observeNavigationData(
      '?scope=order-list&direction=received',
      { actor: wallet, orders: [pending, pending] },
      authRequestScope(),
    ),
  );
  expect(screen.getByRole('button', { name: 'Collapse Orders, 1 action required' })).toBeTruthy();
  expect(
    screen.getByRole('tab', { name: 'Product requests from Retailers, 1 action required' }),
  ).toBeTruthy();
  act(() =>
    observeNavigationData(
      '?scope=order-list&direction=received',
      undefined,
      authRequestScope(),
      true,
    ),
  );
  expect(
    screen.getByRole('button', { name: 'Collapse Orders, action count unavailable' }),
  ).toBeTruthy();
  act(() =>
    observeNavigationData(
      '?scope=order-list&direction=received',
      { actor: wallet, orders: [{ ...pending, decision: { status: 1 } }] },
      authRequestScope(),
    ),
  );
  expect(screen.getByRole('button', { name: /^Collapse Orders/ })).toBeTruthy();
  expect(document.querySelector('.workspace-action-count')).toBeNull();
});

it.each(['orders', 'product-orders'])(
  'keeps loading and known counts consistent on a direct %s load',
  (page) => {
    const view = show(page, 'manufacturer');
    const tabs = screen.getByRole('tablist', { name: 'Orders' });
    expect(tabs.classList.contains('workspace-status-tabs--tabs')).toBe(true);
    const selected = within(tabs)
      .getAllByRole('tab')
      .find((tab) => tab.getAttribute('aria-selected') === 'true');
    expect(selected?.tabIndex).toBe(0);
    expect(tabs.querySelectorAll('.workspace-action-slot')).toHaveLength(2);
    act(() => beginNavigationData('?scope=order-list&direction=received'));
    expect(
      screen.getByRole('button', { name: 'Collapse Orders, loading action count' }),
    ).toBeTruthy();
    expect(
      screen.getByRole('tab', { name: 'Product requests from Retailers, loading action count' }),
    ).toBeTruthy();
    act(() =>
      observeNavigationData(
        '?scope=order-list&direction=received',
        { actor: wallet, orders: [], pagination: { counts: { attention: 2 } } },
        authRequestScope(),
      ),
    );
    expect(
      screen.getByRole('button', { name: 'Collapse Orders, 2 actions required' }),
    ).toBeTruthy();
    view.unmount();
    show(page === 'orders' ? 'product-orders' : 'orders', 'manufacturer');
    expect(
      screen.getByRole('tab', { name: 'Product requests from Retailers, 2 actions required' }),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Collapse Orders, 2 actions required' }),
    ).toBeTruthy();
    expect(screen.queryByText('?')).toBeNull();
  },
);
