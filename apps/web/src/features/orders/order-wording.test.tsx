// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { requestStatus as businessStatus } from '@tracechain/shared';
import { orderSellerWording } from './order-wording';
import { requestDisplayStatus } from './delivery-state';
import { companyEvidenceStatus, nextAction, RequestsOverview } from './RequestsOverview';
import { OrderLifecycle } from './OrderLifecycle';

afterEach(cleanup);
const buyer = 'buyer',
  seller = 'seller';
const request = {
  orderId: 'order',
  itemId: 'item',
  buyer,
  seller,
  requested: '2',
  status: 1,
  decision: { status: 0 },
  expiresAt: 4_000_000_000,
};

it.each([
  [1, 'Supplier', 'Supplying company', 'Manufacturer'],
  [2, 'Manufacturer', 'Manufacturing company', 'Retailer'],
] as const)(
  'uses type %s for badges, next actions and the timeline while preserving workflow state',
  (kind, role, company, holder) => {
    for (const shape of [{ kind }, { item: { kind: String(kind) } }, {}]) {
      const order = { ...request, ...shape };
      const item = { kind, itemId: 'item', name: 'Requested item' };
      const status = requestDisplayStatus(order, buyer, item);
      expect(status).toMatchObject({
        ...businessStatus(order),
        label: `Waiting for ${role}`,
        needsAction: false,
      });
      expect(nextAction(order, buyer, item)).toBe(`Waiting for ${role}`);
      expect(orderSellerWording(order, item).company).toBe(company);
      expect(companyEvidenceStatus({ ...order, identityChallenge: 'challenge' }, item)).toBe(
        `Waiting for ${holder} proof`,
      );
      expect(requestDisplayStatus(order, seller, item)).toMatchObject({
        ...businessStatus(order),
        needsAction: true,
      });
    }
    render(
      <MemoryRouter>
        <OrderLifecycle
          order={{ ...request, item: { kind } }}
          actor={buyer}
          role={kind === 2 ? 'retailer' : 'manufacturer'}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText(`${role} review`)).toBeTruthy();
    expect(screen.getAllByText(company).length).toBeGreaterThan(0);
    expect(screen.getAllByText(`Waiting for ${role}`).length).toBeGreaterThan(0);
  },
);

it.each([
  [1, 'manufacturer', 'Supplier', 'Supplying company'],
  [2, 'retailer', 'Manufacturer', 'Manufacturing company'],
  [1, 'distributor', 'Supplier', 'Supplying company'],
  [2, 'distributor', 'Manufacturer', 'Manufacturing company'],
] as const)(
  'renders type %s correctly in the %s list without needing a delivery record',
  (kind, role, sellerRole, company) => {
    const onView = vi.fn();
    render(
      <RequestsOverview
        actor={buyer}
        role={role}
        direction="sent"
        catalogue={[{ itemId: 'item', name: 'Item', kind, unit: 'each' }]}
        orders={[request]}
        onView={onView}
      />,
    );
    expect(screen.getByRole('columnheader', { name: company })).toBeTruthy();
    expect(screen.getAllByText(`Waiting for ${sellerRole}`).length).toBeGreaterThan(0);
    expect(
      screen.queryByText(`Waiting for ${kind === 2 ? 'Supplier' : 'Manufacturer'}`),
    ).toBeNull();
    expect(onView).not.toHaveBeenCalled();
  },
);

it('uses a neutral seller label when type is genuinely unknown, and explicit ingredient type wins over a delivery hint', () => {
  expect(requestDisplayStatus(request, buyer).label).toBe('Waiting for seller');
  expect(orderSellerWording(request).company).toBe('Selling company');
  expect(orderSellerWording({ ...request, kind: 1, productDelivery: {} }).role).toBe('Supplier');
});
