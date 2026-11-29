import { useListState } from '../../components/ui/ListNavigation';
import { ShipmentCard, ShipmentCardSkeleton } from './ShipmentCard';
import { ListToolbar, ListResultCount, ListToolbarLoading } from '../workspaces/shared/ui/ListPage';
import { shipmentNeedsAction, shipmentNextAction } from './delivery-state';
import { useMemo } from 'react';
import { Package, Search } from 'lucide-react';
import { PaginationBar, usePagination } from '../../components/ui/PaginatedTable';

import { EmptyState, Input, SelectField, StatusTabs } from '../workspaces/shared/ui';
import type { OrderRecord } from './orders.api';
import '../../components/ui/loading.css';

export function ShipmentListLoading() {
  return (
    <div
      className="shipment-card-list"
      role="status"
      aria-label="Loading shipments"
      aria-busy="true"
    >
      <span className="sr-only">Loading shipments</span>
      <ListToolbarLoading />
      {Array.from({ length: 3 }, (_, index) => (
        <ShipmentCardSkeleton key={index} />
      ))}
    </div>
  );
}

type ShipmentFilter =
  'all' | 'attention' | 'pickup' | 'transit' | 'receipt' | 'completed' | 'closed';
type ShipmentSort = 'newest' | 'arrival' | 'item';

export function ShipmentList({
  shipments,
  actor,
  catalogue,
  locationName,
  locationDisplayName,
  statusLabel,
  onOpen,
}: {
  shipments: OrderRecord[];
  actor?: string;
  catalogue: OrderRecord[];
  locationName: (id?: string) => string;
  locationDisplayName?: (id?: string) => string | undefined;
  statusLabel: (shipment: OrderRecord) => string;
  onOpen: (shipmentId: string) => void;
}) {
  const [search, setSearch] = useListState('ShipmentList.search', '');
  const [filter, setFilter] = useListState<ShipmentFilter>('ShipmentList.filter', 'all');
  const [sort, setSort] = useListState<ShipmentSort>('ShipmentList.sort', 'newest');
  const counts = useMemo(
    () => ({
      attention: shipments.filter((entry) =>
        actor
          ? shipmentNeedsAction(entry, actor)
          : shipmentGroup(entry, statusLabel(entry)) === 'attention',
      ).length,
      pickup: shipments.filter((entry) => shipmentGroup(entry, statusLabel(entry)) === 'pickup')
        .length,
      transit: shipments.filter((entry) => shipmentGroup(entry, statusLabel(entry)) === 'transit')
        .length,
      receipt: shipments.filter((entry) => shipmentGroup(entry, statusLabel(entry)) === 'receipt')
        .length,
      completed: shipments.filter(
        (entry) => shipmentGroup(entry, statusLabel(entry)) === 'completed',
      ).length,
      closed: shipments.filter((entry) => shipmentGroup(entry, statusLabel(entry)) === 'closed')
        .length,
    }),
    [shipments, statusLabel, actor],
  );
  const visible = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    return shipments
      .filter(
        (entry) =>
          filter === 'all' ||
          (filter === 'attention' && actor
            ? shipmentNeedsAction(entry, actor)
            : shipmentGroup(entry, statusLabel(entry)) === filter),
      )
      .filter((entry) => {
        const item = catalogueItem(catalogue, entry.batchId);
        return (
          !query ||
          [
            item?.name,
            item?.batchReference,
            entry.itemName,
            entry.senderName,
            entry.recipientName,
            entry.vehicle,
            locationName(entry.fromLocation),
            locationName(entry.toLocation),
            entry.shipmentId,
          ]
            .filter(Boolean)
            .some((value) => String(value).toLocaleLowerCase().includes(query))
        );
      })
      .sort((left, right) => compareShipments(left, right, sort, catalogue));
  }, [catalogue, filter, locationName, search, shipments, sort, statusLabel, actor]);
  const pagination = usePagination(
    visible.map((entry) => entry.shipmentId),
    [search, filter, sort],
    undefined,
    'shipments-pagination',
  );
  const page = visible.slice(pagination.start, pagination.end);

  return (
    <section className="shipment-list" aria-label="Shipment records">
      <ListToolbar
        label="Shipment filters"
        search={
          <Input
            label="Search shipments"
            icon={<Search size={17} />}
            type="search"
            value={search}
            onChange={setSearch}
            placeholder="Search shipments…"
          />
        }
        sort={
          <SelectField
            label="Sort"
            value={sort}
            onChange={(value) => setSort(value as ShipmentSort)}
            options={[
              { value: 'newest', label: 'Newest dispatch' },
              { value: 'arrival', label: 'Expected arrival' },
              { value: 'item', label: 'Item name' },
            ]}
          />
        }
        filters={
          <StatusTabs
            label="Filter shipments by status"
            value={filter}
            onChange={setFilter}
            tabs={[
              { value: 'all', label: 'All', count: shipments.length },
              { value: 'attention', label: 'Needs action', count: counts.attention },
              { value: 'pickup', label: 'Waiting for pickup', count: counts.pickup },
              { value: 'transit', label: 'In transit', count: counts.transit },
              { value: 'receipt', label: 'Awaiting receipt', count: counts.receipt },
              { value: 'completed', label: 'Completed', count: counts.completed },
              ...(counts.closed || filter === 'closed'
                ? [{ value: 'closed' as const, label: 'Closed', count: counts.closed }]
                : []),
            ]}
          />
        }
        clear={!!search || filter !== 'all' || sort !== 'newest'}
        onClear={() => {
          setSearch('');
          setFilter('all');
          setSort('newest');
        }}
      />
      <ListResultCount count={visible.length} singular="shipment" plural="shipments" />
      {!shipments.length ? (
        <EmptyState
          icon={<Package size={38} />}
          title="No shipments yet"
          sub="Confirmed shipments involving your company will appear here."
        />
      ) : !visible.length ? (
        <EmptyState
          icon={<Search size={36} />}
          title="No shipments match these filters"
          sub="Change the search or status filter to see other shipment records."
        />
      ) : (
        <>
          <div className="shipment-card-list">
            {page.map((entry) => {
              const item = catalogueItem(catalogue, entry.batchId);
              const state = statusLabel(entry);
              const group = shipmentGroup(entry, state);
              return (
                <ShipmentCard
                  key={entry.shipmentId}
                  shipment={entry}
                  name={nameFor(entry, item)}
                  reference={`${entry.workflowOrderId ? 'ORD' : 'SHP'}-${String(entry.shipmentId).replace(/^0x/, '').slice(0, 8).toUpperCase()}`}
                  status={state}
                  group={group}
                  imagePath={item?.imagePath}
                  category={item?.category ?? entry.kind}
                  quantity={entry.quantity}
                  unit={entry.unit}
                  vehicle={entry.vehicle}
                  origin={(locationDisplayName ?? locationName)(entry.fromLocation)}
                  destination={(locationDisplayName ?? locationName)(entry.toLocation)}
                  actionLabel={
                    actor && shipmentNeedsAction(entry, actor)
                      ? shipmentNextAction(entry, actor)
                      : undefined
                  }
                  onView={() => onOpen(entry.shipmentId)}
                />
              );
            })}
          </div>
        </>
      )}
      <PaginationBar pagination={pagination} label="Shipment pages" />
    </section>
  );
}

