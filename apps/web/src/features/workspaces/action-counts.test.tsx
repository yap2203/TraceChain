// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { authRequestScope, resetAuthRequestScope } from '../auth/auth-request-scope';
import {
  invalidateNavigationActions,
  beginNavigationData,
  navigationActionCount,
  observeNavigationData,
  registerActionCountScope,
} from './action-counts';
import { ActionCountBadge } from './shared/ui/ActionCountBadge';
import { shipmentNeedsAction } from '../orders/delivery-state';

afterEach(() => {
  cleanup();
  resetAuthRequestScope();
  vi.unstubAllGlobals();
});
const actor = '0x1000000000000000000000000000000000000001';
const other = '0x2000000000000000000000000000000000000002';
const future = () => Date.now() / 1000 + 3600;

it('deduplicates aggregate section badges while preserving honest child loading and unavailable states', () => {
  const pages = {
    arrivals: ['shipment:shared'],
    shipments: ['shipment:shared', 'shipment:two'],
    'product-shipments': [],
  };
  const destinations = Object.keys(pages);
  expect(navigationActionCount(pages, destinations)).toBe(2);
  expect(navigationActionCount(pages, ['arrivals'])).toBe(1);
  expect(navigationActionCount(pages, ['product-shipments'])).toBe(0);
  expect(navigationActionCount({ ...pages, arrivals: 'loading' }, destinations)).toBe('loading');
  expect(navigationActionCount({ ...pages, arrivals: null }, destinations)).toBeNull();
});

