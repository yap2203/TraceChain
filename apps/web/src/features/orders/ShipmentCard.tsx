import { Package, Truck } from 'lucide-react';
import { Badge, Btn, StatusTimeline, openCardOnClick } from '../workspaces/shared/ui';
import { shipmentProgress, shipmentStatusVariant } from '../workspaces/shared/shipment-status';
import { formatOperationalQuantity } from '../workspaces/shared/operational-format';
import { CatalogueImage } from './CatalogueMedia';
import type { OrderRecord } from './orders.api';
import './ShipmentCard.css';

export interface ShipmentCardProps {
  shipment: OrderRecord;
  name: string;
  reference: string;
  status: string;
  group: string;
  imagePath?: string;
  category?: string;
  quantity: string;
  unit?: string;
  vehicle?: string;
  origin?: string;
  destination?: string;
  actionLabel?: string;
  onAction?: () => void;
  onView: () => void;
}

/** The same compact row for recorded shipments and assigned pre-dispatch delivery jobs. */
export function ShipmentCard({
  shipment,
  name,
  reference,
  status,
  group,
  imagePath,
  category,
  quantity,
  unit,
  vehicle,
  origin,
  destination,
  actionLabel,
  onAction,
  onView,
}: ShipmentCardProps) {
  return (
    <article
      className={`shipment-card compact-shipment-card is-${group}`}
      onClick={openCardOnClick(onView)}
    >
      <div className="compact-shipment-card__product">
        <div className="shipment-card__media">
          <CatalogueImage
            compact
            packageFallback
            path={imagePath}
            category={category ?? 'Ingredient'}
            alt={`${name} presentation image`}
          />
        </div>
        <div className="shipment-card__heading">
          <h3>{name}</h3>
          <p>{reference}</p>
          <dl className="shipment-card__chips">
            <div>
              <dt>
                <Package size={14} aria-hidden="true" />
                <span className="sr-only">Quantity</span>
              </dt>
              <dd>{formatOperationalQuantity(quantity, unit)}</dd>
            </div>
            {vehicle?.trim() && (
              <div>
                <dt>
                  <Truck size={14} aria-hidden="true" />
                  <span className="sr-only">Vehicle</span>
                </dt>
                <dd>{vehicle}</dd>
              </div>
            )}
          </dl>
          {actionLabel &&
            (onAction ? (
              <Btn variant="ghost" size="sm" onClick={onAction}>
                {actionLabel}
              </Btn>
            ) : (
              <p className="compact-shipment-card__action">{actionLabel}</p>
            ))}
        </div>
      </div>
      <CompactShipmentJourney shipment={shipment} origin={origin} destination={destination} />
      <div className="compact-shipment-card__actions">
        <Badge label={status} variant={shipmentStatusVariant(status)} />
        <Btn variant="outline" size="sm" onClick={onView}>
          View details
        </Btn>
      </div>
    </article>
  );
}

function CompactShipmentJourney({
  shipment,
  origin,
  destination,
}: Pick<ShipmentCardProps, 'shipment' | 'origin' | 'destination'>) {
  const progress = shipmentProgress(shipment);
  return (
    <div className="shipment-journey compact-shipment-card__journey" aria-label="Shipment journey">
      <StatusTimeline
        variant="shipment"
        label="Delivery progress"
        steps={[
          {
            label: 'Pickup',
            state: progress.dispatched
              ? 'complete'
              : progress.pendingPickup
                ? 'current'
                : 'pending',
            actor: (
              <StageFacts
                place={origin}
                time={
                  progress.dispatched
                    ? shipment.dispatchedAt
                    : progress.pendingPickup
                      ? shipment.pickupAt
                      : undefined
                }
                timeLabel={progress.dispatched ? 'Actual dispatch' : 'Planned pickup'}
                planned={!progress.dispatched}
              />
            ),
          },
          {
            label: 'In transit',
            state: progress.exception
              ? 'blocked'
              : progress.received || progress.partial
                ? 'complete'
                : progress.dispatched
                  ? 'current'
                  : 'pending',
            icon:
              progress.dispatched &&
              !progress.received &&
              !progress.partial &&
              !progress.exception ? (
                <Truck size={14} />
              ) : undefined,
          },
          {
            label: 'Received',
            state: progress.received ? 'complete' : progress.partial ? 'current' : 'pending',
            actor: (
              <StageFacts
                place={destination}
                time={progress.received || progress.partial ? shipment.receivedAt : undefined}
                timeLabel={progress.partial ? 'Latest receipt' : 'Actual receipt'}
                partial={progress.partial}
              />
            ),
          },
        ]}
      />
    </div>
  );
}

function StageFacts({
  place,
  time,
  timeLabel,
  planned,
  partial,
}: {
  place?: string;
  time?: unknown;
  timeLabel: string;
  planned?: boolean;
  partial?: boolean;
}) {
  const date = recordedDate(time);
  const name = place?.trim();
  const visibleName =
    name && !/^(?:0x[\da-f.]+|not recorded|unavailable|registered location)$/i.test(name)
      ? name
      : undefined;
  return (
    <span className="compact-shipment-card__facts">
      {visibleName && <span>{visibleName}</span>}
      {date && (
        <time dateTime={date.toISOString()} aria-label={timeLabel}>
          {planned ? 'Planned ' : partial ? 'Latest receipt ' : ''}
          {date.toLocaleString(undefined, {
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
          })}
        </time>
      )}
    </span>
  );
}

function recordedDate(value: unknown) {
  if (value === undefined || value === null || value === '') return undefined;
  const numeric = Number(value);
  const date =
    typeof value === 'string' && !Number.isFinite(numeric)
      ? new Date(value)
      : new Date(numeric * 1000);
  return (Number.isFinite(numeric) && numeric <= 0) || !Number.isFinite(date.getTime())
    ? undefined
    : date;
}

export function ShipmentCardSkeleton() {
  return (
    <div className="shipment-card compact-shipment-card shipment-card--skeleton" aria-hidden="true">
      <div className="compact-shipment-card__product">
        <div className="shipment-card__media">
          <span className="page-skeleton__image" />
        </div>
        <div className="shipment-card__heading">
          <span className="page-skeleton__line" />
          <span className="page-skeleton__line page-skeleton__line--short" />
        </div>
      </div>
      <div className="compact-shipment-card__journey">
        <div className="compact-shipment-card__skeleton-progress">
          {[0, 1, 2].map((step) => (
            <span key={step}>
              <span className="page-skeleton__line" />
              <span className="page-skeleton__line" />
            </span>
          ))}
        </div>
      </div>
      <div className="compact-shipment-card__actions">
        <span className="page-skeleton__line" />
        <span className="page-skeleton__line" />
      </div>
    </div>
  );
}
