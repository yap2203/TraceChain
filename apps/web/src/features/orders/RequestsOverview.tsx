import { useListState } from '../../components/ui/ListNavigation';
import { PaginationBar, usePagination } from '../../components/ui/PaginatedTable';
import { ListToolbar, ListResultCount } from '../workspaces/shared/ui/ListPage';
import { requestDisplayStatus as requestStatus } from './delivery-state';
export { requestDisplayStatus as requestStatus } from './delivery-state';
import { LoadingIndicator } from '../../components/ui/LoadingIndicator';
import { Search } from 'lucide-react';
import { useEffect, useMemo, useRef } from 'react';
import {
  Badge,
  Btn,
  Card,
  EmptyState,
  Input,
  openCardOnClick,
  SelectField,
  StatusTabs,
  Table,
  TD,
  TR,
  TechnicalDetails,
} from '../workspaces/shared/ui';
import { CatalogueImage, CompanyAvatar } from './CatalogueMedia';
import type { OrderRecord, OrdersState, OrderListOptions } from './orders.api';
import { ProductCredentialRowBadge } from './ProductCredentialPanel';
import { orderSellerWording } from './order-wording';

type RequestGroup = 'attention' | 'evidence' | 'approved' | 'closed';
type RequestFilter = 'all' | RequestGroup;
type RequestSort = 'newest' | 'oldest' | 'deadline' | 'updated';

