import { useListState } from '../../components/ui/ListNavigation';
import { shipmentProgress } from '../workspaces/shared/shipment-status';
import { useMemo, useState, type ReactNode } from 'react';
import {
  ArrowUpDown,
  CalendarClock,
  CheckCircle2,
  FilterX,
  PackageCheck,
  Search,
  SlidersHorizontal,
  Truck,
} from 'lucide-react';

import { PaginationBar, usePagination } from '../../components/ui/PaginatedTable';
import { ShipmentCard } from './ShipmentCard';
import { shipmentNeedsAction, shipmentNextAction } from './delivery-state';
import type { OrderRecord, OrdersState } from './orders.api';
import {
  Btn,
  EmptyState,
  Input,
  InventorySummaryCard,
  SelectField,
  StatusTabs,
} from '../workspaces/shared/ui';

type DeliveryTab =
  'all' | 'needs-action' | 'scheduled' | 'in-transit' | 'awaiting-receipt' | 'completed';
type DeliveryStatus =
  | 'awaiting-release'
  | 'awaiting-dispatch'
  | 'in-transit'
  | 'awaiting-receipt'
  | 'completed'
  | 'attention';

interface DeliveryRecord {
  batchId: string;
  batchReference: string;
  destination: string;
  expectedAt?: number;
  id: string;
  imagePath?: string;
  itemCategory?: string;
  itemName: string;
  kind: 'waiting' | 'job' | 'shipment';
  manufacturerName: string;
  order: OrderRecord;
  pickupAt?: number;
  quantity: string;
  reference: string;
  shipment?: OrderRecord;
  sortTime: number;
  status: DeliveryStatus;
  statusLabel: string;
  supplierName: string;
  tab: Exclude<DeliveryTab, 'all'> | 'waiting';
  unit: string;
  vehicle?: string;
  warehouse: string;
}

