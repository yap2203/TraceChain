import { expect, it, vi } from 'vitest';
import { readActionSummary } from './action-summary.js';
import type { OrderSummaryReader } from './order-summaries.js';
const wallet = '0x1000000000000000000000000000000000000001',
  other = '0x2000000000000000000000000000000000000002';
const future = () => Date.now() / 1000 + 3600;
function setup(role = 'supplier') {
  const rows: any[] = [];
  const events: Record<string, any[]> = {};
  const records: Record<string, any> = {};
  const gateway = {
    chainId: 31337,
    address: other,
    events: vi.fn(async (_contract, event) => events[event] ?? []),
    read: vi.fn(async (_contract, _method, args) => records[args[0]]),
  };
  const actions = vi.fn(async () => ({
    value: rows,
    readModel: { stale: false, refreshFailed: false },
  }));
  const offers = vi.fn(async () => ({ offers: [] as any[] })),
    company = vi.fn(async () => [] as any[]);
  const read = () =>
    readActionSummary({
      actor: wallet,
      role,
      gateway,
      reader: { actions } as unknown as OrderSummaryReader,
      offers,
      company,
    });
  return { rows, events, records, gateway, actions, offers, company, read };
}
it.each(['supplier', 'manufacturer', 'distributor', 'retailer'])(
  'counts only the signed-in %s company and returns no private fields',
  async (role) => {
    const f = setup(role);
    f.rows.push(
      {
        orderId: 'mine',
        seller: wallet,
        buyer: other,
        requested: '10',
        status: 1,
        expiresAt: future(),
        decision: { status: 0 },
        secret: 'do-not-return',
      },
      {
        orderId: 'other',
        seller: other,
        buyer: wallet,
        status: 1,
        expiresAt: future(),
        decision: { status: 0 },
      },
    );
    const result = await f.read();
    expect(result.pages[role === 'manufacturer' ? 'product-orders' : 'orders']).toEqual(
      ['supplier', 'manufacturer'].includes(role) ? ['order:mine'] : [],
    );
    expect(JSON.stringify(result)).not.toContain('do-not-return');
    expect(f.actions).toHaveBeenCalledTimes(1);
    expect(
      f.gateway.read.mock.calls.some(([, method]) => /Credential|Media|Inventory/.test(method)),
    ).toBe(false);
  },
);
it('counts unvisited inboxes, deduplicates and removes completed records on authoritative readback', async () => {
  const f = setup('distributor');
  f.offers.mockResolvedValue({
    offers: [
      {
        offerId: 'offer',
        distributor: wallet,
        sender: other,
        status: 'REQUESTED',
        expiresAt: future(),
      },
    ],
  });
  f.events.RoadShipmentDispatched = [{ shipmentId: 'shipment' }, { shipmentId: 'shipment' }];
  f.records.shipment = { sender: other, recipient: wallet, status: 1, leg: 1 };
  f.company.mockResolvedValue([
    {
      requestId: 'proof',
      reference: { presenter: wallet, verifier: other, status: 1, expiresAt: future() },
    },
  ]);
  const first = await f.read();
  expect(first.pages.intake).toEqual(['offer:offer']);
  expect(first.pages.arrivals).toEqual(['shipment:shipment']);
  expect(first.pages.requests).toEqual(['company:proof']);
  f.records.shipment.status = 3;
  f.offers.mockResolvedValue({
    offers: [
      {
        offerId: 'offer',
        distributor: wallet,
        sender: other,
        status: 'RECEIVED',
        expiresAt: future(),
      },
    ],
  });
  f.company.mockResolvedValue([]);
  const second = await f.read();
  expect(second.pages.intake).toEqual([]);
  expect(second.pages.arrivals).toEqual([]);
  expect(second.pages.requests).toEqual([]);
});
it('marks a failed group unavailable without false zero counts or leaking RPC errors', async () => {
  const f = setup();
  f.offers.mockRejectedValue(new Error('private RPC URL'));
  f.company.mockRejectedValue(new Error('private content'));
  const result = await f.read();
  expect(result.pages.transfers).toBeNull();
  expect(result.pages.requests).toBeNull();
  expect(result.pages.orders).toEqual([]);
  expect(JSON.stringify(result)).not.toContain('private');
});