export function RequestsOverview({
  actor,
  catalogue,
  orders,
  role,
  onView,
  pagination,
  options,
  onQueryChange,
  direction,
  pending = false,
  recordAvailable = false,
}: {
  actor: string;
  catalogue: OrderRecord[];
  orders: OrderRecord[];
  role: string;
  onView: (orderId: string) => void;
  pagination?: OrdersState['pagination'];
  options?: OrderListOptions;
  onQueryChange?: (query: OrderListOptions) => void;
  direction?: 'received' | 'sent';
  pending?: boolean;
  recordAvailable?: boolean;
}) {
  const responding = direction
    ? direction === 'received'
    : role === 'supplier' || orders.some((entry) => same(entry.seller, actor));
  const supplierView = role === 'supplier';
  const sellerColumns = new Set(
    orders.map(
      (entry) =>
        orderSellerWording(
          entry,
          catalogue.find((item) => item.itemId === entry.itemId),
        ).company,
    ),
  );
  const counterpartyColumn = responding
    ? 'Requesting company'
    : sellerColumns.size === 1
      ? [...sellerColumns][0]
      : 'Selling company';
  const [search, setSearchText] = useListState('RequestsOverview.search', options?.search ?? '');
  const [status, setStatusValue] = useListState(
    'RequestsOverview.status',
    options?.status ?? 'all',
  );
  const [sort, setSortValue] = useListState<RequestSort>(
    'RequestsOverview.sort',
    options?.sort ?? 'newest',
  );
  const queryCallback = useRef(onQueryChange);
  queryCallback.current = onQueryChange;
  useEffect(() => {
    if (!pagination || search === (options?.search ?? '')) return;
    const timer = setTimeout(() => queryCallback.current?.({ search, page: 1 }), 300);
    return () => clearTimeout(timer);
  }, [search, options?.search, Boolean(pagination)]);
  const setSearch = (value: string) => setSearchText(value);
  const setStatus = (value: string) => {
    setStatusValue(value);
    if (pagination) onQueryChange?.({ status: value, page: 1 });
  };
  const setSort = (value: RequestSort) => {
    setSortValue(value);
    if (pagination) onQueryChange?.({ sort: value, page: 1 });
  };
  const summaries = useMemo(
    () => ({
      attention: orders.filter((entry) => requestStatus(entry, actor).group === 'attention').length,
      evidence: orders.filter((entry) => requestStatus(entry, actor).group === 'evidence').length,
      approved: orders.filter((entry) => requestStatus(entry, actor).group === 'approved').length,
      closed: orders.filter((entry) => requestStatus(entry, actor).group === 'closed').length,
    }),
    [orders, actor],
  );
  const records = useMemo(() => {
    if (pagination) return orders;
    const query = search.trim().toLocaleLowerCase();
    return orders
      .filter((entry) => {
        const item = catalogue.find((candidate) => candidate.itemId === entry.itemId);
        const state = requestStatus(entry, actor);
        const matchesStatus =
          status === 'all' || status === state.group || (!supplierView && status === state.key);
        return (
          matchesStatus &&
          (!query ||
            [item?.name, item?.batchReference, entry.sellerName, entry.buyerName, entry.orderId]
              .filter(Boolean)
              .some((value) => String(value).toLocaleLowerCase().includes(query)))
        );
      })
      .sort((left, right) => compareRequests(left, right, sort));
  }, [catalogue, orders, search, sort, status, supplierView, pagination, actor]);
  const total = pagination?.total ?? records.length;
  const summaryCount = (group: string, fallback: number) =>
    pending ? undefined : (pagination?.counts[group] ?? fallback);
  const localPagination = usePagination(
    records.map((entry) => entry.orderId),
    [search, status, sort],
    direction,
    'requests-pagination',
  );
  const displayedRecords = pagination
    ? records
    : records.slice(localPagination.start, localPagination.end);
  const pager = (
    <PaginationBar
      label="Order pages"
      pagination={
        pagination
          ? {
              ...pagination,
              setPage: (page) => onQueryChange?.({ page }),
              setPageSize: (pageSize) => onQueryChange?.({ pageSize, page: 1 }),
            }
          : localPagination
      }
    />
  );
  useEffect(() => {
    if (!pagination || pending) return;
    const lastPage = Math.max(1, Math.ceil(pagination.total / pagination.pageSize));
    if (pagination.page > lastPage) onQueryChange?.({ page: lastPage });
  }, [pagination?.page, pagination?.pageSize, pagination?.total, onQueryChange, pending]);

  const toolbar = (
    <>
      <ListToolbar
        label="Order filters"
        search={
          <Input
            label="Search requests"
            type="search"
            icon={<Search size={17} />}
            value={search}
            onChange={setSearch}
            placeholder="Search orders…"
          />
        }
        sort={
          <SelectField
            label="Sort"
            value={sort}
            onChange={(value) => setSort(value as RequestSort)}
            options={[
              { value: 'newest', label: 'Newest request' },
              { value: 'oldest', label: 'Oldest request' },
              { value: 'deadline', label: 'Deadline soonest' },
              { value: 'updated', label: 'Recently updated' },
            ]}
          />
        }
        filters={
          <StatusTabs
            label="Filter requests by status"
            value={status as RequestFilter}
            onChange={setStatus}
            tabs={[
              {
                value: 'all',
                label: supplierView ? 'All requests' : 'All',
                count: summaryCount('all', orders.length),
              },
              {
                value: 'attention',
                label: supplierView
                  ? 'Needs review'
                  : responding
                    ? 'Needs action'
                    : 'Awaiting response',
                count: summaryCount('attention', summaries.attention),
              },
              {
                value: 'evidence',
                label: supplierView ? 'Waiting for company evidence' : 'Evidence',
                count: summaryCount('evidence', summaries.evidence),
              },
              {
                value: 'approved',
                label: 'Approved',
                count: summaryCount('approved', summaries.approved),
              },
              {
                value: 'closed',
                label: supplierView ? 'Rejected or closed' : 'Closed',
                count: summaryCount('closed', summaries.closed),
              },
            ]}
          />
        }
        clear={!!search || status !== 'all' || sort !== 'newest'}
        onClear={() => {
          setSearch('');
          setStatus('all');
          setSort('newest');
        }}
      />
      <ListResultCount count={pending ? undefined : total} />
    </>
  );

  if (supplierView)
    return (
      <section className="requests-overview supplier-request-inbox" aria-label="Quantity requests">
        {toolbar}

        {!records.length && pending ? (
          <RequestsLoading />
        ) : !records.length ? (
          <EmptyState
            icon={<Search size={44} />}
            title={
              !recordAvailable && !orders.length && (!pagination || pagination.counts.all === 0)
                ? supplierView
                  ? 'No incoming requests'
                  : 'No requests yet'
                : 'No requests match these filters'
            }
            sub="Change the search or selected status to see other requests."
          />
        ) : (
          <div className="supplier-requests-list" aria-label="Responsive request list">
            {displayedRecords.map((entry) => (
              <SupplierRequestCard
                key={entry.orderId}
                entry={entry}
                item={catalogue.find((candidate) => candidate.itemId === entry.itemId)}
                onView={onView}
              />
            ))}
          </div>
        )}
        {!pending && pager}
      </section>
    );

  return (
    <section className="requests-overview" aria-label="Requests">
      {toolbar}
      {!records.length && pending ? (
        <RequestsLoading />
      ) : !records.length ? (
        <EmptyState
          icon={<Search size={44} />}
          title={
            !recordAvailable && !orders.length && (!pagination || pagination.counts.all === 0)
              ? 'No requests yet'
              : 'No requests match these filters'
          }
          sub="Change the search or status filter to see other requests."
        />
      ) : (
        <>
          <div className="requests-desktop">
            <Table
              paginate={false}
              headers={['Item', counterpartyColumn, 'Quantity', 'Status', 'Next action', '']}
            >
              {displayedRecords.map((entry) => {
                const item = catalogue.find((candidate) => candidate.itemId === entry.itemId);
                const state = requestStatus(entry, actor, item);
                return (
                  <TR key={entry.orderId} onClick={() => onView(entry.orderId)}>
                    <TD bold>
                      {item?.name ?? 'Item name unavailable'}
                      <small className="block text-ws-text2">
                        ORD-{String(entry.orderId).replace(/^0x/, '').slice(0, 8).toUpperCase()}
                      </small>
                    </TD>
                    <TD>
                      <span className="workspace-company-cell">
                        <CompanyAvatar
                          name={counterpartyName(entry, actor)}
                          logoPath={counterpartyLogoPath(entry, actor)}
                          size="sm"
                        />
                        {counterpartyName(entry, actor)}
                      </span>
                    </TD>
                    <TD>
                      {entry.requested} {item?.unit ?? ''}
                    </TD>
                    <TD>
                      <Badge label={state.label} variant={state.variant} />{' '}
                      <ProductCredentialRowBadge
                        status={(entry.productCredential ?? entry.ingredientCredential)?.status}
                      />
                    </TD>
                    <TD>{nextAction(entry, actor, item)}</TD>
                    <TD>
                      <Btn
                        size="xs"
                        variant="outline"
                        onClick={(event) => {
                          event.stopPropagation(); // the row opens it too
                          onView(entry.orderId);
                        }}
                      >
                        View details
                      </Btn>
                    </TD>
                  </TR>
                );
              })}
            </Table>
          </div>
          <div className="requests-mobile">
            {displayedRecords.map((entry) => {
              const item = catalogue.find((candidate) => candidate.itemId === entry.itemId);
              const state = requestStatus(entry, actor, item);
              return (
                <Card key={entry.orderId} onClick={openCardOnClick(() => onView(entry.orderId))}>
                  <div className="requests-mobile__image">
                    <CatalogueImage
                      path={item?.imagePath}
                      category={item?.category}
                      alt={`${item?.name ?? 'Requested item'} image`}
                    />
                  </div>
                  <div className="requests-mobile__title">
                    <h4>{item?.name ?? 'Item name unavailable'}</h4>
                    <Badge label={state.label} variant={state.variant} />
                    <ProductCredentialRowBadge
                      status={(entry.productCredential ?? entry.ingredientCredential)?.status}
                    />
                  </div>
                  <p className="workspace-company-cell">
                    <CompanyAvatar
                      name={counterpartyName(entry, actor)}
                      logoPath={counterpartyLogoPath(entry, actor)}
                      size="sm"
                    />
                    {counterpartyName(entry, actor)}
                  </p>
                  <p>
                    <strong>
                      {entry.requested} {item?.unit ?? ''}
                    </strong>{' '}
                    · {nextAction(entry, actor, item)}
                  </p>
                  <Btn size="sm" variant="outline" onClick={() => onView(entry.orderId)}>
                    View details
                  </Btn>
                  <TechnicalDetails fields={[{ label: 'Request ID', value: entry.orderId }]} />
                </Card>
              );
            })}
          </div>
        </>
      )}
      {!pending && pager}
    </section>
  );
}

