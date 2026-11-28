import { BADGE, type BadgeVariant } from './ui/Badge';
import type { OrderRecord } from '../../orders/orders.api';

/** Receipt/dispatch facts only. Expected arrival never advances physical progress. */
export function shipmentProgress(shipment: OrderRecord) {
  const status = Number(shipment.status);
  const workflow = !!shipment.workflowOrderId;
  const stage = Number(shipment.productDelivery?.stage);
  const pendingPickup = !!shipment.pickupOfferId || (workflow && [1, 2, 3].includes(stage));
  const received =
    !pendingPickup &&
    (workflow ? stage === 5 : shipment.kind === 'product' ? status === 2 : status === 3);
  const partial = !workflow && shipment.kind === 'ingredient' && status === 2;
  const exception = workflow
    ? stage === 6
      ? 'Cancelled'
      : undefined
    : shipment.kind === 'product'
      ? ({ 3: 'Rejected', 4: 'Cancelled', 5: 'Discrepancy' } as Record<number, string>)[status]
      : ({ 4: 'Rejected — return pending', 5: 'Returned to sender' } as Record<number, string>)[
          status
        ];
  const dispatched =
    !pendingPickup &&
    (Number(shipment.dispatchedAt) > 0 ||
      received ||
      partial ||
      (workflow ? stage === 4 : [1, 2, 3, 4, 5].includes(status)));
  return { pendingPickup, received, partial, exception, dispatched };
}

/**
 * The one shipment status → badge colour mapping (enforce-ui-consistency, section 3):
 * green done, teal ready to check (awaiting receipt), purple moving (in transit),
 * amber waiting or needs action, red failed, grey void.
 */
export function shipmentStatusVariant(label: string): BadgeVariant {
  const value = label.toLocaleLowerCase();
  if (/rejected|discrepancy|failed/.test(value)) return 'rejected';
  if (/cancelled|closed/.test(value)) return 'expired';
  if (/^received|received by|returned|completed/.test(value)) return 'verified';
  if (/awaiting.*receipt|arrived|partially|ready to confirm/.test(value)) return 'shared';
  if (/transit|dispatched|sent to/.test(value)) return 'moving';
  return 'pending';
}

/** Card accent (left edge) in the same colour as the status badge, so they never disagree. */
export const shipmentStatusAccent = (label: string) => ({
  borderLeftColor: BADGE[shipmentStatusVariant(label)].dot,
});
