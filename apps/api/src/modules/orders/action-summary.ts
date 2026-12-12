import {
  actionWallet as same,
  orderNeedsAction,
  shipmentNeedsAction,
  offerActionPage,
  ingredientEvidenceActionGroup,
} from '@tracechain/shared';
import type { OrdersGateway, ChainRecord } from './orders.gateway.js';
import { OrderSummaryReader } from './order-summaries.js';
type Pages = Record<string, string[] | null>;
const ACTION_READ_CONCURRENCY = 4;
async function mapBounded<T>(
  values: readonly T[],
  limit: number,
  work: (value: T) => Promise<void>,
) {
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, values.length) }, async () => {
      while (cursor < values.length) await work(values[cursor++]);
    }),
  );
}
/** No catalogue, image, credential, stock inventory or document reads. IDs are display-only. */
export async function readActionSummary(input: {
  gateway: OrdersGateway;
  actor: string;
  role: string;
  refresh?: boolean | 'sync';
  reader: OrderSummaryReader;
  offers: () => Promise<{ offers: ChainRecord[] }>;
  company: () => Promise<Array<{ requestId: string; reference: any }>>;
}) {
  const { gateway, actor, role } = input;
  const pages: Pages = {
    orders: [],
    ...(role === 'manufacturer' ? { 'product-orders': [] } : {}),
    ...(role === 'distributor' ? { intake: [], arrivals: [] } : {}),
    ...(role !== 'retailer' ? { transfers: [], 'product-shipments': [] } : {}),
    shipments: [],
    requests: [],
    'sent-requests': [],
  };
  const add = (page: string, id: string) => {
    if (Array.isArray(pages[page])) pages[page]!.push(id.toLowerCase());
  };
  const group = async (destinations: string[], read: () => Promise<void>) => {
    try {
      await read();
    } catch {
      for (const page of destinations) if (page in pages) pages[page] = null;
    }
  };
  const work = async () => {
    const orderSnapshot = input.reader.actions(actor, role.toUpperCase(), input.refresh);
    await Promise.all([
      group(['orders', 'product-orders'], async () => {
        const snapshot = await orderSnapshot;
        if (snapshot.readModel.stale || snapshot.readModel.refreshFailed)
          throw new Error('Stale action summary');
        for (const row of snapshot.value)
          if (['supplier', 'manufacturer'].includes(role) && orderNeedsAction(row, actor))
            add(role === 'manufacturer' ? 'product-orders' : 'orders', `order:${row.orderId}`);
      }),
      group(['shipments', 'product-shipments', 'arrivals'], async () => {
        const snapshot = await orderSnapshot;
        if (snapshot.readModel.stale || snapshot.readModel.refreshFailed)
          throw new Error('Stale action summary');
        const custodyRows: ChainRecord[] = [];
        for (const row of snapshot.value) {
          const delivery = row.productDelivery ?? row.delivery;
          if (
            !row.custodyOrder &&
            same(delivery?.distributor, actor) &&
            [2, 3].includes(Number(delivery.stage))
          )
            add(row.productDelivery ? 'product-shipments' : 'shipments', `order:${row.orderId}`);
          if (
            row.custodyOrder &&
            Number(row.decision?.status) === 1 &&
            Number(row.status) === 1 &&
            Number(row.expiresAt) > Date.now() / 1000
          )
            custodyRows.push(row);
        }
        await mapBounded(custodyRows, ACTION_READ_CONCURRENCY, async (row) => {
          const [custody, arranged] = await Promise.all([
            gateway.read('delivery', 'custodyOrders', [row.orderId]),
            gateway.read('delivery', 'deliveryArranged', [row.orderId]),
          ]);
          if (!arranged) return;
          const position = await gateway.read('delivery', 'getPosition', [custody.positionId]);
          if (
            same(position.position.distributor, actor) &&
            BigInt(row.requested) > BigInt(custody.dispatched)
          )
            add('shipments', `order:${row.orderId}`);
        });
        const [roads, products, legacy] = await Promise.all([
          gateway.events('delivery', 'RoadShipmentDispatched'),
          gateway.events('custody', 'TransferCreated'),
          gateway.events('orders', 'ShipmentDispatched'),
        ]);
        const seen = new Set<string>();
        const shipmentTargets: Array<{
          contract: string;
          method: string;
          kind: 'ingredient' | 'product';
          id: string;
        }> = [];
        for (const [events, contract, method, kind, key] of [
          [roads, 'delivery', 'getRoadShipment', 'ingredient', 'shipmentId'],
          [products, 'custody', 'getTransfer', 'product', 'transferId'],
          [legacy, 'orders', 'getShipment', 'ingredient', 'shipmentId'],
        ] as const) {
          for (const event of events) {
            const id = String(event[key]).toLowerCase();
            if (seen.has(id)) continue;
            seen.add(id);
            if (
              event.sender &&
              event.recipient &&
              !same(event.sender, actor) &&
              !same(event.recipient, actor)
            )
              continue;
            shipmentTargets.push({ contract, method, kind, id });
          }
        }
        await mapBounded(shipmentTargets, ACTION_READ_CONCURRENCY, async (target) => {
          const row = await gateway.read(target.contract, target.method, [target.id]);
          if (shipmentNeedsAction({ ...row, kind: target.kind }, actor))
            add(
              role === 'distributor' && same(row.recipient, actor)
                ? 'arrivals'
                : target.kind === 'product' && role !== 'retailer'
                  ? 'product-shipments'
                  : 'shipments',
              `shipment:${target.id}`,
            );
        });
      }),
      group(['intake', 'transfers'], async () => {
        if (role === 'retailer') return;
        for (const offer of (await input.offers()).offers) {
          const page = offerActionPage(offer, actor, role);
          if (page) add(page, `offer:${offer.offerId}`);
        }
      }),
      group(['requests', 'sent-requests'], async () => {
        const [company, sent, received] = await Promise.all([
          input.company(),
          gateway.events('evidence', 'EvidenceRequested', [null, actor]),
          gateway.events('evidence', 'EvidenceRequested', [null, null, actor]),
        ]);
        for (const { requestId, reference: row } of company) {
          if (row && Number(row.expiresAt) > Date.now() / 1000) {
            if (same(row.presenter, actor) && Number(row.status) === 1)
              add('requests', `company:${requestId}`);
            if (same(row.verifier, actor) && Number(row.status) === 2)
              add('sent-requests', `company:${requestId}`);
          }
        }
        const requestIds = [...new Set([...sent, ...received].map((row) => row.requestId))];
        await mapBounded(requestIds, ACTION_READ_CONCURRENCY, async (requestId) => {
          const row = await gateway.read('evidence', 'getRequest', [requestId]);
          if (
            same(row.supplier, actor) &&
            ingredientEvidenceActionGroup(row, 'received') === 'action'
          )
            add('requests', `ingredient:${requestId}`);
          if (same(row.requester, actor) && ingredientEvidenceActionGroup(row, 'sent') === 'action')
            add('sent-requests', `ingredient:${requestId}`);
        });
      }),
    ]);
  };
  await (gateway.display ? gateway.display(work, input.refresh) : work());
  for (const page of Object.keys(pages))
    if (Array.isArray(pages[page])) pages[page] = [...new Set(pages[page])];
  return {
    actor,
    role,
    chainId: gateway.chainId,
    ordersAddress: gateway.address,
    pages,
    updatedAt: new Date().toISOString(),
  };
}