export function RequestsLoading() {
  return (
    <div className="requests-loading">
      <LoadingIndicator embedded layout="table" columns={6} label="Loading requests" />
    </div>
  );
}

function SupplierRequestCard({
  entry,
  item,
  onView,
}: {
  entry: OrderRecord;
  item?: OrderRecord;
  onView: (orderId: string) => void;
}) {
  const state = requestStatus(entry, entry.seller, item);
  const manufacturer = entry.buyerName ?? 'Company name unavailable';
  return (
    // The card click is a pointer shortcut; "View details" stays the keyboard path.
    <Card padding="20px" onClick={openCardOnClick(() => onView(entry.orderId))}>
      <article className="supplier-request-row supplier-request-card">
        <CatalogueImage
          path={item?.imagePath}
          alt={`${item?.name ?? 'Ingredient'} catalogue image`}
          category={item?.category}
        />
        <div className="supplier-request-item-info">
          <div className="supplier-request-item-copy">
            <h4>{item?.name ?? 'Item name unavailable'}</h4>
            <small>ORD-{String(entry.orderId).replace(/^0x/, '').slice(0, 8).toUpperCase()}</small>
            <span>Batch reference: {item?.batchReference || 'Not disclosed'}</span>
          </div>
          <div className="supplier-request-company">
            <CompanyAvatar name={manufacturer} logoPath={entry.buyerLogoPath} size="lg" />
            <div>
              <span>Manufacturer</span>
              <strong>{manufacturer}</strong>
            </div>
          </div>
        </div>
        <dl className="supplier-request-facts">
          <div>
            <dt>Requested quantity</dt>
            <dd>
              {entry.requested} {item?.unit ?? ''}
            </dd>
          </div>
          <div>
            <dt>Submitted</dt>
            <dd>{dateTime(entry.createdAt ?? entry.requestedAt)}</dd>
          </div>
          <div>
            <dt>Response deadline</dt>
            <dd>{dateTime(entry.expiresAt)}</dd>
          </div>
        </dl>
        <div className="supplier-request-state">
          <Badge label={state.label} variant={state.variant} />
          <ProductCredentialRowBadge status={entry.ingredientCredential?.status} />
          <p>{nextAction(entry, entry.seller, item)}</p>
          <strong className={deadlineClass(entry.expiresAt)}>
            {deadlineText(entry.expiresAt)}
          </strong>
          <div className="supplier-request-action action-row">
            <Btn variant="outline" onClick={() => onView(entry.orderId)}>
              View details
            </Btn>
          </div>
        </div>
      </article>
    </Card>
  );
}

