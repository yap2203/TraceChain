// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ShipmentList, ShipmentListLoading } from './ShipmentList';
import { shipmentStatusVariant } from '../workspaces/shared/shipment-status';

afterEach(cleanup);

const shipment = (index: number) => ({
  shipmentId: `0x${String(index).padStart(64, '0')}`,
  kind: 'ingredient',
  batchId: 'batch',
  itemName: `Item ${index}`,
  senderName: 'Supplier Co',
  recipientName: 'Distributor Co',
  quantity: '12',
  unit: 'g',
  fromLocation: 'from',
  toLocation: 'to',
  vehicle: 'VAB123',
  dispatchedAt: 1_800_000_000 + index,
  expectedAt: 1_800_100_000,
  status: 1,
});

it('keeps one result count below the toolbar and preserves sorting and status filters', () => {
  render(
    <ShipmentList
      shipments={[shipment(1), { ...shipment(2), status: 3 }]}
      catalogue={[]}
      locationName={() => 'Warehouse'}
      statusLabel={(entry) => (entry.status === 3 ? 'Received' : 'In transit')}
      onOpen={vi.fn()}
    />,
  );
  const filters = screen.getByRole('group', { name: 'Shipment filters' });
  const count = screen.getByText('2 shipments');
  expect(filters.compareDocumentPosition(count) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Sort'), { target: { value: 'item' } });
  expect(
    within(document.querySelector('.shipment-card') as HTMLElement).getByText('Item 1'),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Completed/ }));
  expect(screen.getByText('1 shipment')).toBeTruthy();
  expect(document.querySelectorAll('.shipment-card')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  expect((screen.getByLabelText('Sort') as HTMLSelectElement).value).toBe('newest');
  expect(screen.getByText('2 shipments')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
});

it('retains the toolbar for an empty list without inventing shipment records', () => {
  render(
    <ShipmentList
      shipments={[]}
      catalogue={[]}
      locationName={() => ''}
      statusLabel={() => ''}
      onOpen={vi.fn()}
    />,
  );
  expect(screen.getByRole('searchbox', { name: 'Search shipments' })).toBeTruthy();
  expect(screen.getByText('0 shipments')).toBeTruthy();
  expect(screen.getByText('No shipments yet')).toBeTruthy();
  expect(document.querySelector('.shipment-card')).toBeNull();
  expect(screen.getByText('0–0 of 0')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Next page' })).toHaveProperty('disabled', true);
});

it('pages long shipment lists and opens a shipment by clicking its card', () => {
  const onOpen = vi.fn();
  render(
    <ShipmentList
      shipments={Array.from({ length: 12 }, (_, index) => shipment(index + 1)) as never}
      catalogue={[]}
      locationName={(id) => (id === 'from' ? 'Supplier site' : 'Warehouse A')}
      statusLabel={() => 'In transit'}
      onOpen={onOpen}
    />,
  );
  expect(screen.getByText('12 shipments')).toBeTruthy();
  // Newest first, ten per page.
  const cards = document.querySelectorAll('.shipment-card');
  expect(cards).toHaveLength(10);
  expect(within(cards[0] as HTMLElement).getByText('Item 12')).toBeTruthy();
  expect(screen.getByLabelText('Table pagination')).toBeTruthy();
  // Journey reads origin → destination with names, not raw location IDs.
  const journey = within(cards[0] as HTMLElement).getByLabelText('Shipment journey');
  expect(journey.textContent).toContain('Supplier site');
  expect(journey.textContent).toContain('Warehouse A');
  fireEvent.click(within(cards[0] as HTMLElement).getByText('Supplier site'));
  expect(onOpen).toHaveBeenCalledWith(shipment(12).shipmentId);
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  expect(document.querySelectorAll('.shipment-card')).toHaveLength(2);
  expect(screen.getByText('11–12 of 12')).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search shipments' }), {
    target: { value: 'Item 12' },
  });
  expect(screen.getByText('1–1 of 1')).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search shipments' }), {
    target: { value: '' },
  });
  fireEvent.change(screen.getByRole('combobox', { name: 'Records per page' }), {
    target: { value: '25' },
  });
  expect(document.querySelectorAll('.shipment-card')).toHaveLength(12);
  expect(screen.getByText('1–12 of 12')).toBeTruthy();
});

it('counts a received custody shipment as completed', () => {
  render(
    <ShipmentList
      shipments={[{ ...shipment(1), status: 3 }] as never}
      catalogue={[]}
      locationName={() => 'Warehouse A'}
      statusLabel={() => 'Received'}
      onOpen={vi.fn()}
    />,
  );
  expect(document.querySelector('.shipment-card.is-completed')).toBeTruthy();
  expect(screen.queryByText('No action required')).toBeNull();
});