export function DistributorIngredientDeliveries({
  data,
  readyOrders,
  awaitingRelease,
  shipments,
  hasDirectDeliveries,
  locationName,
  locationDisplayName,
  onReviewOrder,
  onRecordOrder,
  onReviewShipment,
}: {
  data: OrdersState;
  readyOrders: OrderRecord[];
  awaitingRelease: OrderRecord[];
  shipments: OrderRecord[];
  hasDirectDeliveries: boolean;
  locationName: (location?: string) => string;
  locationDisplayName?: (location?: string) => string | undefined;
  onReviewOrder: (orderId: string) => void;
  onRecordOrder: (orderId: string) => void;
  onReviewShipment: (shipmentId: string) => void;
}) {
  const [tab, setTab] = useListState<DeliveryTab>('DistributorIngredientDeliveries.tab', 'all');
  const [search, setSearch] = useListState('DistributorIngredientDeliveries.search', '');
  const [warehouse, setWarehouse] = useListState('DistributorIngredientDeliveries.warehouse', '');
  const [supplier, setSupplier] = useListState('DistributorIngredientDeliveries.supplier', '');
  const [manufacturer, setManufacturer] = useListState(
    'DistributorIngredientDeliveries.manufacturer',
    '',
  );
  const [sort, setSort] = useListState('DistributorIngredientDeliveries.sort', 'newest');
  const [filtersOpen, setFiltersOpen] = useListState(
    'DistributorIngredientDeliveries.filtersOpen',
    false,
  );
  const records = useMemo(
    () => buildDeliveryRecords(data, readyOrders, awaitingRelease, shipments, locationName),
    [awaitingRelease, data, locationName, readyOrders, shipments],
  );
  const warehouses = unique(records.map((record) => record.warehouse));
  const suppliers = unique(records.map((record) => record.supplierName));
  const manufacturers = unique(records.map((record) => record.manufacturerName));
  const query = search.trim().toLocaleLowerCase();
  const shown = records
    .filter(
      (record) =>
        (tab === 'all' || record.tab === tab) &&
        (!warehouse || record.warehouse === warehouse) &&
        (!supplier || record.supplierName === supplier) &&
        (!manufacturer || record.manufacturerName === manufacturer) &&
        (!query ||
          [
            record.itemName,
            record.batchReference,
            record.reference,
            record.supplierName,
            record.manufacturerName,
            record.warehouse,
            record.destination,
          ]
            .join(' ')
            .toLocaleLowerCase()
            .includes(query)),
    )
    .sort((left, right) => {
      if (left.kind !== right.kind) return KIND_ORDER[left.kind] - KIND_ORDER[right.kind];
      if (sort === 'oldest') return left.sortTime - right.sortTime;
      if (sort === 'expected')
        return (
          (left.expectedAt ?? Number.MAX_SAFE_INTEGER) -
          (right.expectedAt ?? Number.MAX_SAFE_INTEGER)
        );
      return right.sortTime - left.sortTime;
    });
  const pagination = usePagination(
    shown.map((record) => `${record.kind}:${record.id}`),
    [search, tab, warehouse, supplier, manufacturer, sort],
    undefined,
    'deliveries-pagination',
  );
  const page = shown.slice(pagination.start, pagination.end);
  const summary = {
    awaitingDispatch: records.filter((record) => record.status === 'awaiting-dispatch').length,
    inTransit: records.filter((record) => record.status === 'in-transit').length,
    awaitingReceipt: records.filter((record) => record.status === 'awaiting-receipt').length,
    completed: records.filter((record) => record.status === 'completed').length,
  };
  const tabs: Array<{ count: number; label: string; value: DeliveryTab }> = [
    { value: 'all', label: 'All', count: records.length },
    {
      value: 'needs-action',
      label: 'Needs action',
      count: records.filter((record) => record.tab === 'needs-action').length,
    },
    {
      value: 'scheduled',
      label: 'Scheduled',
      count: records.filter((record) => record.tab === 'scheduled').length,
    },
    {
      value: 'in-transit',
      label: 'In transit',
      count: records.filter((record) => record.tab === 'in-transit').length,
    },
    {
      value: 'awaiting-receipt',
      label: 'Awaiting receipt',
      count: records.filter((record) => record.tab === 'awaiting-receipt').length,
    },
    {
      value: 'completed',
      label: 'Completed',
      count: records.filter((record) => record.tab === 'completed').length,
    },
  ];
  const detailedFiltersActive = warehouse !== '' || supplier !== '' || manufacturer !== '';
  const filtersActive =
    tab !== 'all' || Boolean(search.trim()) || detailedFiltersActive || sort !== 'newest';
  const clearFilters = () => {
    setTab('all');
    setSearch('');
    setWarehouse('');
    setSupplier('');
    setManufacturer('');
    setSort('newest');
  };

  return (
    <section className="distributor-deliveries" aria-label="Ingredient delivery records">
      <div className="shipment-filters">
        <div className="distributor-deliveries__controls">
          <Input
            label="Search deliveries"
            type="search"
            icon={<Search size={17} />}
            placeholder="Search shipments…"
            value={search}
            onChange={setSearch}
          />
          <Btn
            variant="outline"
            size="sm"
            icon={<SlidersHorizontal size={16} />}
            aria-expanded={filtersOpen}
            aria-controls="ingredient-delivery-filters"
            onClick={() => setFiltersOpen((open) => !open)}
          >
            Filters{detailedFiltersActive ? ' •' : ''}
          </Btn>
          <label className="distributor-deliveries__sort">
            <span className="sr-only">Sort deliveries</span>
            <ArrowUpDown size={15} aria-hidden="true" />
            <select
              aria-label="Sort deliveries"
              value={sort}
              onChange={(event) => setSort(event.target.value)}
            >
              <option value="newest">Newest</option>
              <option value="oldest">Oldest</option>
              <option value="expected">Expected arrival</option>
            </select>
          </label>
        </div>
        <div className="shipment-filter-status-row">
          <StatusTabs
            label="Ingredient delivery status"
            tabs={tabs}
            value={tab}
            onChange={(next) => {
              setTab(next);
            }}
          />
          <div className="shipment-filter-clear">
            {filtersActive && (
              <Btn variant="ghost" size="sm" icon={<FilterX size={15} />} onClick={clearFilters}>
                Clear filters
              </Btn>
            )}
          </div>
        </div>
      </div>

      {filtersOpen && (
        <div id="ingredient-delivery-filters" className="distributor-deliveries__filter-panel">
          <SelectField
            label="Warehouse"
            value={warehouse}
            onChange={setWarehouse}
            options={[
              { value: '', label: 'All warehouses' },
              ...warehouses.map((value) => ({ value, label: value })),
            ]}
          />
          <SelectField
            label="Supplier"
            value={supplier}
            onChange={setSupplier}
            options={[
              { value: '', label: 'All Suppliers' },
              ...suppliers.map((value) => ({ value, label: value })),
            ]}
          />
          <SelectField
            label="Manufacturer"
            value={manufacturer}
            onChange={setManufacturer}
            options={[
              { value: '', label: 'All Manufacturers' },
              ...manufacturers.map((value) => ({ value, label: value })),
            ]}
          />
          <div className="distributor-deliveries__filter-footer">
            <strong aria-live="polite">
              {shown.length} {shown.length === 1 ? 'delivery' : 'deliveries'}
            </strong>
          </div>
        </div>
      )}

      {!filtersOpen && (
        <div className="distributor-deliveries__result-count" aria-live="polite">
          {shown.length} {shown.length === 1 ? 'delivery' : 'deliveries'}
        </div>
      )}

      <div
        className="ingredient-summary-grid distributor-deliveries__summary"
        aria-label="Ingredient delivery summary"
      >
        <InventorySummaryCard
          label="Awaiting dispatch"
          value={summary.awaitingDispatch}
          icon={<PackageCheck size={29} />}
        />
        <InventorySummaryCard
          label="In transit"
          value={summary.inTransit}
          icon={<Truck size={29} />}
        />
        <InventorySummaryCard
          label="Awaiting Manufacturer receipt"
          value={summary.awaitingReceipt}
          icon={<CalendarClock size={29} />}
        />
        <InventorySummaryCard
          label="Completed"
          value={summary.completed}
          icon={<CheckCircle2 size={29} />}
        />
      </div>

      {shown.length ? (
        <div className="distributor-deliveries__list">
          {page.some((record) => record.kind === 'waiting') && (
            <DeliveryGroup
              title="Waiting for Supplier"
              description="Approved orders awaiting confirmed delivery readback. Refresh to check their assignment."
            >
              {page
                .filter((record) => record.kind === 'waiting')
                .map((record) => (
                  <DeliveryCard
                    key={`${record.kind}:${record.id}`}
                    record={record}
                    actor={data.actor}
                    locationDisplayName={locationDisplayName}
                    onReview={() => onReviewOrder(record.id)}
                    onSecondary={() => onReviewOrder(record.id)}
                  />
                ))}
            </DeliveryGroup>
          )}
          {page.some((record) => record.kind === 'job') && (
            <DeliveryGroup
              title="Delivery jobs"
              description="Reserved stock awaiting Distributor action"
            >
              {page
                .filter((record) => record.kind === 'job')
                .map((record) => (
                  <DeliveryCard
                    key={`${record.kind}:${record.id}`}
                    record={record}
                    actor={data.actor}
                    locationDisplayName={locationDisplayName}
                    onReview={() => onReviewOrder(record.id)}
                    onSecondary={() => onRecordOrder(record.id)}
                  />
                ))}
            </DeliveryGroup>
          )}
          {page.some((record) => record.kind === 'shipment') && (
            <DeliveryGroup
              title="Shipment history"
              description="On-chain deliveries and receipt status"
            >
              {page
                .filter((record) => record.kind === 'shipment')
                .map((record) => (
                  <DeliveryCard
                    key={`${record.kind}:${record.id}`}
                    record={record}
                    actor={data.actor}
                    locationDisplayName={locationDisplayName}
                    onReview={() => onReviewShipment(record.id)}
                    onSecondary={() => onReviewShipment(record.id)}
                  />
                ))}
            </DeliveryGroup>
          )}
        </div>
      ) : records.length ? (
        <EmptyState
          icon={<Search size={36} />}
          title="No deliveries match your filters."
          sub="Clear or adjust the filters to see other ingredient deliveries."
          action={
            !filtersOpen ? (
              <Btn variant="outline" onClick={clearFilters}>
                Clear filters
              </Btn>
            ) : undefined
          }
        />
      ) : hasDirectDeliveries ? null : (
        <EmptyState
          icon={<Truck size={36} />}
          title="No ingredient deliveries yet."
          sub="Approved Supplier orders will appear here."
        />
      )}
      <PaginationBar pagination={pagination} label="Delivery pages" />
    </section>
  );
}