export function companyEvidenceStatus(order: OrderRecord, item?: OrderRecord) {
  if (
    hasValue(order.identityCredentialHash) &&
    Number(order.identityValidUntil) > Date.now() / 1000
  )
    return 'Company evidence verified and recorded';
  if (hasValue(order.identityChallenge))
    return `Waiting for ${orderSellerWording(order, item).buyerRole} proof`;
  return 'Not requested';
}

export function nextAction(order: OrderRecord, actor: string, item?: OrderRecord) {
  const wording = orderSellerWording(order, item);
  if (order.productDelivery) {
    const stage = Number(order.productDelivery.stage);
    if (stage === 2)
      return same(actor, order.productDelivery.distributor)
        ? 'Review delivery request'
        : 'Waiting for Distributor';
    if (stage === 3)
      return same(actor, order.productDelivery.distributor)
        ? Number(order.productDelivery.mode) === 1
          ? 'Confirm pickup'
          : 'Record dispatch'
        : 'Waiting for Distributor';
    if (stage === 4)
      return same(actor, order.buyer)
        ? 'Confirm receipt'
        : 'Waiting for Retailer to confirm receipt';
    if (stage === 5) return 'No action required';
    if (stage === 6)
      return 'Delivery closed. Release any expired reservation before reusing that stock.';
  }
  const state = requestStatus(order, actor, item);
  if (order.delivery && !order.custodyOrder && state.group === 'approved') {
    const stage = Number(order.delivery.stage);
    if (stage === 1)
      return same(actor, order.seller)
        ? 'Arrange delivery'
        : `${wording.waiting} to arrange delivery`;
    if (stage === 2)
      return same(actor, order.delivery.distributor)
        ? 'Review delivery request'
        : 'Waiting for Distributor';
    if (stage === 3)
      return same(actor, order.delivery.distributor) ? 'Confirm pickup' : 'Waiting for Distributor';
    if (stage === 4)
      return same(actor, order.buyer)
        ? 'Confirm receipt'
        : 'Waiting for Manufacturer to confirm receipt';
  }
  if (order.custodyOrder && state.group === 'approved') {
    if (!order.custodyOrder.arranged)
      return same(actor, order.seller)
        ? 'Release delivery to Distributor'
        : `${wording.waiting} to release delivery`;
    if (same(actor, order.buyer))
      return BigInt(order.custodyOrder.dispatched ?? '0') >
        BigInt(order.custodyOrder.received ?? '0')
        ? 'Confirm receipt in Shipments'
        : `Waiting for ${order.custodyOrder.distributorName ?? order.delivery?.distributorName ?? 'Distributor'} to dispatch`;
    if (same(actor, order.custodyOrder.distributor)) return 'Record dispatch in Shipments';
    return 'Waiting for Distributor to dispatch';
  }
  if (state.group === 'evidence')
    return same(actor, order.buyer) ? 'Share company evidence' : 'Waiting for company evidence';
  if (state.group === 'approved' && (order.productDelivery || wording.kind === 'product'))
    return same(actor, order.seller)
      ? 'Arrange delivery'
      : 'Waiting for Manufacturer to arrange delivery';
  if (state.group === 'approved') return 'Decision recorded. Coordinate any next steps separately.';
  if (state.group === 'closed') return 'No action required.';
  if (same(actor, order.seller) && hasValue(order.identityCredentialHash))
    return 'Review evidence and decide';
  return same(order.seller, actor) ? 'Review request' : state.label;
}