it.each([
  ['product', 1, 'Dispatched', 'Pending'],
  ['product', 2, 'Received', 'Complete'],
  ['product', 3, 'Rejected', 'Pending'],
  ['product', 4, 'Cancelled', 'Pending'],
  ['product', 5, 'Discrepancy', 'Pending'],
  ['ingredient', 1, 'Awaiting Distributor review', 'Pending'],
  ['ingredient', 2, 'Partially received', 'Current'],
  ['ingredient', 3, 'Received', 'Complete'],
  ['ingredient', 4, 'Rejected — return pending', 'Pending'],
  ['ingredient', 5, 'Returned to Supplier', 'Pending'],
] as const)('shows truthful %s progress for %s (%s)', (kind, status, label, receiptState) => {
  const row = {
    ...shipment(1),
    kind,
    status,
    leg: 1,
    sender: 'sender',
    recipient: 'recipient',
    expectedAt: 1,
  };
  render(
    <ShipmentList
      shipments={[row]}
      actor="recipient"
      catalogue={[]}
      locationName={(id) => (id === 'from' ? 'Origin site' : 'Destination site')}
      statusLabel={() => label}
      onOpen={vi.fn()}
    />,
  );
  const progress = screen.getByRole('list', { name: 'Delivery progress' });
  expect(
    within(progress).getByRole('listitem', { name: `Received: ${receiptState}` }),
  ).toBeTruthy();
  expect(within(progress).getAllByRole('listitem')).toHaveLength(3);
  expect(screen.getAllByText(label).length).toBeGreaterThan(0);
  expect(screen.getByText('Origin site')).toBeTruthy();
  expect(screen.getByText('Destination site')).toBeTruthy();
  expect(
    within(document.querySelector('.compact-shipment-card__actions') as HTMLElement).getAllByText(
      label,
    ),
  ).toHaveLength(1);
  if (receiptState === 'Complete') {
    expect(screen.queryByText('Not recorded')).toBeNull();
    expect(
      within(screen.getByLabelText('Shipment journey')).queryByText(/^Expected arrival/),
    ).toBeNull();
    expect(screen.queryByText('No action required')).toBeNull();
  }
  if (kind === 'ingredient' && status === 2) {
    expect(document.querySelector('.shipment-card.is-completed')).toBeNull();
    expect(screen.getByText('Confirm receipt')).toBeTruthy();
  }
  if (/Rejected|Cancelled|Discrepancy|Returned/.test(label)) {
    expect(
      within(progress).getByRole('listitem', { name: 'In transit: Needs attention' }),
    ).toBeTruthy();
  }
});

it('keeps planned pickup separate from dispatch and groups Clear filters with search and sorting', () => {
  const row = {
    ...shipment(1),
    pickupOfferId: 'offer',
    status: undefined,
    dispatchedAt: undefined,
    pickupAt: 1800000100,
    expectedAt: 1800001000,
  };
  const onOpen = vi.fn();
  render(
    <ShipmentList
      shipments={[row]}
      catalogue={[]}
      locationName={() => 'Site'}
      statusLabel={() => 'Waiting for pickup'}
      onOpen={onOpen}
    />,
  );
  const toolbar = screen.getByRole('group', { name: 'Shipment filters' });
  expect(within(toolbar).queryByRole('button', { name: 'Clear filters' })).toBeNull();
  expect(within(toolbar).getByLabelText('Search shipments')).toBeTruthy();
  const search = within(toolbar).getByRole('searchbox', { name: 'Search shipments' });
  expect(search.getAttribute('placeholder')).toBe('Search shipments…');
  expect(
    search.compareDocumentPosition(
      within(toolbar).getByRole('group', { name: 'Filter shipments by status' }),
    ) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  fireEvent.change(within(toolbar).getByLabelText('Search shipments'), {
    target: { value: 'missing' },
  });
  const clear = within(toolbar).getByRole('button', { name: 'Clear filters' }) as HTMLButtonElement;
  expect(clear.disabled).toBe(false);
  expect(screen.getAllByRole('button', { name: 'Clear filters' })).toHaveLength(1);
  fireEvent.click(clear);
  expect(within(toolbar).queryByRole('button', { name: 'Clear filters' })).toBeNull();
  expect(screen.getByLabelText('Planned pickup')).toBeTruthy();
  expect(screen.queryByText(/^Dispatched /)).toBeNull();
  const progress = screen.getByRole('list', { name: 'Delivery progress' });
  expect(within(progress).getByRole('listitem', { name: 'Pickup: Current' })).toBeTruthy();
  expect(within(progress).getByRole('listitem', { name: 'Received: Pending' })).toBeTruthy();
  expect(screen.getByText('No image provided').classList.contains('sr-only')).toBe(true);
  expect(screen.getByRole('img', { name: 'ingredient image placeholder' })).toBeTruthy();
  expect(onOpen).not.toHaveBeenCalled();
});

it('uses shipment-shaped loading cards with one accessible announcement and no duplicate headings', () => {
  const { container } = render(<ShipmentListLoading />);
  expect(screen.getByRole('status', { name: 'Loading shipments' }).getAttribute('aria-busy')).toBe(
    'true',
  );
  expect(container.querySelectorAll('.shipment-card--skeleton')).toHaveLength(3);
  expect(container.querySelector('.page-skeleton__heading')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});

it.each([
  ['product', 4, 'Cancelled'],
  ['ingredient', 5, 'Returned to Supplier'],
] as const)(
  'keeps closed %s records separate from successfully completed receipts',
  (kind, status, label) => {
    render(
      <ShipmentList
        shipments={[{ ...shipment(1), kind, status }]}
        catalogue={[]}
        locationName={() => 'Site'}
        statusLabel={() => label}
        onOpen={vi.fn()}
      />,
    );
    expect(document.querySelector('.shipment-card.is-completed')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Completed/ }));
    expect(screen.getByText('No shipments match these filters')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Closed/ }));
    expect(screen.getByText('Item 1')).toBeTruthy();
  },
);

