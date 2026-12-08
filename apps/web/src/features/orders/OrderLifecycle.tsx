import { Link } from 'react-router-dom';
import { ClipboardCheck, PackageCheck, Send, Warehouse } from 'lucide-react';
import type { OrderRecord } from './orders.api';
import type { WorkspaceRole } from '../workspaces/workspace-navigation';
import { workspacePath } from '../workspaces/workspace-paths';
import { Badge, StatusTimeline } from '../workspaces/shared/ui';
import { orderSellerWording } from './order-wording';
const same = (left?: string, right?: string) =>
  !!left && !!right && left.toLowerCase() === right.toLowerCase();
export function OrderLifecycle({
  order,
  actor,
  role,
  item,
  embedded = false,
}: {
  order: OrderRecord;
  actor: string;
  role: WorkspaceRole;
  item?: OrderRecord;
  embedded?: boolean;
}) {
  const wording = orderSellerWording(order, item);
  const decision = Number(order.decision?.status ?? 0),
    delivery = order.productDelivery ?? order.delivery;
  const received =
    Number(delivery?.stage) === 5 ||
    (Number(order.approvedReceivedQuantity) > 0 &&
      BigInt(order.approvedReceivedQuantity) >= BigInt(order.requested)) ||
    (Number(order.custodyOrder?.received) > 0 &&
      BigInt(order.custodyOrder.received) >= BigInt(order.requested));
  const cancelled =
    !received && (decision === 2 || Number(order.status) === 3 || Number(delivery?.stage) === 6);
  const expired =
    !received &&
    !cancelled &&
    Number(order.expiresAt) <= Date.now() / 1000 &&
    Number(delivery?.stage) !== 4;
  const dispatched =
    [4, 5].includes(Number(delivery?.stage)) ||
    (BigInt(order.custodyOrder?.dispatched ?? '0') > 0n &&
      BigInt(order.custodyOrder.dispatched) >= BigInt(order.requested));
  const arranged =
    [2, 3, 4, 5].includes(Number(delivery?.stage)) || order.custodyOrder?.arranged === true;
  const warehouse = !!order.custodyOrder || Number(order.productDelivery?.mode) === 2;
  const step = received ? 5 : dispatched ? 4 : arranged ? 3 : decision === 1 ? 2 : 1;
  let next = wording.waiting;
  if (same(order.seller, actor) && decision === 0)
    next = 'Review this request. Approve, reject, or request company evidence.';
  if (decision === 1)
    next = order.custodyOrder?.arranged
      ? 'The Distributor will arrange dispatch from warehouse stock.'
      : order.custodyOrder
        ? 'Approval authorizes delivery. Refresh to load the confirmed assignment.'
        : Number(delivery?.stage) === 2
          ? 'Waiting for the Distributor to accept the delivery.'
          : Number(delivery?.stage) === 3
            ? 'The Distributor will arrange pickup and record physical collection.'
            : Number(delivery?.stage) === 4
              ? 'Delivery is in transit. The receiver scans the shipment QR on arrival.'
              : same(order.seller, actor)
                ? 'Refresh to load the delivery authorized by your approval.'
                : 'Refresh to load the approved delivery assignment.';
  if (received)
    next =
      role === 'manufacturer'
        ? 'Receipt is confirmed. These ingredients can be used in product creation.'
        : 'Receipt is confirmed. Open traceability to inspect the recorded journey.';
  if (cancelled || expired)
    next = cancelled
      ? 'This request is rejected or cancelled. Review its recorded decision below.'
      : 'The request deadline has passed. Check the recorded delivery state before taking further action.';
  return (
    <section className="order-lifecycle" aria-label="Order progress">
      <StatusTimeline
        label="Order progress"
        variant="arrival"
        columns={5}
        steps={[
          { label: 'Requested', icon: <Send size={22} /> },
          { label: `${wording.role} review`, icon: <ClipboardCheck size={22} /> },
          { label: 'Delivery arrangement', icon: <PackageCheck size={22} /> },
          { label: warehouse ? 'Dispatch' : 'Pickup & dispatch', icon: <PackageCheck size={22} /> },
          { label: 'Received', icon: <Warehouse size={22} /> },
        ].map((item, index) => ({
          ...item,
          detail:
            index === 3 && order.custodyOrder
              ? `${order.custodyOrder.dispatched ?? '0'} / ${order.requested} dispatched`
              : index === 4 && order.custodyOrder
                ? `${order.custodyOrder.received ?? '0'} / ${order.requested} received`
                : undefined,
          actor:
            index === 0
              ? (order.buyerName ?? 'Requesting company')
              : index === 1 || index === 2
                ? (order.sellerName ?? wording.company)
                : index === 3
                  ? (delivery?.distributorName ??
                    order.custodyOrder?.distributorName ??
                    'Distributor')
                  : (order.buyerName ?? 'Receiving company'),
          state:
            index === 0 ||
            (index === 1 && decision === 1) ||
            (index === 2 && arranged) ||
            (index === 3 && dispatched) ||
            (index === 4 && received)
              ? ('complete' as const)
              : !cancelled && !expired && index === step
                ? ('current' as const)
                : ('pending' as const),
        }))}
      />
      {!embedded && (
        <div className="order-next-action">
          <Badge
            label={
              cancelled
                ? 'Closed'
                : expired
                  ? 'Deadline passed'
                  : received
                    ? 'Received'
                    : step === 2
                      ? 'Delivery stage'
                      : same(order.seller, actor)
                        ? 'Awaiting decision'
                        : wording.waiting
            }
            variant={received ? 'verified' : cancelled ? 'rejected' : 'pending'}
          />
          <p>{next}</p>
          {same(order.buyer, actor) && Number(delivery?.stage) === 4 && (
            <Link
              to={
                workspacePath(role, 'shipments') +
                '?' +
                new URLSearchParams({
                  orderId: order.orderId,
                  ...(delivery.transferId ? { shipmentId: delivery.transferId } : {}),
                })
              }
            >
              Open shipment & scan receipt
            </Link>
          )}
          {received && role === 'manufacturer' && (
            <Link to={workspacePath(role, 'products') + '?view=products-new'}>
              Create a product from received ingredients
            </Link>
          )}
        </div>
      )}
    </section>
  );
}