function compareRequests(left: OrderRecord, right: OrderRecord, sort: RequestSort) {
  const createdLeft = numericTime(left.createdAt ?? left.requestedAt);
  const createdRight = numericTime(right.createdAt ?? right.requestedAt);
  if (sort === 'oldest') return createdLeft - createdRight;
  if (sort === 'deadline') return numericTime(left.expiresAt) - numericTime(right.expiresAt);
  if (sort === 'updated')
    return (
      numericTime(right.updatedAt ?? right.decision?.recordedAt ?? right.createdAt) -
      numericTime(left.updatedAt ?? left.decision?.recordedAt ?? left.createdAt)
    );
  return createdRight - createdLeft;
}

function dateTime(value: string | number | undefined) {
  return Number(value) ? new Date(Number(value) * 1000).toLocaleString() : 'Not recorded';
}

function numericTime(value: string | number | undefined) {
  const time = Number(value);
  return Number.isFinite(time) ? time : 0;
}

function deadlineText(value: string | number | undefined) {
  const deadline = numericTime(value);
  if (!deadline) return 'Deadline not recorded';
  const remaining = deadline - Date.now() / 1000;
  if (remaining <= 0) return 'Deadline passed';
  if (remaining <= 48 * 60 * 60) return 'Due within 48 hours';
  return 'Response window open';
}

function deadlineClass(value: string | number | undefined) {
  const remaining = numericTime(value) - Date.now() / 1000;
  return remaining <= 0
    ? 'request-deadline request-deadline--overdue'
    : remaining <= 48 * 60 * 60
      ? 'request-deadline request-deadline--soon'
      : 'request-deadline';
}

function hasValue(value: unknown) {
  return typeof value === 'string' && !!value && !/^0x0+$/.test(value);
}

function same(left: string, right: string) {
  return left?.toLowerCase() === right?.toLowerCase();
}

function counterpartyName(order: OrderRecord, actor: string) {
  return same(order.seller, actor)
    ? (order.buyerName ?? 'Company name unavailable')
    : (order.sellerName ?? 'Company name unavailable');
}

function counterpartyLogoPath(order: OrderRecord, actor: string) {
  return same(order.seller, actor) ? order.buyerLogoPath : order.sellerLogoPath;
}