function DeliveryGroup({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <section className="distributor-deliveries__group" aria-label={title}>
      <header>
        <h3>{title}</h3>
        <p>{description}</p>
      </header>
      <div>{children}</div>
    </section>
  );
}

const KIND_ORDER = { job: 0, waiting: 1, shipment: 2 } as const;

const GROUP: Record<DeliveryStatus, string> = {
  attention: 'attention',
  'awaiting-release': 'attention',
  'awaiting-dispatch': 'attention',
  'in-transit': 'transit',
  'awaiting-receipt': 'receipt',
  completed: 'completed',
};

function DeliveryCard({
  record,
  actor,
  locationDisplayName,
  onReview,
  onSecondary,
}: {
  record: DeliveryRecord;
  actor: string;
  locationDisplayName?: (location?: string) => string | undefined;
  onReview: () => void;
  onSecondary: () => void;
}) {
  const job = record.kind === 'job';
  // Both are orders that have not moved yet; only a job can be dispatched.
  const pending = record.kind !== 'shipment';
  const shipment = record.shipment ?? { pickupOfferId: record.id, pickupAt: record.pickupAt };
  const origin = locationDisplayName
    ? (locationDisplayName(record.shipment?.fromLocation ?? record.order.custodyOrder?.location) ??
      (pending ? record.order.custodyOrder?.warehouseName : undefined))
    : record.warehouse;
  const destination = locationDisplayName
    ? locationDisplayName(
        record.shipment?.toLocation ?? record.order.custodyOrder?.receivingLocation,
      )
    : record.destination;
  return (
    <ShipmentCard
      shipment={shipment}
      name={record.itemName}
      reference={
        pending ? 'ORD-' + record.id.replace(/^0x/, '').slice(0, 8).toUpperCase() : record.reference
      }
      status={record.statusLabel}
      group={GROUP[record.status]}
      imagePath={record.imagePath}
      category={record.itemCategory ?? 'Ingredient'}
      quantity={record.quantity}
      unit={record.unit}
      vehicle={record.vehicle}
      origin={origin}
      destination={destination}
      actionLabel={
        job
          ? 'Record dispatch'
          : !pending && shipmentNeedsAction(shipment, actor)
            ? shipmentNextAction(shipment, actor)
            : undefined
      }
      onAction={job ? onSecondary : undefined}
      onView={onReview}
    />
  );
}