it('isolates roles/wallets, deduplicates actions, and performs no extra requests', () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const scope = authRequestScope();
  const entry = registerActionCountScope(actor, 'manufacturer');
  const order = {
    orderId: 'one',
    seller: actor,
    buyer: other,
    status: 1,
    decision: { status: 0 },
    expiresAt: future(),
  };
  observeNavigationData(
    '?scope=order-list&direction=received',
    { actor, orders: [order, order, { ...order, orderId: 'not-yours', seller: other }] },
    scope,
  );
  expect(navigationActionCount(entry.snapshot, ['product-orders'])).toBe(1);
  observeNavigationData('?scope=order-list&direction=sent', { actor, orders: [] }, scope);
  expect(navigationActionCount(entry.snapshot, ['product-orders'])).toBe(1);
  observeNavigationData(
    '?scope=order-list&direction=received',
    { actor: other, orders: [] },
    scope,
  );
  expect(navigationActionCount(entry.snapshot, ['product-orders'])).toBeNull();
  resetAuthRequestScope();
  const next = registerActionCountScope(other, 'supplier');
  observeNavigationData('?scope=order-list&direction=received', { actor, orders: [order] }, scope);
  expect(navigationActionCount(next.snapshot, ['orders'])).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it('updates after completion and a normal cross-device refresh; failures hide old counts', () => {
  const entry = registerActionCountScope(actor, 'distributor'),
    scope = authRequestScope();
  const offer = {
    offerId: 'OFFER',
    distributor: actor,
    sender: other,
    status: 'REQUESTED',
    expiresAt: future(),
  };
  observeNavigationData('/custody-offers', { offers: [offer, offer] }, scope);
  expect(navigationActionCount(entry.snapshot, ['intake'])).toBe(1);
  invalidateNavigationActions();
  expect(navigationActionCount(entry.snapshot, ['intake'])).toBeNull();
  observeNavigationData('/custody-offers', { offers: [{ ...offer, status: 'RECEIVED' }] }, scope);
  expect(navigationActionCount(entry.snapshot, ['intake'])).toBe(0);
  observeNavigationData('/custody-offers', { offers: [offer] }, scope);
  expect(navigationActionCount(entry.snapshot, ['intake'])).toBe(1);
  observeNavigationData('/custody-offers', undefined, scope, true);
  expect(navigationActionCount(entry.snapshot, ['intake'])).toBeNull();
});

it('counts shared/company and ingredient work without double counting or unread semantics', () => {
  const entry = registerActionCountScope(actor, 'supplier'),
    scope = authRequestScope();
  const row = { requestId: 'req', direction: 'received', status: 'REQUESTED', expiresAt: future() };
  observeNavigationData(
    '/information-requests',
    { actor, requests: [row, row, { ...row, requestId: 'done', status: 'VERIFIED' }] },
    scope,
  );
  expect(navigationActionCount(entry.snapshot, ['requests'])).toBeNull();
  observeNavigationData(
    '/operations',
    {
      actorWallet: actor,
      evidenceRequests: [
        { requestId: 'ingredient', supplier: actor, requester: other, status: 1, dueAt: future() },
      ],
    },
    scope,
  );
  expect(navigationActionCount(entry.snapshot, ['requests', 'sent-requests'])).toBe(2);
  observeNavigationData(
    '/information-requests',
    { actor, requests: [{ ...row, status: 'VERIFIED' }] },
    scope,
  );
  expect(navigationActionCount(entry.snapshot, ['requests', 'sent-requests'])).toBe(1);
});

it('uses the same recipient/action rule as shipment Needs action and removes completed receipts', () => {
  const entry = registerActionCountScope(actor, 'retailer'),
    scope = authRequestScope();
  const shipment = {
    shipmentId: 'SHIP',
    kind: 'product',
    status: 1,
    recipient: actor,
    sender: other,
  };
  expect(shipmentNeedsAction(shipment, actor)).toBe(true);
  expect(shipmentNeedsAction(shipment, other)).toBe(false);
  observeNavigationData(
    '?scope=shipment-workspace',
    { actor, orders: [], logistics: { shipments: [shipment, shipment] } },
    scope,
  );
  expect(navigationActionCount(entry.snapshot, ['shipments'])).toBe(1);
  observeNavigationData(
    '?scope=shipment-workspace',
    { actor, orders: [], logistics: { shipments: [{ ...shipment, status: 2 }] } },
    scope,
  );
  expect(navigationActionCount(entry.snapshot, ['shipments'])).toBe(0);
});

it('uses server aggregate order counts and a consistent accessible 99+ badge', () => {
  const entry = registerActionCountScope(actor, 'supplier'),
    scope = authRequestScope();
  observeNavigationData(
    '?scope=order-list&direction=received',
    { actor, orders: [], pagination: { counts: { attention: 150 } } },
    scope,
  );
  render(
    <ActionCountBadge count={navigationActionCount(entry.snapshot, ['orders'])} label="Orders" />,
  );
  expect(screen.getByText('99+')).toBeTruthy();
  expect(screen.getByLabelText('More than 99 actions required for Orders')).toBeTruthy();
  cleanup();
  render(<ActionCountBadge count={0} label="Orders" />);
  expect(screen.queryByText('0')).toBeNull();
});

it('distinguishes a failed count from confirmed zero without showing a red number', () => {
  const { container, rerender } = render(<ActionCountBadge count={null} label="Orders" />);
  expect(screen.getByRole('img', { name: 'Orders action count unavailable' })).toBeTruthy();
  expect(
    screen
      .getByRole('img', { name: 'Orders action count unavailable' })
      .classList.contains('sr-only'),
  ).toBe(true);
  expect(container.querySelector('.workspace-action-indicator')).toBeNull();
  expect(container.querySelector('.workspace-action-count')).toBeNull();
  expect(container.querySelector('svg')).toBeNull();
  expect(container.textContent).not.toContain('?');
  rerender(<ActionCountBadge count={0} label="Orders" />);
  expect(screen.queryByRole('img')).toBeNull();
  expect(screen.queryByText('0')).toBeNull();
});

it('shows loading only for an existing request and keeps a stable badge slot through all states', () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const entry = registerActionCountScope(actor, 'manufacturer');
  const path = '?scope=order-list&direction=received';
  expect(navigationActionCount(entry.snapshot, ['product-orders'])).toBeNull();
  expect(navigationActionCount(entry.snapshot, ['orders'])).toBe(0);
  beginNavigationData(path);
  expect(navigationActionCount(entry.snapshot, ['orders', 'product-orders'])).toBe('loading');
  const { container, rerender } = render(
    <ActionCountBadge count="loading" label="Orders" reserveSpace />,
  );
  const slot = container.querySelector('.workspace-action-slot');
  expect(screen.getByRole('status', { name: 'Loading action count for Orders' })).toBeTruthy();
  observeNavigationData(
    path,
    { actor, orders: [], pagination: { counts: { attention: 0 } } },
    authRequestScope(),
  );
  expect(navigationActionCount(entry.snapshot, ['orders', 'product-orders'])).toBe(0);
  rerender(<ActionCountBadge count={0} label="Orders" reserveSpace />);
  expect(container.querySelector('.workspace-action-slot')).toBe(slot);
  expect(slot?.textContent).toBe('');
  rerender(<ActionCountBadge count={null} label="Orders" reserveSpace />);
  expect(screen.getByRole('img', { name: 'Orders action count unavailable' })).toBeTruthy();
  expect(container.querySelector('.workspace-action-slot')).toBe(slot);
  expect(fetch).not.toHaveBeenCalled();
});

