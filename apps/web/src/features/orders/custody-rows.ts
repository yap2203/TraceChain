import { shipmentProgress, shipmentStatusVariant } from '../workspaces/shared/shipment-status';
import type { BadgeVariant } from '../workspaces/shared/ui/Badge';
import type { CustodyOffer, OrderRecord, OrdersState } from './orders.api';

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export interface CustodyRow {
  key: string;
  itemName: string;
  company: string;
  companyRole: string;
  quantity: string;
  unit: string;
  /** Seconds: latest handover fact, or when an offer not yet handed over was sent. */
  date?: number;
  history: boolean;
  /** Present for a handover recorded on chain; it then decides the stage. */
  stage?: { label: string; variant: BadgeVariant };
  offer?: CustodyOffer;
  shipmentId?: string;
}

/**
 * The Distributor's custody list. Chain handovers into its warehouses are readable by every API;
 * an offer that has not been handed over exists only where it was saved.
 */
export function custodyRows(data: OrdersState, offers: CustodyOffer[]): CustodyRow[] {
  const handovers = (data.logistics?.shipments ?? []).filter(
    (shipment) =>
      same(shipment.recipient, data.actor) &&
      (shipment.kind === 'product' || Number(shipment.leg) === 1),
  );
  const company = (wallet: string, kind: 'ingredient' | 'product', name?: string) => {
    const known = data.companies?.find((entry) => same(entry.wallet, wallet));
    const role = typeof known?.role === 'string' ? known.role : '';
    return {
      company: name ?? known?.companyName ?? 'Registered company',
      companyRole: /^[A-Z_]+$/i.test(role)
        ? role.charAt(0).toUpperCase() + role.slice(1).toLowerCase()
        : kind === 'ingredient'
          ? 'Supplier'
          : 'Manufacturer',
    };
  };
  const fromChain = (shipment: OrderRecord) => {
    const { received, partial, exception } = shipmentProgress(shipment);
    const label =
      exception ?? (received ? 'Received' : partial ? 'Partially received' : 'Awaiting receipt');
    // A rejected ingredient delivery stays open until the Supplier confirms the return.
    const returning = shipment.kind === 'ingredient' && Number(shipment.status) === 4;
    return {
      history: received || (!!exception && !returning),
      date: Number(shipment.receivedAt) || Number(shipment.dispatchedAt) || undefined,
      shipmentId: shipment.shipmentId as string,
      stage: { label, variant: shipmentStatusVariant(label) },
    };
  };
  const rows: CustodyRow[] = offers
    .filter((offer) => same(offer.distributor, data.actor))
    .map((offer) => {
      const recorded = handovers.find((shipment) => same(shipment.shipmentId, offer.shipmentId));
      return {
        key: offer.offerId,
        itemName: offer.itemName,
        ...company(offer.sender, offer.kind === 1 ? 'ingredient' : 'product', offer.senderName),
        quantity: offer.quantity,
        unit: offer.unit,
        date: Date.parse(offer.createdAt ?? '') / 1000 || undefined,
        history: ['RECEIVED', 'REJECTED', 'EXPIRED'].includes(offer.status),
        offer,
        ...(recorded ? fromChain(recorded) : {}),
      };
    });
  for (const shipment of handovers) {
    if (rows.some((row) => same(row.offer?.shipmentId, shipment.shipmentId))) continue;
    rows.push({
      key: shipment.shipmentId,
      itemName: shipment.itemName ?? 'Registered stock',
      ...company(shipment.sender, shipment.kind, shipment.senderName),
      quantity: String(shipment.quantity),
      unit: shipment.unit ?? '',
      ...fromChain(shipment),
    });
  }
  return rows.sort((left, right) => (right.date ?? 0) - (left.date ?? 0));
}