it('lists arranged pickups as "Waiting for pickup" and filters them', () => {
  const pickup = { ...shipment(2), status: undefined, vehicle: '', pickupOfferId: 'offer' };
  render(
    <ShipmentList
      shipments={[pickup, shipment(1)] as never}
      catalogue={[]}
      locationName={() => 'Warehouse A'}
      statusLabel={(entry) => (entry.pickupOfferId ? 'Waiting for pickup' : 'In transit')}
      onOpen={vi.fn()}
    />,
  );
  expect(screen.getByText('2 shipments')).toBeTruthy();
  fireEvent.click(screen.getAllByRole('button', { name: /Waiting for pickup/ })[0]!);
  expect(screen.getByText('1 shipment')).toBeTruthy();
  expect(screen.getByText('Item 2')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'View details' })).toBeTruthy();
  expect(screen.queryByText(/prints the label and confirms the handoff/)).toBeNull();
});

it('colours shipment statuses by the shared meaning of each colour', () => {
  const colour = (label: string) => shipmentStatusVariant(label);
  // amber waiting / needs action
  expect(colour('Awaiting Distributor review')).toBe('pending');
  expect(colour('Waiting for pickup')).toBe('pending');
  // purple moving
  expect(colour('In transit')).toBe('moving');
  expect(colour('Dispatched')).toBe('moving');
  expect(colour('Sent to manufacturer')).toBe('moving');
  // teal ready to check
  expect(colour('Awaiting receipt')).toBe('shared');
  expect(colour('Awaiting Receipt')).toBe('shared');
  // green done, red failed, grey void
  expect(colour('Received')).toBe('verified');
  expect(colour('Received by manufacturer')).toBe('verified');
  expect(colour('Rejected — return pending')).toBe('rejected');
  expect(colour('Discrepancy')).toBe('rejected');
  expect(colour('Cancelled')).toBe('expired');
});

it('has one status control, keeps search/sort/clear and uses recipient-aware action text', () => {
  const row = {
    ...shipment(1),
    kind: 'product',
    sender: 'sender',
    recipient: 'recipient',
    recipientName: 'Retailer One',
  };
  const props = {
    shipments: [row],
    catalogue: [],
    locationName: () => 'Site',
    statusLabel: () => 'Dispatched',
    onOpen: vi.fn(),
  };
  const { rerender } = render(<ShipmentList {...props} actor="sender" />);
  expect(screen.queryByRole('button', { name: 'Filters' })).toBeNull();
  expect(screen.queryByRole('combobox', { name: 'Shipment status' })).toBeNull();
  expect(screen.queryByText('Waiting for Retailer One to confirm receipt')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Needs action/ }));
  expect(screen.getByText('No shipments match these filters')).toBeTruthy();
  fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0]);
  expect(screen.getByText('Item 1')).toBeTruthy();
  rerender(<ShipmentList {...props} actor="recipient" />);
  expect(screen.getByText('Confirm receipt')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Needs action/ }));
  expect(screen.getByText('1 shipment')).toBeTruthy();
  expect(screen.getByRole('combobox', { name: 'Sort' })).toBeTruthy();
  expect(props.onOpen).not.toHaveBeenCalled();
});