it('preserves complete other-tab counts across detail, sent, filtered and partial page responses', () => {
  const scope = authRequestScope();
  const entry = registerActionCountScope(actor, 'manufacturer');
  observeNavigationData(
    '?scope=order-list&direction=received',
    { actor, orders: [], pagination: { counts: { attention: 7 } } },
    scope,
  );
  for (const path of [
    '?scope=order-list&direction=sent',
    '?scope=order-detail&orderId=one',
    '?scope=order-list&direction=received&search=unmatched',
  ]) {
    observeNavigationData(path, { actor, orders: [], pagination: { page: 2, total: 20 } }, scope);
    expect(navigationActionCount(entry.snapshot, ['product-orders'])).toBe(7);
    expect(navigationActionCount(entry.snapshot, ['inventory', 'product-orders'])).toBe(7);
  }
  observeNavigationData(
    '?scope=shipment-workspace',
    { actor, orders: [], logistics: { shipments: [] } },
    scope,
  );
  expect(navigationActionCount(entry.snapshot, ['orders', 'product-orders'])).toBe(7);
  // This aggregate is computed over all received requests, before search/status filtering.
  observeNavigationData(
    '?scope=order-list&direction=received&search=unmatched',
    { actor, orders: [], pagination: { counts: { attention: 4 } } },
    scope,
  );
  expect(navigationActionCount(entry.snapshot, ['product-orders'])).toBe(4);
});

it('does not infer complete zero from a partial page, stale data or a different deployment', () => {
  const scope = authRequestScope();
  const entry = registerActionCountScope(actor, 'supplier');
  observeNavigationData(
    '?scope=order-list&direction=received',
    { actor, orders: [], pagination: { page: 1, total: 20 } },
    scope,
  );
  expect(navigationActionCount(entry.snapshot, ['orders'])).toBeNull();
  const complete = {
    actor,
    orders: [],
    chainId: 31337,
    ordersAddress: actor,
    pagination: { counts: { attention: 2 } },
  };
  observeNavigationData('?scope=order-list&direction=received', complete, scope);
  expect(navigationActionCount(entry.snapshot, ['orders'])).toBe(2);
  observeNavigationData(
    '?scope=order-list&direction=received',
    { ...complete, readModel: { stale: true } },
    scope,
  );
  expect(navigationActionCount(entry.snapshot, ['orders'])).toBeNull();
  observeNavigationData('?scope=order-list&direction=received', complete, scope);
  observeNavigationData(
    '?scope=order-list&direction=received',
    { ...complete, ordersAddress: other },
    scope,
  );
  expect(navigationActionCount(entry.snapshot, ['orders'])).toBeNull();
  observeNavigationData(
    '?scope=order-list&direction=received',
    { ...complete, chainId: 11155111 },
    scope,
  );
  expect(navigationActionCount(entry.snapshot, ['orders'])).toBeNull();
});

it('counts a custody delivery only after the Supplier releases it', () => {
  const entry = registerActionCountScope(actor, 'distributor'),
    scope = authRequestScope();
  const order = (arranged: boolean) => ({
    orderId: 'custody',
    status: 1,
    requested: '12',
    expiresAt: future(),
    decision: { status: 1 },
    delivery: { stage: 3, distributor: actor },
    custodyOrder: { arranged, distributor: actor, dispatched: '0' },
  });
  const observe = (arranged: boolean) =>
    observeNavigationData(
      '?scope=shipment-workspace',
      { actor, orders: [order(arranged)], logistics: { shipments: [] } },
      scope,
    );
  observe(false);
  expect(navigationActionCount(entry.snapshot, ['shipments'])).toBe(0);
  observe(true);
  expect(navigationActionCount(entry.snapshot, ['shipments'])).toBe(1);
});
