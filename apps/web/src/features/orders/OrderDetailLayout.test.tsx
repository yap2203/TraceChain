// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import {
  OrderDetailLayout,
  OrderDetailRegion,
  OrderCredentialAction,
  OrderCredentialPrerequisite,
} from './OrderDetailLayout';
import { nextAction } from './RequestsOverview';
import type { OrdersState, OrderRecord } from './orders.api';

afterEach(cleanup);
it('preserves evidence panel state when approval moves it below the next action', () => {
  const draw = (decision: number) => (
    <MemoryRouter>
      <OrderDetailLayout
        enabled
        data={
          {
            actor: 'seller',
            orders: [],
            catalogue: [],
            shipments: [],
            locations: [],
          } as unknown as OrdersState
        }
        order={{ ...base, decision: { status: decision } }}
        item={item}
        role="manufacturer"
        busy={false}
        actionMessage="Review request"
        onBack={() => {}}
        onRefresh={() => {}}
      >
        <OrderDetailRegion area="credential">
          <input aria-label="Evidence selection" defaultValue="original" />
        </OrderDetailRegion>
      </OrderDetailLayout>
    </MemoryRouter>
  );
  const view = render(draw(0));
  const input = screen.getByLabelText('Evidence selection') as HTMLInputElement;
  input.value = 'retained';
  view.rerender(draw(1));
  expect(screen.getByLabelText('Evidence selection')).toBe(input);
  expect(input.value).toBe('retained');
});
const base = {
  orderId: 'order',
  itemId: 'item',
  seller: 'seller',
  buyer: 'buyer',
  requested: '10',
  status: 1,
  expiresAt: 4_000_000_000,
  sellerName: 'Maker',
  buyerName: 'Shop',
  decision: { status: 1 },
  kind: 2,
};
const item = { itemId: 'item', name: 'Chocolate', kind: 2, batchReference: 'BAR-1', unit: 'each' };
function open(order: OrderRecord, actor = 'buyer', children?: React.ReactNode) {
  const data = {
    actor,
    role: 'RETAILER',
    orders: [order],
    catalogue: [item],
    shipments: [],
    locations: [{ location: 'shop', label: 'Retail shop' }],
  } as OrdersState;
  return render(
    <MemoryRouter>
      <OrderDetailLayout
        enabled
        data={data}
        order={order}
        item={{ ...item, kind: order.kind }}
        role={
          actor === 'seller' ? 'manufacturer' : actor === 'carrier' ? 'distributor' : 'retailer'
        }
        busy={false}
        actionMessage={nextAction(order, actor, item)}
        onBack={vi.fn()}
        onRefresh={vi.fn()}
      >
        <OrderDetailRegion area="secondary">
          <p>Private order note</p>
        </OrderDetailRegion>
        <OrderDetailRegion area="action">
          <button type="button">Existing workflow action</button>
        </OrderDetailRegion>
        {children}
      </OrderDetailLayout>
    </MemoryRouter>,
  );
}

it.each([
  [undefined, 'Delivery arrangement'],
  [{ stage: 2, mode: 1, distributor: 'carrier' }, 'Pickup & dispatch'],
  [{ stage: 3, mode: 1, distributor: 'carrier' }, 'Pickup & dispatch'],
  [{ stage: 3, mode: 2, distributor: 'carrier' }, 'Dispatch'],
  [{ stage: 4, mode: 2, distributor: 'carrier' }, 'Received'],
] as const)('shows exactly one factual timeline for fulfillment %j', (delivery, current) => {
  open({ ...base, productDelivery: delivery });
  const progress = screen.getAllByRole('list', { name: 'Order progress' });
  expect(progress).toHaveLength(1);
  expect(within(progress[0]).getByText(current).closest('li')?.getAttribute('aria-current')).toBe(
    'step',
  );
  if (delivery?.mode === 2) expect(within(progress[0]).queryByText('Pickup & dispatch')).toBeNull();
  expect(screen.getAllByRole('region', { name: 'Next action' })).toHaveLength(1);
});

