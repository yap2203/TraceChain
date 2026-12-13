import { useListState, useRecordId } from '../../../../components/ui/ListNavigation';
import { ListPageHeader, ListToolbar, ListToolbarLoading } from '../../shared/ui/ListPage';
import { ReadModelStatus } from '../../../orders/ReadModelStatus';
import { LoadingIndicator } from '../../../../components/ui/LoadingIndicator';
import { BackNavigation } from '../../../../components/ui/BackNavigation';
import { PaginationBar, usePagination } from '../../../../components/ui/PaginatedTable';
import './ingredients.css';
import { credentialStatusBadge } from '../../shared/credential-status';
import { hasPresentationValue } from '../../shared/operational-format';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { workspacePath } from '../../workspace-paths';
import {
  Archive,
  ArrowRightLeft,
  Boxes,
  CalendarClock,
  FileText,
  ImagePlus,
  PackageCheck,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Upload,
} from 'lucide-react';

import { SupplierStockSummary } from '../../../orders/SupplierStockSummary';
import type { SupplierStock } from '../../../orders/orders.api';
import { CatalogueImage } from '../../../orders/CatalogueMedia';
import {
  getOrders,
  getSupplierInventoryBatch,
  imageFilePayload,
  prepareOrder,
  uploadIngredientCatalogueImage,
  type OrderRecord,
  type OrdersState,
} from '../../../orders/orders.api';
import { submitProductionTransaction } from '../../../production-flow/production-flow.transaction';
import { authRequestScope } from '../../../auth/auth-request-scope';
import {
  Alert,
  Badge,
  Btn,
  EmptyState,
  Input,
  Textarea,
  InventoryFact as Fact,
  InventorySummaryCard,
  InventorySkeleton,
  InventoryViewToggle,
  openCardOnClick,
  Modal,
  SelectField,
  TechnicalDetails,
} from '../../shared/ui';

type BatchStatus = 'active' | 'suspended' | 'recalled' | 'expired' | 'archived';
type IngredientView = 'list' | 'grid';

const INGREDIENT_VIEW_STORAGE_KEY = 'tracechain:supplier-ingredient-view';

/** Confirmed single-batch reads that a list answer may still trail. */
type NewerBatches = Map<string, { earlier: Set<string>; single: OrdersState }>;

type InventoryItem = OrderRecord & {
  active: boolean;
  batch: OrderRecord;
  batchId: string;
  inventoryStatus: BatchStatus;
  itemId: string;
};