function nameFor(entry: OrderRecord, item?: OrderRecord) {
  return entry.itemName ?? item?.name ?? 'Registered shipment item';
}

function catalogueItem(catalogue: OrderRecord[], batchId?: string) {
  return catalogue.find((entry) =>
    entry.batches?.some((batch: string) => batch.toLowerCase() === batchId?.toLowerCase()),
  );
}

function shipmentGroup(entry: OrderRecord, label: string): Exclude<ShipmentFilter, 'all'> {
  const value = label.toLocaleLowerCase();
  if (/waiting for pickup/.test(value)) return 'pickup';
  if (/rejected|discrepancy|review|action|awaiting.*accept|awaiting.*dispatch/.test(value))
    return 'attention';
  if (/awaiting.*receipt|arrived|partially/.test(value)) return 'receipt';
  if (/returned|cancelled|closed/.test(value)) return 'closed';
  if (/received|completed/.test(value)) return 'completed';
  if (Number(entry.status) === 1 || /transit|dispatched|sent/.test(value)) return 'transit';
  return 'attention';
}

function compareShipments(
  left: OrderRecord,
  right: OrderRecord,
  sort: ShipmentSort,
  catalogue: OrderRecord[],
) {
  if (sort === 'arrival') return Number(left.expectedAt ?? 0) - Number(right.expectedAt ?? 0);
  if (sort === 'item') {
    const leftName = left.itemName ?? catalogueItem(catalogue, left.batchId)?.name ?? '';
    const rightName = right.itemName ?? catalogueItem(catalogue, right.batchId)?.name ?? '';
    return String(leftName).localeCompare(String(rightName));
  }
  return (
    Number(right.dispatchedAt ?? right.createdAt ?? 0) -
    Number(left.dispatchedAt ?? left.createdAt ?? 0)
  );
}
