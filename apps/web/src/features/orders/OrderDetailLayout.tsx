import {
  Children,
  Fragment,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { Clock3, RefreshCw, Truck } from 'lucide-react';
import { createPortal } from 'react-dom';
import { BackNavigation } from '../../components/ui/BackNavigation';
import { Badge, Btn, TechnicalDetails } from '../workspaces/shared/ui';
import { CatalogueImage, CompanyAvatar } from './CatalogueMedia';
import { requestDisplayStatus } from './delivery-state';
import { OrderLifecycle } from './OrderLifecycle';
import { orderSellerWording } from './order-wording';
import type { OrderRecord, OrdersState } from './orders.api';
import type { WorkspaceRole } from '../workspaces/workspace-navigation';

type Area = 'action' | 'credential' | 'secondary';
function OrderParty({ label, name, logoPath }: { label: string; name: string; logoPath?: string }) {
  return (
    <div>
      <span>{label}</span>
      <strong>
        <CompanyAvatar name={name} logoPath={logoPath} size="md" />
        {name}
      </strong>
    </div>
  );
}

export function OrderDetailRegion({ children }: { area: Area; children: ReactNode }) {
  return <>{children}</>;
}
const Actions = createContext<
  { target: HTMLElement | null; setPrerequisite: (value: string) => void } | undefined
>(undefined);
/** Keep the credential's existing state/handlers, but place prerequisite controls beside the workflow. */
export function OrderCredentialAction({ children }: { children: ReactNode }) {
  const context = useContext(Actions);
  return context ? context.target ? createPortal(children, context.target) : null : <>{children}</>;
}
export function OrderCredentialPrerequisite({ message }: { message: string }) {
  const context = useContext(Actions);
  const update = context?.setPrerequisite;
  useEffect(() => {
    update?.(message);
    return () => update?.('');
  }, [update, message]);
  return null;
}

export function OrderDetailLayout({
  enabled,
  children,
  data,
  order,
  item,
  role,
  onBack,
  onRefresh,
  busy,
  onOpenShipment,
  actionMessage,
  backLabel = 'Back to orders',
}: {
  enabled: boolean;
  children: ReactNode;
  data: OrdersState;
  order: OrderRecord;
  item?: OrderRecord;
  role: WorkspaceRole;
  onBack: () => void;
  onRefresh: () => void;
  busy: boolean;
  onOpenShipment?: () => void;
  actionMessage: string;
  backLabel?: string;
}) {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const [prerequisite, setPrerequisite] = useState('');
  const context = useMemo(() => ({ target, setPrerequisite }), [target]);
  if (!enabled) return <>{children}</>;
  const sections: Record<Area, ReactNode[]> = { action: [], credential: [], secondary: [] };
  Children.toArray(children).forEach((child) => {
    if (!child) return;
    if (isValidElement<{ area: Area }>(child) && child.type === OrderDetailRegion)
      sections[child.props.area].push(child);
    else sections.secondary.push(child);
  });
  const technical = sections.secondary.filter(
    (child) => isValidElement(child) && child.type === TechnicalDetails,
  );
  const details = sections.secondary.filter((child) => !technical.includes(child));
  const wording = orderSellerWording(order, item);
  const state = requestDisplayStatus(order, data.actor, item);
  const receiving =
    order.deliveryReceivingLocation ??
    order.details?.receivingLocation ??
    order.custodyOrder?.receivingLocation ??
    order.productDelivery?.toLocation;
  const destination = receiving
    ? data.locations?.find(
        (location) => String(location.location).toLowerCase() === String(receiving).toLowerCase(),
      )
    : undefined;
  let next = actionMessage;
  if (order.sellerName)
    next = next.replace(`Waiting for ${wording.role}`, `Waiting for ${order.sellerName}`);
  const carrier =
    order.productDelivery?.distributorName ??
    order.delivery?.distributorName ??
    order.custodyOrder?.distributorName ??
    data.companies?.find(
      (company) =>
        String(company.wallet).toLowerCase() ===
        String(
          order.productDelivery?.distributor ??
            order.delivery?.distributor ??
            order.custodyOrder?.distributor,
        ).toLowerCase(),
    )?.companyName;
  if (carrier) next = next.replace('Waiting for Distributor', `Waiting for ${carrier}`);
  const delivery = order.productDelivery ?? order.delivery;
  if (next === `Waiting for ${carrier ?? 'Distributor'}`) {
    if (Number(delivery?.stage) === 2) next += ' to accept delivery';
    if (Number(delivery?.stage) === 3)
      next += Number(order.productDelivery?.mode) === 2 ? ' to dispatch' : ' to collect the goods';
  }
  if (
    state.group === 'attention' &&
    data.actor.toLowerCase() !== String(order.seller).toLowerCase()
  )
    next += ' to review this request';
  return (
    <Actions.Provider value={context}>
      <section className="order-detail-workflow grid min-w-0 gap-5" aria-label="Order details">
        <header className="grid gap-3">
          <BackNavigation onClick={onBack}>{backLabel}</BackNavigation>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2>{wording.kind === 'product' ? 'Product order' : 'Ingredient order'}</h2>
            <Btn
              variant="outline"
              size="sm"
              icon={<RefreshCw size={16} />}
              disabled={busy}
              onClick={onRefresh}
            >
              Refresh
            </Btn>
          </div>
        </header>
        <section
          aria-label="Order summary"
          className="grid min-w-0 gap-4 rounded-xl border border-[var(--c-border)] p-4"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <div className="h-12 w-12 shrink-0 overflow-hidden rounded-lg">
              <CatalogueImage
                compact
                packageFallback
                path={item?.imagePath}
                alt={`${item?.name ?? 'Ordered item'} image`}
                category={item?.category}
              />
            </div>
            <div className="min-w-0 break-words">
              <h3 className="m-0">{item?.name ?? 'Requested item'}</h3>
              <p className="m-0 text-ws-text2">
                {item?.batchReference ??
                  order.item?.batchReference ??
                  'Batch reference unavailable'}
              </p>
            </div>
            <Badge label={state.label} variant={state.variant} />
          </div>
          <OrderLifecycle order={order} item={item} actor={data.actor} role={role} embedded />
          <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] lg:items-stretch">
            <section aria-label="Order information" className="workspace-arrival-panel h-fit">
              <h3 id="order-information-title">
                <Truck size={20} aria-hidden="true" /> Order information
              </h3>
              <div className="distributor-delivery-review__companies">
                <OrderParty
                  label="Buyer"
                  name={order.buyerName ?? 'Requesting company'}
                  logoPath={order.buyerLogoPath}
                />
                <OrderParty
                  label={wording.company}
                  name={order.sellerName ?? wording.company}
                  logoPath={order.sellerLogoPath ?? item?.sellerLogoPath}
                />
              </div>
              <dl className="workspace-arrival-delivery-list">
                <div>
                  <dt>Quantity</dt>
                  <dd>
                    {order.requested} {item?.unit ?? order.item?.unit}
                  </dd>
                </div>
                {order.custodyOrder?.warehouseName && (
                  <div>
                    <dt>Distributor warehouse</dt>
                    <dd>{order.custodyOrder.warehouseName}</dd>
                  </div>
                )}
                <div>
                  <dt>Destination</dt>
                  <dd>
                    {destination?.label ??
                      destination?.name ??
                      order.details?.receivingLocationName ??
                      'See delivery arrangement'}
                  </dd>
                </div>
              </dl>
              {details}
            </section>
            <section
              key="next-action"
              aria-label="Next action"
              className="flex h-full min-w-0 flex-col gap-3 rounded-xl border border-[var(--c-border)] bg-ws-surface p-4"
            >
              <h3 className="m-0 text-[length:var(--text-section,16px)] font-bold text-ws-text">
                Next action
              </h3>
              {(prerequisite || (next !== 'Review request' ? next : '')) && (
                <div
                  role="status"
                  className="workspace-custody-detail__next-copy workspace-custody-detail__next-copy--card"
                >
                  <span aria-hidden="true">
                    <Clock3 size={20} />
                  </span>
                  <p>{prerequisite || next}</p>
                </div>
              )}
              <div ref={setTarget} className="grid min-w-0 gap-3" />
              {sections.action}
              {onOpenShipment && (
                <div className="mt-auto flex flex-wrap justify-end gap-2 pt-1">
                  <Btn variant="primary" onClick={onOpenShipment}>
                    View shipment &amp; receipt
                  </Btn>
                </div>
              )}
            </section>
          </div>
          {sections.credential.length > 0 && (
            <div className="grid min-w-0 gap-4" key="credentials">
              {sections.credential}
            </div>
          )}
          {technical}
        </section>
      </section>
    </Actions.Provider>
  );
}
