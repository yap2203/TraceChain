import { expect, it } from 'vitest';
import {
  workspaceNavigationGroups,
  workspaceSection,
  workspaceNavigationPage,
} from './workspace-navigation';

it('defines Evidence Exchange directions once for all stakeholder sidebar and page switches', () => {
  for (const role of ['supplier', 'manufacturer', 'distributor', 'retailer'] as const) {
    expect(workspaceSection(role, 'requests')?.pages).toEqual([
      ['requests', 'Received requests'],
      ['sent-requests', 'Sent requests'],
    ]);
    expect(workspaceSection(role, 'sent-requests')).toBe(workspaceSection(role, 'requests'));
    expect(
      workspaceNavigationGroups(role).flatMap((group) => group.items.map(([id]) => id)),
    ).not.toContain('sent-requests');
  }
  expect(workspaceNavigationPage('requests', '?direction=sent&referenceId=existing')).toBe(
    'sent-requests',
  );
  expect(workspaceNavigationPage('requests', '?direction=received')).toBe('requests');
});

it('shows Distributor warehouse arrivals as the first tab of Deliveries', () => {
  const deliveries = workspaceSection('distributor', 'arrivals');
  expect(deliveries?.label).toBe('Deliveries');
  expect(deliveries?.pages.map(([id]) => id)).toEqual([
    'arrivals',
    'shipments',
    'product-shipments',
  ]);
  // One sidebar entry for all three pages, linking to the first.
  const logistics = workspaceNavigationGroups('distributor').find(
    (group) => group.label === 'Logistics',
  );
  const ids = logistics!.items.map(([id]) => id);
  expect(ids).toContain('arrivals');
  expect(ids).not.toContain('shipments');
  expect(ids).not.toContain('product-shipments');
});

// Old standalone transfer URLs use the retained order-based Product deliveries screen.
it('routes legacy Distributor transfer links to Product deliveries', async () => {
  const { workspacePage } = await import('./workspace-paths');
  expect(workspacePage('distributor', 'transfers')).toBe('product-shipments');
});

it('names the actual counterparties while preserving existing destination IDs', () => {
  expect(workspaceSection('manufacturer', 'orders')?.pages).toEqual([
    ['orders', 'Ingredient requests to Suppliers'],
    ['product-orders', 'Product requests from Retailers'],
  ]);
  expect(workspaceSection('manufacturer', 'product-shipments')?.pages).toEqual([
    ['shipments', 'Ingredients arriving'],
    ['product-shipments', 'Products leaving'],
  ]);
  expect(workspaceSection('distributor', 'arrivals')?.pages).toEqual([
    ['arrivals', 'Arriving at warehouses'],
    ['shipments', 'Ingredients to Manufacturers'],
    ['product-shipments', 'Products to Retailers'],
  ]);
  expect(workspaceSection('retailer', 'shipments')?.pages).toEqual([
    ['shipments', 'Products arriving'],
    ['history', 'Products received'],
  ]);
});

it('replaces Manufacturer Browse navigation and keeps old evidence links usable', async () => {
  const { workspacePage, workspacePath } = await import('./workspace-paths');
  const labels = workspaceNavigationGroups('manufacturer').flatMap((group) =>
    group.items.map(([, label]) => label),
  );
  expect(labels).toEqual(expect.arrayContaining(['My products', 'Orders', 'Evidence Exchange']));
  for (const retired of ['Incoming product orders', 'Sent requests', 'Browse & requests'])
    expect(labels).not.toContain(retired);
  expect(workspacePage('manufacturer', 'ingredient-evidence')).toBe('sent-requests');
  expect(workspacePath('manufacturer', 'evidence')).toBe('/manufacturer/information-requests');
});