export function IngredientBatches({
  onNew,
  openBatchId,
  onOpened,
}: {
  onNew: () => void;
  /** Batch to open once it appears, e.g. right after registration. */
  openBatchId?: string;
  onOpened?: () => void;
}) {
  const [view, setView] = useListState<IngredientView>(
    'IngredientBatchesPage.view',
    readIngredientView,
  );
  const [data, setData] = useState<OrdersState>();
  // Until the list answers, `data` may hold only the batch being opened.
  const [listLoaded, setListLoaded] = useState(false);
  const [lookedUp, setLookedUp] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [imageError, setImageError] = useState('');
  const [search, setSearch] = useListState('IngredientBatchesPage.search', '');
  const [category, setCategory] = useListState('IngredientBatchesPage.category', 'all');
  const [status, setStatus] = useListState<'all' | BatchStatus>(
    'IngredientBatchesPage.status',
    'all',
  );
  const [sort, setSort] = useListState('IngredientBatchesPage.sort', 'newest');
  const [selectedId, setSelectedId] = useRecordId('batchId');
  const setSelected = (item?: InventoryItem) => setSelectedId(item?.batchId ?? '');
  const [editing, setEditing] = useState<InventoryItem>();
  const [archiving, setArchiving] = useState<InventoryItem>();
  const [imageFile, setImageFile] = useState<File>();
  const [form, setForm] = useState({
    name: '',
    category: '',
    description: '',
    price: '',
    priceBasis: '',
    currency: 'MYR',
  });

  const loadGeneration = useRef(0);
  const newerBatches = useRef<NewerBatches>(new Map());
  const load = useCallback(async (withLoading = false) => {
    const generation = ++loadGeneration.current;
    if (withLoading) setLoading(true);
    setError('');
    try {
      const result = await getOrders('supplier-inventory');
      if (generation === loadGeneration.current) {
        setData(keepNewerBatches(result, newerBatches.current));
        setListLoaded(true);
      }
    } catch (cause) {
      if (generation !== loadGeneration.current) return;
      setError(message(cause, 'The ingredient batch service is unavailable.'));
    } finally {
      if (generation === loadGeneration.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      loadGeneration.current++;
    };
  }, [load]);

  const items = useMemo(
    () =>
      (data?.catalogue ?? [])
        .flatMap((item) =>
          item.batches.map((batchId: string) => {
            const summary = item.batchSummaries?.[batchId] ?? item;
            const batch =
              item.batchDetails?.find((entry: OrderRecord) => entry.batchId === batchId) ?? {};
            const merged = {
              ...item,
              ...summary,
              itemId: `${item.itemId}:${batchId}`,
              batchId,
              batches: [batchId],
              batchDetails: Object.keys(batch).length ? [batch] : [],
              batch,
            } as InventoryItem;
            merged.inventoryStatus = inventoryStatus(merged);
            merged.active = merged.inventoryStatus === 'active';
            return merged;
          }),
        )
        .filter(
          (item) =>
            Number(item.kind) === 1 && item.seller?.toLowerCase() === data?.actor.toLowerCase(),
        ),
    [data],
  );

  // A batch the list does not have yet, e.g. just registered, is read on its own.
  const wantedId = (openBatchId || selectedId || '').toLowerCase();
  const wantedListed = items.some((item) => item.batchId.toLowerCase() === wantedId);
  useEffect(() => {
    if (!wantedId || wantedListed) return;
    let active = true;
    const ownerScope = authRequestScope();
    void getSupplierInventoryBatch(wantedId, AbortSignal.timeout(60_000))
      .then((single) => {
        const found = single.catalogue.flatMap((item) => item.batches as string[]);
        const batchId = found.find((id) => id.toLowerCase() === wantedId);
        if (!active || !batchId || ownerScope !== authRequestScope()) return;
        newerBatches.current.set(batchId, { earlier: new Set([rowMarker()]), single });
        setData((current) => (current ? keepNewerBatches(current, newerBatches.current) : single));
      })
      .catch((cause: { code?: string }) => {
        // An unknown batch ends at the not-found state; a failed read just leaves it to the list.
        if (!active || cause.code !== 'BATCH_NOT_FOUND' || !openBatchId) return;
        setSelectedId(openBatchId);
        onOpened?.();
      })
      .finally(() => {
        if (active) setLookedUp(wantedId);
      });
    return () => {
      active = false;
    };
  }, [wantedId, wantedListed]);

  useEffect(() => {
    if (!openBatchId) return;
    const created = items.find((item) => item.batchId.toLowerCase() === openBatchId.toLowerCase());
    if (!created) return;
    setSelected(created);
    onOpened?.();
  }, [items, openBatchId, onOpened]);

  const selected = items.find((item) => item.batchId === selectedId);

  const categories = useMemo(
    () =>
      [...new Set(items.map((item) => item.category).filter(Boolean) as string[])].sort((a, b) =>
        a.localeCompare(b),
      ),
    [items],
  );

  const shown = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    return items
      .filter((item) => {
        const matchesSearch = [item.name, item.batchReference]
          .filter(Boolean)
          .some((value) => String(value).toLocaleLowerCase().includes(query));
        const archivedVisible = item.inventoryStatus !== 'archived' || status === 'archived';
        return (
          archivedVisible &&
          (!query || matchesSearch) &&
          (category === 'all' || item.category === category) &&
          (status === 'all' || item.inventoryStatus === status)
        );
      })
      .sort((left, right) => compareItems(left, right, sort));
  }, [category, items, search, sort, status]);
  const pagination = usePagination(
    shown.map((item) => item.itemId),
    [search, category, status, sort],
    undefined,
    'ingredients-pagination',
  );

  const summary = useMemo(() => inventorySummary(items), [items]);
  const filtersActive =
    Boolean(search.trim()) || category !== 'all' || status !== 'all' || sort !== 'newest';

  const clearFilters = () => {
    setSearch('');
    setCategory('all');
    setStatus('all');
    setSort('newest');
  };

  const changeView = (nextView: IngredientView) => {
    setView(nextView);
    try {
      window.localStorage.setItem(INGREDIENT_VIEW_STORAGE_KEY, nextView);
    } catch {
      // Storage can be unavailable in privacy-restricted browsers; the in-memory choice still works.
    }
  };

  const openEdit = (item: InventoryItem) => {
    setEditing(item);
    setArchiving(undefined);
    setImageFile(undefined);
    setImageError('');
    setForm({
      name: item.name,
      category: item.category ?? '',
      description: item.description ?? '',
      price: item.price ?? '',
      priceBasis: item.priceBasis ?? item.unit,
      currency: item.currency ?? 'MYR',
    });
  };

  const valid =
    form.name.trim() &&
    form.category.trim() &&
    /^[A-Z]{3}$/.test(form.currency) &&
    (!form.price || /^(0|[1-9]\d{0,11})(\.\d{1,2})?$/.test(form.price));

  /** After a confirmed change: shows this batch from its own read and refreshes the list behind. */
  const refreshBatch = async (batchId: string, shows: (row: OrderRecord) => boolean) => {
    const ownerScope = authRequestScope();
    const single = await getSupplierInventoryBatch(batchId, AbortSignal.timeout(60_000)).catch(
      () => undefined,
    );
    if (ownerScope !== authRequestScope()) return;
    const row =
      data && single?.actor === data.actor
        ? batchRow(mergeBatch(data, single, batchId), batchId)
        : undefined;
    // Without proof of the change in the single read, wait for the whole list instead.
    if (!data || !single || !row || !shows(row)) return load();
    const earlier = new Set(newerBatches.current.get(batchId)?.earlier);
    earlier.add(rowMarker(batchRow(data, batchId)));
    earlier.delete(rowMarker(row));
    newerBatches.current.set(batchId, { earlier, single });
    setData((current) => current && mergeBatch(current, single, batchId));
    // Also supersedes any list request still in flight.
    void load();
  };

  const save = async (action: string, values: Record<string, unknown>) => {
    if (!data) return;
    setBusy(true);
    setError('');
    setNotice('');
    let confirmed = false;
    try {
      const prepared = await prepareOrder({ action, operationId: crypto.randomUUID(), ...values });
      await submitProductionTransaction(prepared.transaction, data.actor);
      confirmed = true;
      setEditing(undefined);
      setArchiving(undefined);
      setNotice(
        action === 'ingredient-update'
          ? 'Listing updated.'
          : values.archived
            ? 'Ingredient archived successfully. Traceability history is preserved.'
            : 'Ingredient restored successfully.',
      );
      await refreshBatch(String(values.batchId), (row) =>
        action === 'ingredient-update'
          ? ['name', 'category', 'description', 'price', 'priceBasis'].every(
              (field) => (row[field] ?? '') === (values[field] ?? ''),
            )
          : Boolean(row.archived) === values.archived,
      );
    } catch (cause) {
      setError(
        confirmed
          ? 'Transaction confirmed but refresh failed. Refresh the list; do not submit it again.'
          : message(cause, 'The ingredient listing could not be updated.'),
      );
    } finally {
      setBusy(false);
    }
  };

  const uploadImage = async (item: InventoryItem) => {
    if (!imageFile) return;
    setBusy(true);
    setImageError('');
    setNotice('');
    try {
      await uploadIngredientCatalogueImage(item.batchId, await imageFilePayload(imageFile));
      setImageFile(undefined);
      setNotice(
        'Supplier-provided ingredient image updated. Credential claims and batch history are unchanged.',
      );
      setEditing(undefined);
      // A replaced image keeps its path and reloads itself; only a first upload changes the data.
      if (!item.imagePath) await refreshBatch(item.batchId, (row) => Boolean(row.imagePath));
    } catch (cause) {
      setImageError(
        message(
          cause,
          'The ingredient image could not be saved. The current image remains unchanged.',
        ),
      );
    } finally {
      setBusy(false);
    }
  };

  if (selectedId && !selected)
    return (
      <section>
        <BackNavigation onClick={() => setSelected(undefined)}>Back to ingredients</BackNavigation>
        <h2>Ingredient details</h2>
        {loading || lookedUp !== selectedId.toLowerCase() ? (
          <LoadingIndicator embedded layout="detail" label="Loading ingredient" />
        ) : (
          <Alert
            type="warning"
            message={error || 'This ingredient was not found or is not available to your company.'}
          />
        )}
      </section>
    );
  return (
    <section className="ingredient-inventory" aria-label="Ingredient batches">
      {!selected && (
        <ListPageHeader
          title="My ingredients"
          icon={<Boxes size={30} />}
          status={<ReadModelStatus state={data} refreshing={loading} failed={!!error} />}
          refreshDisabled={busy || loading}
          onRefresh={() => void load(true)}
          actions={
            <Btn icon={<Plus size={16} />} onClick={onNew}>
              Register ingredient batch
            </Btn>
          }
        />
      )}

      {error && (
        <div className="ingredient-page-alert">
          <Alert type="error" message={serviceError(error)} />
          {!listLoaded && (
            <Btn variant="outline" size="sm" onClick={() => void load(true)}>
              Try again
            </Btn>
          )}
        </div>
      )}
      {notice && (
        <div role="status">
          <Alert type="success" message={notice} />
        </div>
      )}

      {!selected && listLoaded && data && (
        <>
          <div className="ingredient-summary-grid" aria-label="Ingredient inventory summary">
            <InventorySummaryCard
              label="Active batches"
              value={summary.active}
              icon={<PackageCheck size={21} />}
            />
            <InventorySummaryCard
              label="Available quantity"
              value={summary.available.value}
              note={summary.available.note}
              icon={<Boxes size={21} />}
            />
            <InventorySummaryCard
              label="Expiring soon"
              value={summary.expiring}
              note="Within 30 days"
              icon={<CalendarClock size={21} />}
            />
            <InventorySummaryCard
              label="Archived batches"
              value={summary.archived}
              icon={<Archive size={21} />}
            />
          </div>

          <ListToolbar
            label="Ingredient batch filters"
            search={
              <Input
                label="Search batches"
                type="search"
                icon={<Search size={17} />}
                placeholder="Ingredient name or batch reference"
                value={search}
                onChange={setSearch}
              />
            }
            sort={
              <SelectField
                label="Sort"
                value={sort}
                onChange={setSort}
                options={[
                  { value: 'newest', label: 'Newest' },
                  { value: 'name', label: 'Name A–Z' },
                  { value: 'expiry', label: 'Expiry soonest' },
                  { value: 'stock', label: 'Lowest stock' },
                ]}
              />
            }
            extra={
              <div className="workspace-list-toolbar__extra">
                <SelectField
                  label="Category"
                  value={category}
                  onChange={setCategory}
                  options={[
                    { value: 'all', label: 'All categories' },
                    ...categories.map((value) => ({ value, label: value })),
                  ]}
                />
                <SelectField
                  label="Status"
                  value={status}
                  onChange={(value) => setStatus(value as typeof status)}
                  options={[
                    { value: 'all', label: 'All except archived' },
                    { value: 'active', label: 'Active' },
                    { value: 'suspended', label: 'Suspended' },
                    { value: 'recalled', label: 'Recalled' },
                    { value: 'expired', label: 'Expired' },
                    { value: 'archived', label: 'Archived' },
                  ]}
                />
              </div>
            }
            clear={filtersActive}
            onClear={clearFilters}
          />

          <div className="ingredient-results-heading">
            <div className="ingredient-results-copy">
              <strong aria-live="polite">
                {shown.length} {shown.length === 1 ? 'batch' : 'batches'}
              </strong>
            </div>
            <InventoryViewToggle value={view} onChange={changeView} label="Ingredient view" />
          </div>
        </>
      )}

      {selected ? null : loading && !listLoaded ? (
        <>
          <ListToolbarLoading />
          <InventorySkeleton view={view} label="Loading ingredient batches" />
        </>
      ) : !listLoaded ? null : !items.length ? (
        <EmptyState
          icon={<Boxes size={44} />}
          title="No registered ingredients"
          sub="Register your first ingredient batch to start managing inventory."
          action={<Btn onClick={onNew}>Register ingredient batch</Btn>}
        />
      ) : !shown.length ? (
        <EmptyState
          icon={<Search size={44} />}
          title="No batches match these filters"
          sub="Clear or adjust the filters to see more ingredient batches."
        />
      ) : (
        <>
          <div className={`ingredient-grid ingredient-grid--${view}`}>
            {shown.slice(pagination.start, pagination.end).map((item) => (
              <IngredientCard
                key={item.itemId}
                item={item}
                view={view}
                onDetails={() => setSelected(item)}
              />
            ))}
          </div>
        </>
      )}

      {!selected && listLoaded && (
        <PaginationBar pagination={pagination} label="Ingredient pages" />
      )}
      {selected && (
        <IngredientDetailPage
          item={selected}
          stock={data?.supplierStock?.find(
            (stock) => stock.batchId.toLowerCase() === selected.batchId.toLowerCase(),
          )}
          busy={busy}
          imageFile={imageFile}
          imageError={imageError}
          onArchive={() => {
            setArchiving(selected);
            setSelected(undefined);
          }}
          onClose={() => {
            setSelected(undefined);
            setImageFile(undefined);
            setImageError('');
          }}
          onEdit={() => openEdit(selected)}
          onImageFile={(file) => {
            setImageFile(file);
            setImageError('');
          }}
          onRestore={() => {
            const batchId = selected.batchId;
            setSelected(undefined);
            void save('ingredient-archive', { batchId, archived: false });
          }}
          onUpload={() => void uploadImage(selected)}
        />
      )}

      {editing && (
        <Modal
          title={`Edit listing — ${editing.name}`}
          onClose={() => setEditing(undefined)}
          width={720}
        >
          <div className="ingredient-edit-form">
            <div className="workspace-form-grid">
              <Input
                label="Listing name"
                value={form.name}
                onChange={(name) => setForm((current) => ({ ...current, name }))}
                required
                maxLength={160}
              />
              <Input
                label="Listing category"
                value={form.category}
                onChange={(nextCategory) =>
                  setForm((current) => ({ ...current, category: nextCategory }))
                }
                required
                maxLength={80}
              />
              <Textarea
                label="Listing description"
                value={form.description}
                onChange={(description) => setForm((current) => ({ ...current, description }))}
                maxLength={1000}
              />
              <Input
                label={`Price per ${form.priceBasis || editing.unit}`}
                value={form.price}
                onChange={(price) => setForm((current) => ({ ...current, price }))}
                type="number"
                min="0"
                step="0.01"
              />
              <Input
                label="Currency code"
                value={form.currency}
                onChange={(currency) =>
                  setForm((current) => ({ ...current, currency: currency.toUpperCase() }))
                }
                maxLength={3}
              />
            </div>
            <div className="ingredient-modal-actions action-row">
              <Btn variant="outline" disabled={busy} onClick={() => setEditing(undefined)}>
                Cancel
              </Btn>
              <Btn
                disabled={busy || !valid}
                onClick={() =>
                  void save('ingredient-update', {
                    batchId: editing.batchId,
                    expectedHash: editing.listingHash,
                    name: form.name.trim(),
                    category: form.category.trim(),
                    description: form.description.trim(),
                    ...(form.price ? { price: form.price } : {}),
                    currency: form.currency,
                    priceBasis: form.priceBasis,
                  })
                }
              >
                {busy ? 'Saving…' : 'Save listing'}
              </Btn>
            </div>
          </div>
        </Modal>
      )}

      {archiving && (
        <Modal title="Archive ingredient listing?" onClose={() => setArchiving(undefined)}>
          <div className="ingredient-confirmation">
            <p>
              <strong>{archiving.name}</strong> will no longer accept new requests. Its credential,
              previous requests and traceability history remain, and the listing can be restored.
            </p>
            <div className="ingredient-modal-actions action-row">
              <Btn variant="outline" disabled={busy} onClick={() => setArchiving(undefined)}>
                Cancel
              </Btn>
              <Btn
                variant="danger"
                disabled={busy}
                onClick={() =>
                  void save('ingredient-archive', {
                    batchId: archiving.batchId,
                    archived: true,
                  })
                }
              >
                {busy ? 'Archiving…' : 'Confirm archive'}
              </Btn>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}

function IngredientCard({
  item,
  view,
  onDetails,
}: {
  item: InventoryItem;
  view: IngredientView;
  onDetails: () => void;
}) {
  const credentialActive = Number(item.credentialStatus) === 1;
  const listingStatus = statusBadge(item.inventoryStatus);

  const primaryActions = (
    <div className="ingredient-card__primary-actions">
      <Btn variant="outline" onClick={onDetails}>
        View details
      </Btn>
    </div>
  );

  return (
    <article
      className={`ingredient-card ingredient-card--${view} is-clickable`}
      onClick={openCardOnClick(onDetails)}
    >
      <div className="ingredient-card__media">
        <CatalogueImage
          path={item.imagePath}
          category={item.category}
          alt={`Supplier-provided image of ${item.name}`}
        />
        {view === 'grid' && (
          <div className="ingredient-card__status">
            <Badge {...listingStatus} />
          </div>
        )}
      </div>
      {view === 'grid' ? (
        <div className="ingredient-card__body">
          <IngredientIdentity item={item} />
          <dl className="ingredient-card__highlights">
            <Fact
              label="Available"
              value={quantity(item.batch.supplierAvailable, item.unit, 'Unavailable')}
            />
            <Fact label="Indicative price" value={price(item)} />
          </dl>
          <dl className="ingredient-card__dates ingredient-card__dates--collapsed">
            <Fact label="Expires" value={date(item.batch.expiresAt)} />
          </dl>
          <div className="ingredient-card__credential">
            <span>Credential</span>
            <CredentialStatus active={credentialActive} />
          </div>
          {primaryActions}
        </div>
      ) : (
        <>
          <div className="ingredient-card__list-content">
            <div className="ingredient-card__list-heading">
              <IngredientIdentity item={item} />
              <div className="ingredient-card__list-status" aria-label="Listing status">
                <span>Listing status</span>
                <Badge {...listingStatus} />
              </div>
            </div>
            <dl className="ingredient-card__list-metrics">
              <Fact
                label="Available quantity"
                value={quantity(item.batch.supplierAvailable, item.unit, 'Unavailable')}
              />
              <Fact label="Indicative price" value={price(item)} />
              <Fact label="Expires" value={expiryInformation(item.batch.expiresAt)} />
              <Fact
                label="Credential status"
                value={<CredentialStatus active={credentialActive} />}
              />
            </dl>
          </div>
          {primaryActions}
        </>
      )}
    </article>
  );
}

function IngredientIdentity({ item }: { item: InventoryItem }) {
  return (
    <div className="ingredient-card__identity">
      <h3 title={item.name}>{item.name}</h3>
      <p title={item.batchReference || 'Batch reference unavailable'}>
        {item.batchReference || 'Batch reference unavailable'}
      </p>
    </div>
  );
}

function CredentialStatus({ active }: { active: boolean }) {
  return <Badge {...credentialStatusBadge(active ? 'ACTIVE' : 'UNAVAILABLE')} size="xs" />;
}

function IngredientDetailPage({
  item,
  stock,
  busy,
  imageFile,
  imageError,
  onArchive,
  onClose,
  onEdit,
  onImageFile,
  onRestore,
  onUpload,
}: {
  item: InventoryItem;
  stock?: SupplierStock;
  busy: boolean;
  imageFile?: File;
  imageError: string;
  onArchive: () => void;
  onClose: () => void;
  onEdit: () => void;
  onImageFile: (file?: File) => void;
  onRestore: () => void;
  onUpload: () => void;
}) {
  const company = item.sellerName ?? 'Authenticated Supplier';
  const credentialActive = Number(item.credentialStatus) === 1;
  const custody = (item.custodyPositions ?? []).filter(
    (position: OrderRecord) => BigInt(position.quantity) > 0n,
  );
  const picker = useRef<HTMLInputElement>(null);
  return (
    <section className="ingredient-detail-page" aria-label={item.name}>
      <BackNavigation onClick={onClose}>Back to ingredients</BackNavigation>
      <div className="ingredient-detail">
        <div className="ingredient-detail__hero">
          <CatalogueImage
            path={item.imagePath}
            category={item.category}
            alt={`Supplier-provided image of ${item.name}`}
            large
          />
          <div className="ingredient-detail__summary">
            <div className="ingredient-card__meta">
              <Badge {...statusBadge(item.inventoryStatus)} />
              <Badge
                label={credentialActive ? 'Credential active' : 'Credential unavailable'}
                variant={credentialActive ? 'verified' : 'pending'}
              />
            </div>
            <div>
              <h3>{item.name}</h3>
              <p>
                {[item.batchReference || 'Batch reference unavailable', item.category]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
              <p>
                Supplier: <span>{company}</span>
              </p>
            </div>
            <div className="ingredient-detail__actions">
              <a
                className="ingredient-detail__link"
                href={
                  '/supplier/ingredients?view=batch-detail&id=' + encodeURIComponent(item.batchId)
                }
              >
                <FileText size={15} aria-hidden="true" /> Signed details & certificates
              </a>
              {item.inventoryStatus !== 'archived' && (
                <Link
                  className="ingredient-detail__link"
                  to={`${workspacePath('supplier', 'transfers')}?batchId=${encodeURIComponent(item.batchId)}`}
                >
                  <ArrowRightLeft size={15} aria-hidden="true" /> Send to custody
                </Link>
              )}
            </div>
          </div>
        </div>

        <div className="ingredient-detail__facts">
          <section>
            <h4>Stock</h4>
            <dl>
              {/* With a stock summary below, current stock is shown there instead. */}
              {!stock && (
                <Fact
                  label="Available"
                  value={quantity(item.batch.supplierAvailable, item.unit, 'Unavailable')}
                />
              )}
              <Fact
                label="Registered"
                value={quantity(item.batch.totalQuantity, item.unit, 'Unavailable')}
              />
            </dl>
          </section>
          <section>
            <h4>Dates and origin</h4>
            <dl>
              <Fact label="Production date" value={date(item.batch.producedAt)} />
              <Fact label="Expiry" value={expiryInformation(item.batch.expiresAt)} />
              <Fact label="Country of origin" value={item.countryOfOrigin || 'Not recorded'} />
            </dl>
          </section>
          {(hasPresentationValue(item.price) || hasPresentationValue(item.description)) && (
            <section>
              <h4>Listing</h4>
              <dl>
                {hasPresentationValue(item.price) && (
                  <Fact label="Indicative price" value={price(item)} />
                )}
                {hasPresentationValue(item.description) && (
                  <Fact label="Description" value={item.description} />
                )}
              </dl>
            </section>
          )}
        </div>

        {stock && <SupplierStockSummary stock={stock} />}

        {custody.length > 0 && (
          <section className="ingredient-detail__custody" aria-label="Stock in Distributor custody">
            <h4>In Distributor custody</h4>
            <ul>
              {custody.map((position: OrderRecord) => (
                <li key={position.positionId}>
                  <span>
                    <strong>{position.distributorName ?? 'Distributor'}</strong>
                    <small>{position.warehouseName ?? 'Warehouse'}</small>
                  </span>
                  <span>
                    {quantity(position.quantity, item.unit, '0')}
                    <small>{quantity(position.available, item.unit, '0')} unreserved</small>
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="ingredient-image-manager" aria-labelledby="ingredient-image-title">
          <div>
            <h4 id="ingredient-image-title">Ingredient image</h4>
            <p>{imageFile ? `Selected: ${imageFile.name}` : 'PNG, JPEG or WebP, up to 2 MB.'}</p>
          </div>
          <div className="ingredient-image-manager__actions">
            {/* Native picker stays for accessibility and tests; the button opens it. */}
            <input
              ref={picker}
              className="sr-only"
              tabIndex={-1}
              aria-label="Choose ingredient image"
              type="file"
              accept="image/png,image/jpeg,image/webp"
              disabled={busy}
              onChange={(event) => onImageFile(event.target.files?.[0])}
            />
            <Btn
              size="sm"
              variant="outline"
              icon={<ImagePlus size={15} />}
              disabled={busy}
              onClick={() => picker.current?.click()}
            >
              {imageFile ? 'Choose another' : 'Choose image'}
            </Btn>
            <Btn
              size="sm"
              icon={<Upload size={15} />}
              disabled={busy || !imageFile}
              onClick={onUpload}
            >
              {item.imagePath ? 'Change image' : 'Upload image'}
            </Btn>
          </div>
        </section>
        {imageError && <Alert type="error" message={imageError} />}

        {item.listingSupported === false && (
          <p className="ingredient-detail__note">
            Listing controls require the current registry deployment.
          </p>
        )}
        <div className="ingredient-modal-actions">
          {item.inventoryStatus === 'archived' ? (
            <Btn
              variant="outline"
              icon={<RotateCcw size={14} />}
              disabled={busy || !item.listingSupported}
              onClick={onRestore}
            >
              Restore listing
            </Btn>
          ) : (
            <>
              <Btn
                variant="ghost"
                icon={<Archive size={14} />}
                disabled={busy || !item.listingSupported}
                onClick={onArchive}
              >
                Archive listing
              </Btn>
              <Btn
                variant="outline"
                icon={<Pencil size={14} />}
                disabled={busy || !item.listingSupported}
                onClick={onEdit}
              >
                Edit listing
              </Btn>
            </>
          )}
        </div>

        <TechnicalDetails
          fields={[
            { label: 'Ingredient batch ID', value: item.batchId },
            { label: 'Supplier wallet', value: item.seller },
            { label: 'Listing metadata hash', value: item.listingHash ?? '' },
          ]}
        />
      </div>
    </section>
  );
}

/** One batch's listing as the list shows it. */
function batchRow(state: OrdersState, batchId: string): OrderRecord | undefined {
  const item = state.catalogue.find((entry) => entry.batches.includes(batchId));
  return item && { ...item, ...item.batchSummaries?.[batchId] };
}

/** What a listing change, archive, restore or first image alters. */
function rowMarker(row?: OrderRecord) {
  if (!row) return 'absent';
  return JSON.stringify([row.listingHash, Boolean(row.archived), row.imagePath]);
}

/** Replaces one batch's data, leaving sibling batches of a shared listing as they are. */
function mergeBatch(current: OrdersState, single: OrdersState, batchId: string): OrdersState {
  const others = (rows: OrderRecord[] = []) => rows.filter((row) => row.batchId !== batchId);
  const added = single.catalogue.find((entry) => entry.batches.includes(batchId));
  let catalogue = current.catalogue;
  if (added && !catalogue.some((item) => item.batches.includes(batchId)))
    catalogue = catalogue.some((item) => item.itemId === added.itemId)
      ? catalogue.map((item) =>
          item.itemId === added.itemId ? { ...item, batches: [...item.batches, batchId] } : item,
        )
      : [...catalogue, { ...added, batches: [batchId] }];
  return {
    ...current,
    catalogue: catalogue.map((item) => {
      const next = single.catalogue.find((entry) => entry.itemId === item.itemId);
      if (!next || !item.batches.includes(batchId)) return item;
      if (item.batches.length === 1) return next;
      return {
        ...item,
        batchSummaries: { ...item.batchSummaries, [batchId]: next.batchSummaries?.[batchId] },
        batchDetails: [
          ...others(item.batchDetails),
          ...(next.batchDetails ?? []).filter((row: OrderRecord) => row.batchId === batchId),
        ],
        custodyPositions: [...others(item.custodyPositions), ...(next.custodyPositions ?? [])],
      };
    }),
    supplierStock: [
      ...(current.supplierStock ?? []).filter((stock) => stock.batchId !== batchId),
      ...(single.supplierStock ?? []),
    ],
  };
}

/** Keeps a confirmed batch over a list answer that still shows an earlier state of it. */
function keepNewerBatches(list: OrdersState, newer: NewerBatches) {
  let state = list;
  for (const [batchId, { earlier, single }] of newer) {
    if (earlier.has(rowMarker(batchRow(list, batchId)))) state = mergeBatch(state, single, batchId);
    else newer.delete(batchId);
  }
  return state;
}

function readIngredientView(): IngredientView {
  try {
    const stored = window.localStorage.getItem(INGREDIENT_VIEW_STORAGE_KEY);
    return stored === 'grid' ? 'grid' : 'list';
  } catch {
    return 'list';
  }
}

function inventoryStatus(item: OrderRecord): BatchStatus {
  if (item.archived) return 'archived';
  const batch = item.batch ?? item.batchDetails?.[0] ?? {};
  if (Number(batch.expiresAt) <= Date.now() / 1000) return 'expired';
  if (Number(batch.status) === 2) return 'suspended';
  if (Number(batch.status) === 3) return 'recalled';
  return 'active';
}

function statusBadge(status: BatchStatus) {
  if (status === 'active') return { label: 'Active', variant: 'active' as const };
  if (status === 'suspended') return { label: 'Suspended', variant: 'suspended' as const };
  if (status === 'recalled') return { label: 'Recalled', variant: 'revoked' as const };
  if (status === 'expired') return { label: 'Expired', variant: 'expired' as const };
  return { label: 'Archived', variant: 'pending' as const };
}

function compareItems(left: InventoryItem, right: InventoryItem, sort: string) {
  if (sort === 'name') return String(left.name).localeCompare(String(right.name));
  if (sort === 'expiry')
    return (
      numeric(left.batch.expiresAt, Number.MAX_SAFE_INTEGER) -
      numeric(right.batch.expiresAt, Number.MAX_SAFE_INTEGER)
    );
  if (sort === 'stock')
    return (
      numeric(left.batch.supplierAvailable, Number.MAX_SAFE_INTEGER) -
      numeric(right.batch.supplierAvailable, Number.MAX_SAFE_INTEGER)
    );
  return numeric(right.registeredBlock) - numeric(left.registeredBlock);
}

function inventorySummary(items: InventoryItem[]) {
  const active = items.filter((item) => item.inventoryStatus === 'active');
  const available = active.filter((item) =>
    /^\d+$/.test(String(item.batch.supplierAvailable ?? '')),
  );
  const units = [...new Set(available.map((item) => String(item.unit)))];
  const availableSummary =
    available.length === 0
      ? { value: 'Unavailable', note: 'No comparable quantities' }
      : units.length === 1
        ? {
            value: available
              .reduce((sum, item) => sum + BigInt(String(item.batch.supplierAvailable)), 0n)
              .toLocaleString(),
            note: units[0],
          }
        : { value: `Across ${available.length} batches`, note: 'Multiple units are not combined' };
  return {
    active: active.length,
    available: availableSummary,
    expiring: active.filter((item) => {
      const days = expiryDays(item.batch.expiresAt);
      return days >= 0 && days <= 30;
    }).length,
    archived: items.filter((item) => item.inventoryStatus === 'archived').length,
  };
}

function price(item: OrderRecord) {
  return item.price !== undefined
    ? `${item.currency ?? 'MYR'} ${item.price} / ${item.priceBasis || item.unit}`
    : 'Not provided';
}

function quantity(value: unknown, unit: string, fallback: string) {
  if (value === undefined || value === null) return fallback;
  const amount = Number(value);
  // Thousands separators only; the on-chain amount and unit are shown unchanged.
  return `${Number.isFinite(amount) ? amount.toLocaleString() : String(value)} ${unit}`;
}

function date(value: unknown) {
  return Number(value)
    ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(Number(value) * 1_000)
    : 'Not recorded';
}

function expiryDays(value: unknown) {
  return Number(value)
    ? Math.ceil((Number(value) * 1_000 - Date.now()) / 86_400_000)
    : Number.POSITIVE_INFINITY;
}

function expiryWarning(value: unknown) {
  const days = expiryDays(value);
  if (!Number.isFinite(days)) return '';
  if (days < 0) return 'Expired';
  return days <= 30 ? `Expires in ${days} days` : '';
}

function expiryInformation(value: unknown) {
  const recordedDate = date(value);
  const warning = expiryWarning(value);
  return warning ? `${recordedDate} · ${warning}` : recordedDate;
}

function numeric(value: unknown, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function message(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback;
}

function serviceError(error: string) {
  if (/rpc|blockchain|network|provider/i.test(error)) return `Blockchain/RPC unavailable. ${error}`;
  return error;
}
