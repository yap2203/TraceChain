// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ShipmentCard, type ShipmentCardProps } from './ShipmentCard';

const media = vi.hoisted(() => vi.fn());
vi.mock('./orders.api', () => ({
  fetchCatalogueMedia: media,
  CatalogueMediaError: class extends Error {},
}));

beforeEach(() => {
  media.mockResolvedValue(new Blob(['photo'], { type: 'image/png' }));
  const BaseURL = URL;
  vi.stubGlobal(
    'URL',
    class extends BaseURL {
      static createObjectURL = vi.fn(() => 'blob:shipment-photo');
      static revokeObjectURL = vi.fn();
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const props = (overrides: Partial<ShipmentCardProps> = {}): ShipmentCardProps => ({
  shipment: { kind: 'product', status: 1, dispatchedAt: 1_800_000_000, expectedAt: 1_900_000_000 },
  name: 'Cocoa powder',
  reference: 'SHP-12345678',
  status: 'Dispatched',
  group: 'transit',
  quantity: '12',
  unit: 'kg',
  vehicle: 'VAB123',
  origin: 'Factory A',
  destination: 'Warehouse B',
  onView: vi.fn(),
  ...overrides,
});

it('uses one compact product/timeline/actions row without company blocks or duplicate batch references', () => {
  const data = props({
    shipment: {
      kind: 'product',
      status: 1,
      senderName: 'Private sender',
      recipientName: 'Private recipient',
      batchReference: 'BATCH-OTHER',
    },
  });
  render(<ShipmentCard {...data} />);
  const card = screen.getByRole('article');
  expect(card.querySelector('.compact-shipment-card__product')).toBeTruthy();
  expect(card.querySelector('.compact-shipment-card__journey')).toBeTruthy();
  expect(card.querySelector('.compact-shipment-card__actions')).toBeTruthy();
  expect(screen.getAllByText('SHP-12345678')).toHaveLength(1);
  expect(screen.getByText('12 kg')).toBeTruthy();
  expect(screen.getByText('VAB123')).toBeTruthy();
  expect(
    screen.queryByText(/Private sender|Private recipient|BATCH-OTHER|No action required/),
  ).toBeNull();
  expect(screen.getAllByRole('button', { name: 'View details' })).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'View details' }));
  expect(data.onView).toHaveBeenCalledOnce();
});

it('renders the authorized image and keeps its media cleanup', async () => {
  const view = render(
    <ShipmentCard {...props({ imagePath: '/catalogue/products/batch/image' })} />,
  );
  expect((await screen.findByAltText('Cocoa powder presentation image')).getAttribute('src')).toBe(
    'blob:shipment-photo',
  );
  expect(media).toHaveBeenCalledWith('/catalogue/products/batch/image');
  view.unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:shipment-photo');
});

it('shows a plain package for a missing image and a distinct failure for an existing image', async () => {
  const view = render(<ShipmentCard {...props({ category: 'Produce' })} />);
  const fallback = screen.getByRole('img', { name: 'Produce image placeholder' });
  expect(fallback.querySelector('.lucide-package')).toBeTruthy();
  expect(fallback.querySelector('.lucide-leaf')).toBeNull();
  expect(media).not.toHaveBeenCalled();
  media.mockRejectedValueOnce(new Error('Media unavailable'));
  view.rerender(
    <ShipmentCard
      {...props({ category: 'Produce', imagePath: '/catalogue/products/batch/image' })}
    />,
  );
  expect(
    await screen.findByRole('img', { name: 'Produce image could not be loaded' }),
  ).toBeTruthy();
});

it('uses actual dispatch and receipt times without inventing an intermediate stop', () => {
  render(
    <ShipmentCard
      {...props({
        shipment: {
          kind: 'product',
          status: 2,
          dispatchedAt: 1_800_000_000,
          receivedAt: 1_800_000_600,
          expectedAt: 1_900_000_000,
        },
        status: 'Received',
        group: 'completed',
      })}
    />,
  );
  const pickup = screen.getByRole('listitem', { name: 'Pickup: Complete' });
  const transit = screen.getByRole('listitem', { name: 'In transit: Complete' });
  const receipt = screen.getByRole('listitem', { name: 'Received: Complete' });
  expect(within(pickup).getByText('Factory A')).toBeTruthy();
  expect(within(pickup).getByLabelText('Actual dispatch').getAttribute('datetime')).toBe(
    new Date(1_800_000_000_000).toISOString(),
  );
  expect(transit.querySelector('time')).toBeNull();
  expect(within(receipt).getByText('Warehouse B')).toBeTruthy();
  expect(within(receipt).getByLabelText('Actual receipt').getAttribute('datetime')).toBe(
    new Date(1_800_000_600_000).toISOString(),
  );
  expect(screen.queryByText('No action required')).toBeNull();
});

it('omits unavailable dates and vehicle rather than substituting the expected arrival', () => {
  render(
    <ShipmentCard
      {...props({
        shipment: { kind: 'product', status: 2, expectedAt: 1_900_000_000 },
        status: 'Received',
        group: 'completed',
        vehicle: undefined,
      })}
    />,
  );
  expect(document.querySelector('time')).toBeNull();
  expect(screen.queryByText('Not recorded')).toBeNull();
  expect(screen.queryByText('Vehicle')).toBeNull();
  expect(screen.getByRole('listitem', { name: 'Received: Complete' })).toBeTruthy();
});

it('distinguishes planned pickup from actual dispatch and keeps its separate permitted action', () => {
  const onAction = vi.fn(),
    onView = vi.fn();
  render(
    <ShipmentCard
      {...props({
        shipment: { pickupOfferId: 'offer', pickupAt: 1_800_000_000 },
        status: 'Scheduled',
        group: 'pickup',
        actionLabel: 'Record dispatch',
        onAction,
        onView,
      })}
    />,
  );
  expect(screen.getByRole('listitem', { name: 'Pickup: Current' })).toBeTruthy();
  expect(screen.getByLabelText('Planned pickup').textContent).toMatch(/^Planned /);
  expect(screen.queryByLabelText('Actual dispatch')).toBeNull();
  expect(screen.getByRole('listitem', { name: 'Received: Pending' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Record dispatch' }));
  expect(onAction).toHaveBeenCalledOnce();
  expect(onView).not.toHaveBeenCalled();
});

it.each([
  ['product', 3, 'Rejected', 'Pending'],
  ['product', 4, 'Cancelled', 'Pending'],
  ['product', 5, 'Discrepancy', 'Pending'],
  ['ingredient', 2, 'Partially received', 'Current'],
  ['ingredient', 4, 'Rejected — return pending', 'Pending'],
  ['ingredient', 5, 'Returned to Supplier', 'Pending'],
] as const)('retains %s %s exceptional/partial progress', (kind, status, label, stage) => {
  render(
    <ShipmentCard
      {...props({
        shipment: { kind, status, receivedAt: 1_800_000_600 },
        status: label,
        group: 'attention',
      })}
    />,
  );
  expect(screen.getByRole('listitem', { name: `Received: ${stage}` })).toBeTruthy();
  expect(
    within(document.querySelector('.compact-shipment-card__actions') as HTMLElement).getByText(
      label,
    ),
  ).toBeTruthy();
  if (kind === 'ingredient' && status === 2)
    expect(screen.getByLabelText('Latest receipt')).toBeTruthy();
  else expect(screen.queryByLabelText('Actual receipt')).toBeNull();
});

it('keeps long names and status labels intact in responsive-safe containers', () => {
  const name = 'Very long product name '.repeat(10),
    status = 'Awaiting the intended recipient’s physical receipt confirmation';
  render(<ShipmentCard {...props({ name, status, vehicle: 'LONG-VEHICLE-1234567890' })} />);
  expect(screen.getByRole('heading').textContent).toBe(name);
  expect(
    within(document.querySelector('.compact-shipment-card__actions') as HTMLElement).getByText(
      status,
    ),
  ).toBeTruthy();
  expect(
    document.querySelector('.compact-shipment-card__product .shipment-card__media'),
  ).toBeTruthy();
});
