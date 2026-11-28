// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { ClipboardList } from 'lucide-react';
import { WorkspaceLayout } from '../../WorkspaceLayout';
import { workspacePath } from '../../workspace-paths';
import { Input, SelectField } from './FormFields';
import { StatusTabs } from './InventoryControls';
import { ListPageHeader, ListToolbar, ListResultCount, ListToolbarLoading } from './ListPage';

afterEach(cleanup);

it.each([
  ['supplier', 'transfers'],
  ['manufacturer', 'orders'],
  ['distributor', 'inventory'],
  ['retailer', 'shipments'],
  ['admin', 'applications'],
] as const)('places the %s list heading before existing tabs and controls', (role, page) => {
  const refresh = vi.fn();
  render(
    <MemoryRouter>
      <WorkspaceLayout
        role={role}
        page={page}
        pathForPage={(id) => workspacePath(role, id)}
        status="Wallet authorized"
      >
        <ListPageHeader
          title="Records"
          icon={<ClipboardList />}
          subtitle="Review your records."
          status={<span>Updated just now</span>}
          onRefresh={refresh}
        />
        <ListToolbar
          label="Record filters"
          search={<Input label="Search records" value="" onChange={vi.fn()} />}
        />
        <ListResultCount count={1} />
      </WorkspaceLayout>
    </MemoryRouter>,
  );
  const heading = screen.getByRole('heading', { name: 'Records', level: 2 });
  const toolbar = screen.getByRole('group', { name: 'Record filters' });
  expect(heading.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const tabs = document.querySelector('.workspace-section-tabs');
  if (tabs) {
    expect(heading.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(tabs.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(tabs as HTMLElement).getByRole('tab', { selected: true })).toBeTruthy();
  }
  expect(screen.getAllByText('1 result')).toHaveLength(1);
  expect(within(heading.closest('header')!).getByText('Updated just now')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(refresh).toHaveBeenCalledOnce();
});

it('orders search/sort before status pills and only exposes Clear filters when active', () => {
  const clear = vi.fn(),
    change = vi.fn();
  const toolbar = (active: boolean) => (
    <ListToolbar
      label="Order filters"
      search={
        <Input label="Search orders" placeholder="Search orders…" value="" onChange={change} />
      }
      sort={
        <SelectField
          label="Sort"
          value="newest"
          onChange={change}
          options={[
            { value: 'newest', label: 'Newest' },
            { value: 'oldest', label: 'Oldest' },
          ]}
        />
      }
      filters={
        <StatusTabs
          label="Status"
          value="all"
          onChange={change}
          tabs={[
            { value: 'all', label: 'All', count: 2 },
            { value: 'pending', label: 'Pending', count: 1 },
          ]}
        />
      }
      clear={active}
      onClear={clear}
    />
  );
  const view = render(toolbar(false));
  expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
  const search = screen.getByLabelText('Search orders'),
    filters = screen.getByRole('group', { name: 'Status' });
  expect(search.compareDocumentPosition(filters) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Sort'), { target: { value: 'oldest' } });
  expect(change).toHaveBeenCalledWith('oldest');
  view.rerender(toolbar(true));
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  expect(clear).toHaveBeenCalledOnce();
});

it('omits unavailable controls and keeps refresh feedback beside a stable heading', () => {
  const view = render(
    <ListPageHeader
      title="Records"
      icon={<ClipboardList />}
      status={<span>Updated just now</span>}
      onRefresh={vi.fn()}
    />,
  );
  const heading = screen.getByRole('heading');
  view.rerender(
    <ListPageHeader
      title="Records"
      icon={<ClipboardList />}
      status={<span>Refreshing…</span>}
      onRefresh={vi.fn()}
      refreshDisabled
    />,
  );
  expect(screen.getByRole('heading')).toBe(heading);
  expect(screen.getByRole('button', { name: 'Refresh' }).hasAttribute('disabled')).toBe(true);
  view.rerender(
    <ListToolbar
      label="Evidence filters"
      search={<Input label="Search evidence" value="" onChange={vi.fn()} />}
    />,
  );
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.getByRole('group').querySelector('.is-search-only')).toBeTruthy();
});

it('reserves toolbar space without false counts or duplicate loading announcements', () => {
  render(<ListToolbarLoading />);
  expect(screen.queryByText(/0 results/)).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
  expect(document.querySelector('.shipment-filters--loading')?.getAttribute('aria-hidden')).toBe(
    'true',
  );
});