it('does not mark dispatch started just because approval is confirmed', () => {
  open(base);
  const timeline = screen.getByRole('list', { name: 'Order progress' });
  expect(within(timeline).getByText('Manufacturer review').closest('li')?.className).toContain(
    'is-complete',
  );
  expect(within(timeline).getByText('Pickup & dispatch').closest('li')?.className).toContain(
    'is-pending',
  );
  expect(screen.getByText('More order information').closest('details')?.open).toBe(false);
});

it.each([
  [1, 'buyer', 'Waiting for Maker to review this request'],
  [2, 'buyer', 'Waiting for Maker to review this request'],
  [2, 'seller', 'Review request'],
] as const)(
  'keeps type %s and stakeholder %s review direction correct',
  (kind, actor, expected) => {
    open({ ...base, kind, decision: { status: 0 } }, actor);
    const action = within(screen.getByRole('region', { name: 'Next action' }));
    if (expected === 'Review request')
      expect(action.getByRole('button', { name: 'Existing workflow action' })).toBeTruthy();
    else expect(action.getByText(expected)).toBeTruthy();
    expect(screen.queryByText('No records')).toBeNull();
  },
);

it('places prerequisite actions before the compact credential without creating another action panel', () => {
  open(
    base,
    'seller',
    <OrderDetailRegion area="credential">
      <section aria-label="Credential summary">
        <OrderCredentialPrerequisite message="Register signed evidence before dispatch" />
        <OrderCredentialAction>
          <button type="button" disabled>
            Registration confirmed. Updating records
          </button>
        </OrderCredentialAction>
        <details>
          <summary>View credential details</summary>Signed claims
        </details>
      </section>
    </OrderDetailRegion>,
  );
  const panel = screen.getByRole('region', { name: 'Next action' });
  expect(within(panel).getByText('Register signed evidence before dispatch')).toBeTruthy();
  expect(
    within(panel)
      .getByRole('button', { name: /Registration confirmed/ })
      .hasAttribute('disabled'),
  ).toBe(true);
  const summary = screen.getByRole('region', { name: 'Credential summary' });
  expect(summary.contains(screen.getByRole('button', { name: /Registration confirmed/ }))).toBe(
    false,
  );
  expect(screen.getByText('View credential details').closest('details')?.open).toBe(false);
});

it('keeps partial warehouse dispatch incomplete and never infers receipt from an ETA', () => {
  open({
    ...base,
    kind: 1,
    expectedAt: 1,
    custodyOrder: { arranged: true, dispatched: '4', received: '0' },
  });
  const progress = screen.getByRole('list', { name: 'Order progress' });
  expect(within(progress).getByText('Dispatch').closest('li')?.getAttribute('aria-current')).toBe(
    'step',
  );
  expect(within(progress).getByText('Received').closest('li')?.className).toContain('is-pending');
  expect(screen.getByText('4 / 10 dispatched')).toBeTruthy();
});

it.each([
  [2, 1, 'buyer', 'Waiting for Distributor to accept delivery'],
  [2, 1, 'carrier', 'Review delivery request'],
  [3, 1, 'seller', 'Waiting for Distributor to collect the goods'],
  [3, 1, 'carrier', 'Confirm pickup'],
  [3, 2, 'carrier', 'Record dispatch'],
  [4, 2, 'buyer', 'Confirm receipt'],
  [4, 2, 'seller', 'Waiting for Retailer to confirm receipt'],
] as const)(
  'shows the current stakeholder action at stage %s, mode %s for %s',
  (stage, mode, actor, expected) => {
    open({ ...base, productDelivery: { stage, mode, distributor: 'carrier' } }, actor);
    expect(
      within(screen.getByRole('region', { name: 'Next action' })).getByText(expected),
    ).toBeTruthy();
  },
);