function buildDeliveryRecords(
  data: OrdersState,
  readyOrders: OrderRecord[],
  awaitingRelease: OrderRecord[],
  shipments: OrderRecord[],
  locationName: (location?: string) => string,
) {
  const jobs: DeliveryRecord[] = [...readyOrders, ...awaitingRelease].map((order) => {
    const released = !!order.custodyOrder.arranged;
    const item = catalogueItem(data, order.custodyOrder.batchId);
    const pickupAt = timestamp(order.custodyOrder.pickupAt);
    const arrangedAt = timestamp(order.custodyOrder.arrangedAt);
    const scheduled = pickupAt > Date.now() / 1_000;
    return {
      batchId: order.custodyOrder.batchId,
      batchReference: item?.batchReference ?? 'Batch reference unavailable',
      destination: locationName(order.custodyOrder.receivingLocation),
      expectedAt: timestamp(order.custodyOrder.expectedAt) || undefined,
      id: order.orderId,
      imagePath: item?.imagePath,
      itemCategory: item?.category,
      itemName: item?.name ?? 'Registered ingredient',
      kind: released ? 'job' : 'waiting',
      manufacturerName: order.buyerName ?? companyName(data, order.buyer, 'Manufacturer'),
      order,
      pickupAt: pickupAt || undefined,
      quantity: (BigInt(order.requested) - BigInt(order.custodyOrder.dispatched)).toString(),
      reference: `Order ${shortReference(order.orderId)}`,
      sortTime: pickupAt || arrangedAt || 0,
      status: released ? 'awaiting-dispatch' : 'awaiting-release',
      statusLabel: !released
        ? 'Waiting for Supplier to release'
        : scheduled
          ? 'Scheduled'
          : 'Awaiting dispatch',
      supplierName:
        order.sellerName ?? item?.sellerName ?? companyName(data, order.seller, 'Supplier'),
      tab: !released ? 'waiting' : scheduled ? 'scheduled' : 'needs-action',
      unit: order.custodyOrder.unit,
      vehicle: order.custodyOrder.vehicle,
      warehouse: order.custodyOrder.warehouseName ?? locationName(order.custodyOrder.location),
    };
  });
  const shipmentRecords: DeliveryRecord[] = shipments.map((shipment) => {
    const order = data.orders.find((candidate) => same(candidate.orderId, shipment.orderId)) ?? {};
    const item = catalogueItem(data, shipment.batchId);
    const { received: complete, partial: awaitingReceipt, exception } = shipmentProgress(shipment);
    const status: DeliveryStatus = exception
      ? 'attention'
      : complete
        ? 'completed'
        : awaitingReceipt
          ? 'awaiting-receipt'
          : 'in-transit';
    return {
      batchId: shipment.batchId,
      batchReference: item?.batchReference ?? 'Batch reference unavailable',
      destination: locationName(shipment.toLocation),
      expectedAt: Number(shipment.expectedAt) || undefined,
      id: shipment.shipmentId,
      imagePath: item?.imagePath,
      itemCategory: item?.category,
      itemName: shipment.itemName ?? item?.name ?? 'Registered ingredient',
      kind: 'shipment',
      manufacturerName:
        order.buyerName ??
        shipment.recipientName ??
        companyName(data, shipment.recipient, 'Manufacturer'),
      order,
      pickupAt: Number(shipment.dispatchedAt) || undefined,
      quantity: String(shipment.quantity),
      reference: `SHP-${String(shipment.shipmentId).slice(2, 10).toUpperCase()}`,
      shipment,
      sortTime: Number(shipment.dispatchedAt ?? shipment.recordedAt ?? 0),
      status,
      statusLabel:
        exception ??
        (status === 'completed'
          ? 'Completed'
          : status === 'awaiting-receipt'
            ? 'Awaiting Manufacturer receipt'
            : 'In transit'),
      supplierName:
        order.sellerName ??
        item?.sellerName ??
        companyName(data, order.seller, 'Registered Supplier'),
      tab: status === 'attention' ? 'needs-action' : status,
      unit: String(shipment.unit),
      vehicle: shipment.vehicle,
      warehouse: locationName(shipment.fromLocation),
    };
  });
  return [...jobs, ...shipmentRecords];
}

function catalogueItem(data: OrdersState, batchId?: string) {
  return data.catalogue.find((item) =>
    item.batches?.some((candidate: string) => same(candidate, batchId)),
  );
}

function companyName(data: OrdersState, wallet: string | undefined, fallback: string) {
  const company =
    data.companies?.find((company) => same(company.wallet, wallet))?.companyName ??
    data.distributors?.find((company) => same(company.wallet, wallet))?.companyName;
  if (company) return company;
  const shipment = data.logistics?.shipments.find(
    (row) =>
      (same(row.sender, wallet) && row.senderName) ||
      (same(row.recipient, wallet) && row.recipientName),
  );
  return shipment
    ? same(shipment.sender, wallet)
      ? shipment.senderName
      : shipment.recipientName
    : fallback;
}

function same(left?: string, right?: string) {
  return !!left && !!right && left.toLowerCase() === right.toLowerCase();
}

function unique(values: string[]) {
  return [...new Set(values.filter(Boolean))].sort((left, right) => left.localeCompare(right));
}

function timestamp(value: unknown) {
  if (typeof value === 'string' && !/^\d+$/.test(value)) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1_000) : 0;
  }
  return Number(value) || 0;
}

function shortReference(value: string) {
  return value ? `${value.slice(0, 10)}…${value.slice(-6)}` : 'Unavailable';
}
