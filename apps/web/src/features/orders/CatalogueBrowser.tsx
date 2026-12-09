import { useListState, useRecordId } from '../../components/ui/ListNavigation';
import { PaginatedTable, PaginationBar, usePagination } from '../../components/ui/PaginatedTable';
import { ListToolbar } from '../workspaces/shared/ui/ListPage';
import { InventorySkeleton } from '../workspaces/shared/ui/InventoryControls';
import '../workspaces/supplier/batches/ingredients.css';
import { CustodyIngredientList } from './CustodyIngredientList';
import { CredentialPanelWithModal, ClaimToggleGrid } from './CredentialPanelWithModal';
import { OptionalCompanyVcSelector } from './OptionalCompanyVcSection';
import {
  CURRENT_INGREDIENT_REQUEST_CLAIMS as INGREDIENT_REQUEST_CLAIMS,
  type IngredientRequestPolicy,
} from '@tracechain/shared';
import { formatLocationLabel } from './location-format';
import { PackageSearch, Search, ShieldCheck } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { BackNavigation } from '../../components/ui/BackNavigation';
import { workspacePath } from '../workspaces/workspace-paths';
import type { WorkspaceRole } from '../workspaces/workspace-navigation';
import {
  Alert,
  Badge,
  Btn,
  EmptyState,
  Input,
  InventoryFact,
  InventoryViewToggle,
  Modal,
  SelectField,
  StatusTabs,
  TechnicalDetails,
  openCardOnClick,
} from '../workspaces/shared/ui';
import { CatalogueImage, CompanyAvatar } from './CatalogueMedia';
import { hasPresentationValue } from '../workspaces/shared/operational-format';
import {
  getUnavailableIngredientClaims,
  type CredentialPanelData,
  type OrderRecord,
} from './orders.api';

export interface QuantityRequestInput {
  deadline: string;
  note: string;
  quantity: string;
  positionId?: string;
  location?: string;
  batchId?: string;
  custodySource?: { distributor: string; location: string };
  companyCredentialId?: string | null;
}

export interface EvidenceRequestInput {
  policy?: IngredientRequestPolicy;
  batchId: string;
  claims: string[];
  deadline: string;
  reason: string;
  requiredClaims: string[];
}

export interface CataloguePresentation {
  hideIntro?: boolean;
  resultNoun?: { singular: string; plural: string };
  ingredientStockLabels?: { supplier: string; distributor: string };
  distributorStockRequired?: boolean;
  /**
   * Show only ingredients held in Distributor custody (unexpired, orderable stock), name the
   * custody holding them, and request only from that custody.
   */
  custodyOnly?: boolean;
}

type CatalogueView = 'list' | 'grid';
const claimIds: string[] = INGREDIENT_REQUEST_CLAIMS.map(([id]) => id);

const CATALOGUE_VIEW_STORAGE_KEY = 'tracechain:catalogue-view';

function readCatalogueView(): CatalogueView {
  if (typeof window === 'undefined') return 'list';
  try {
    return window.localStorage.getItem(CATALOGUE_VIEW_STORAGE_KEY) === 'grid' ? 'grid' : 'list';
  } catch {
    return 'list';
  }
}

/** A product whose linked credentials fail the on-chain check cannot be transferred. */
const canRequest = (item: OrderRecord) =>
  !!item.active && (Number(item.kind) !== 2 || Number(item.credentialStatus) === 1);

export function CatalogueBrowser({
  actor,
  busy,
  items,
  role,
  onEvidenceRequest,
  onOpenEvidence,
  onQuantityRequest,
  initialBatchId,
  locations = [],
  onRegisterLocation,
  presentation,
  listHeader,
  requestProgress,
}: {
  actor: string;
  busy: boolean;
  items: OrderRecord[];
  role: WorkspaceRole;
  initialBatchId?: string;
  locations?: OrderRecord[];
  onRegisterLocation?: (label: string) => Promise<void>;
  onEvidenceRequest: (item: OrderRecord, input: EvidenceRequestInput) => Promise<void>;
  onOpenEvidence: () => void;
  onQuantityRequest: (item: OrderRecord, input: QuantityRequestInput) => Promise<void>;
  presentation?: CataloguePresentation;
  listHeader?: ReactNode;
  requestProgress?: string;
}) {
  const eligible = useMemo(
    () =>
      items.filter(
        (entry) =>
          !entry.archived &&
          (!presentation?.custodyOnly ||
            (Number(entry.kind) === 1 && custodyStock(entry).length > 0)) &&
          (role !== 'manufacturer' || Number(entry.kind) === 1 || same(entry.seller, actor)) &&
          // A retailer cannot receive a product whose credentials fail the on-chain check.
          (role !== 'retailer' ||
            (Number(entry.kind) === 2 && Number(entry.credentialStatus) === 1)),
      ),
    [actor, items, role, presentation?.custodyOnly],
  );
  const [selectedId, setSelectedId] = useRecordId('batchId');
  const selected = eligible.find(
    (item) =>
      item.itemId === selectedId || item.batches?.some((id: string) => same(id, selectedId)),
  );
  const setSelected = (item?: OrderRecord) =>
    setSelectedId(item ? (item.batches?.[0] ?? item.itemId) : '');
  const openedBatch = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!initialBatchId) {
      openedBatch.current = undefined;
      return;
    }
    if (openedBatch.current === initialBatchId) return;
    const item = eligible.find((item) =>
      item.batches?.some((batch: string) => same(batch, initialBatchId)),
    );
    if (item) {
      openedBatch.current = initialBatchId;
      setSelected(item);
    }
  }, [initialBatchId, eligible]);
  const [mode, setMode] = useState<'details' | 'quantity' | 'evidence'>('details');
  const [view, setView] = useListState<CatalogueView>('CatalogueBrowser.view', readCatalogueView);
  const [search, setSearch] = useListState('CatalogueBrowser.search', '');
  const [kind, setKind] = useListState('CatalogueBrowser.kind', 'all');
  const [category, setCategory] = useListState('CatalogueBrowser.category', 'all');
  const [country, setCountry] = useListState('CatalogueBrowser.country', 'all');
  const [availableOnly, setAvailableOnly] = useListState('CatalogueBrowser.availableOnly', false);
  const [credential, setCredential] = useListState('CatalogueBrowser.credential', 'all');
  const [sort, setSort] = useListState('CatalogueBrowser.sort', 'name');
  const filtersChanged =
    Boolean(search.trim()) ||
    kind !== 'all' ||
    category !== 'all' ||
    country !== 'all' ||
    availableOnly ||
    credential !== 'all' ||
    sort !== 'name';
  const categories = unique(eligible.map((entry) => entry.category));
  const countries = unique(eligible.map((entry) => entry.countryOfOrigin));
  const kinds = unique(eligible.map((entry) => String(entry.kind)));
  const shown = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    return eligible
      .filter((entry) => {
        const batch = entry.batchDetails?.[0];
        const matchesSearch = [entry.name, entry.category, entry.sellerName]
          .filter(Boolean)
          .some((value) => String(value).toLocaleLowerCase().includes(query));
        return (
          (!query || matchesSearch) &&
          (kind === 'all' || String(entry.kind) === kind) &&
          (category === 'all' || entry.category === category) &&
          (country === 'all' || entry.countryOfOrigin === country) &&
          (!availableOnly ||
            (entry.active &&
              (BigInt(batch?.supplierAvailable ?? '0') > 0n ||
                BigInt(batch?.manufacturerAvailable ?? '0') > 0n ||
                (entry.custodyPositions ?? []).some(
                  (position: OrderRecord) => position.orderable && BigInt(position.available) > 0n,
                ) ||
                (entry.storageLocations ?? []).some(
                  (position: OrderRecord) =>
                    isStockQuantity(position.available) && BigInt(position.available) > 0n,
                )))) &&
          (credential === 'all' ||
            (credential === 'active'
              ? Number(entry.credentialStatus) === 1
              : Number(entry.credentialStatus) !== 1))
        );
      })
      .sort((left, right) => {
        if (sort === 'newest')
          return Number(right.registeredBlock ?? 0) - Number(left.registeredBlock ?? 0);
        if (sort === 'price') {
          const leftPrice =
            left.price === undefined ? Number.POSITIVE_INFINITY : Number(left.price);
          const rightPrice =
            right.price === undefined ? Number.POSITIVE_INFINITY : Number(right.price);
          return leftPrice - rightPrice;
        }
        return String(left.name).localeCompare(String(right.name));
      });
  }, [availableOnly, category, country, credential, eligible, kind, search, sort]);
  const pagination = usePagination(
    shown.map((item) => item.itemId),
    [search, kind, category, country, availableOnly, credential, sort],
    undefined,
    'catalogue-pagination',
  );
  const clear = () => {
    setSearch('');
    setKind('all');
    setCategory('all');
    setCountry('all');
    setAvailableOnly(false);
    setCredential('all');
    setSort('name');
  };
  const changeView = (next: CatalogueView) => {
    setView(next);
    try {
      window.localStorage.setItem(CATALOGUE_VIEW_STORAGE_KEY, next);
    } catch {
      // Storage can be unavailable; the in-memory choice still works.
    }
  };
  const open = (item: OrderRecord, nextMode: typeof mode) => {
    setSelected(item);
    setMode(nextMode);
  };
  const resultNoun = presentation?.resultNoun ?? { singular: 'result', plural: 'results' };
  const resultLabel = `${shown.length} ${shown.length === 1 ? resultNoun.singular : resultNoun.plural}`;
  if (selectedId && !selected)
    return (
      <section>
        <BackNavigation onClick={() => setSelected(undefined)}>Back to catalogue</BackNavigation>
        <h2>Item unavailable</h2>
        <Alert
          type="warning"
          message="This item was not found or is not available to your company."
        />
      </section>
    );
  if (selected)
    return (
      <CatalogueDetail
        actor={actor}
        requestProgress={requestProgress}
        item={selected}
        mode={mode}
        busy={busy}
        onClose={() => setSelected(undefined)}
        onMode={setMode}
        onEvidenceRequest={onEvidenceRequest}
        onOpenEvidence={onOpenEvidence}
        onQuantityRequest={onQuantityRequest}
        role={role}
        locations={locations}
        onRegisterLocation={onRegisterLocation}
        presentation={presentation}
      />
    );
  // Manufacturer's Supplier ingredients: the "My ingredients" layout, custody stock only.
  if (presentation?.custodyOnly)
    return (
      <>
        {listHeader}
        <CustodyIngredientList
          items={eligible}
          custody={custodyStock}
          custodyName={custodyName}
          onDetails={(item) => open(item, 'details')}
          onRequest={(item) => open(item, 'quantity')}
        />
      </>
    );
  return (
    <section
      className="catalogue-browser"
      aria-labelledby={presentation?.hideIntro || listHeader ? undefined : 'catalogue-title'}
      aria-label={
        presentation?.hideIntro || listHeader
          ? role === 'retailer'
            ? 'Product catalogue'
            : 'Supplier ingredient catalogue'
          : undefined
      }
    >
      {listHeader}
      {!presentation?.hideIntro && !listHeader && (
        <div className="catalogue-heading">
          <div>
            <h3 id="catalogue-title">Registered ingredients & products</h3>
            <p>
              Browse verified company listings and send requests. Prices are indicative; requests
              are not purchases and do not reserve stock.
            </p>
          </div>
        </div>
      )}
      <ListToolbar
        label="Catalogue filters"
        filters={
          kinds.length > 1 ? (
            <StatusTabs
              label="Item type"
              value={kind}
              onChange={setKind}
              tabs={[
                { value: 'all', label: 'All items' },
                { value: '1', label: 'Ingredients' },
                { value: '2', label: 'Products' },
              ]}
            />
          ) : undefined
        }
        search={
          <Input
            label="Search catalogue"
            type="search"
            icon={<Search size={17} />}
            value={search}
            onChange={setSearch}
            placeholder="Ingredient, category or Supplier"
          />
        }
        sort={
          <SelectField
            label="Sort"
            value={sort}
            onChange={setSort}
            options={[
              { value: 'name', label: 'Name A–Z' },
              { value: 'newest', label: 'Newest registration' },
              { value: 'price', label: 'Indicative price' },
            ]}
          />
        }
        extra={
          <div className="workspace-list-toolbar__extra">
            <SelectField
              label="Category"
              value={category}
              onChange={setCategory}
              options={[{ value: 'all', label: 'All categories' }, ...options(categories)]}
            />
            <SelectField
              label="Country of origin"
              value={country}
              onChange={setCountry}
              options={[{ value: 'all', label: 'All disclosed origins' }, ...options(countries)]}
            />
            <SelectField
              label="Credential status"
              value={credential}
              onChange={setCredential}
              options={[
                { value: 'all', label: 'All credential states' },
                { value: 'active', label: 'Active credential' },
                { value: 'inactive', label: 'Unavailable credential' },
              ]}
            />
            <label className="catalogue-check">
              <input
                type="checkbox"
                checked={availableOnly}
                onChange={(event) => setAvailableOnly(event.target.checked)}
              />
              Active and available only
            </label>
          </div>
        }
        clear={filtersChanged}
        onClear={clear}
      />
      <div className="ingredient-results-heading">
        <div className="ingredient-results-copy">
          <strong aria-live="polite">{resultLabel}</strong>
        </div>
        <InventoryViewToggle value={view} onChange={changeView} label="Catalogue view" />
      </div>
      {!eligible.length ? (
        <EmptyState
          icon={<PackageSearch size={44} />}
          title="No registered items"
          sub="Registered items appear here automatically when they become available to your role."
        />
      ) : !shown.length ? (
        <EmptyState
          icon={<Search size={44} />}
          title="No items match these filters"
          sub="Clear or adjust the catalogue filters to see more items."
        />
      ) : (
        <div className={`catalogue-grid ingredient-grid ingredient-grid--${view}`}>
          {shown.slice(pagination.start, pagination.end).map((item) => (
            <CatalogueCard
              key={item.itemId}
              item={item}
              view={view}
              onDetails={() => open(item, 'details')}
              onRequest={() => open(item, 'quantity')}
              presentation={presentation}
            />
          ))}
        </div>
      )}
      <PaginationBar pagination={pagination} label="Catalogue pages" />
    </section>
  );
}

function CatalogueCard({
  item,
  view,
  onDetails,
  onRequest,
  presentation,
}: {
  item: OrderRecord;
  view: CatalogueView;
  onDetails: () => void;
  onRequest: () => void;
  presentation?: CataloguePresentation;
}) {
  const state = itemState(item);
  const batch = item.batchDetails?.[0];
  const company = item.sellerName ?? 'Verified company name unavailable';
  const stock = ingredientStock(item, batch);
  const distributorUnavailable =
    presentation?.distributorStockRequired && stock.distributor === 'No stock';
  const kindLabel = Number(item.kind) === 1 ? 'Ingredient' : 'Product';
  const originValue = item.countryOfOrigin || 'Not provided by Manufacturer';
  const credentialValue =
    item.credentialLabel ??
    (Number(item.credentialStatus) === 1 ? 'Active' : 'Not currently valid');
  const actions = (
    <div className="ingredient-card__primary-actions">
      <Btn variant="outline" size="sm" onClick={onDetails}>
        View details
      </Btn>
      <Btn size="sm" disabled={!canRequest(item)} onClick={onRequest}>
        Request quantity
      </Btn>
    </div>
  );
  const identity = (
    <div className="ingredient-card__identity">
      <h4 title={item.name}>{item.name}</h4>
      <div className="catalogue-company">
        <CompanyAvatar name={company} logoPath={item.sellerLogoPath} size="sm" />
        <span title={company}>{company}</span>
      </div>
    </div>
  );
  return (
    <article
      className={`catalogue-card ingredient-card ingredient-card--${view} is-clickable`}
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
            <Badge label={state.label} variant={state.variant} />
          </div>
        )}
      </div>
      {view === 'grid' ? (
        <div className="ingredient-card__body">
          <div className="catalogue-card__badges">
            <Badge label={kindLabel} variant="default" />
            <Badge label={state.label} variant={state.variant} />
          </div>
          {identity}
          <dl className="catalogue-card__facts">
            <div>
              <dt>Origin</dt>
              <dd>{originValue}</dd>
            </div>
            {Number(item.kind) === 1 && presentation?.custodyOnly ? (
              <div>
                <dt>In custody</dt>
                <dd>
                  {custodyStock(item).map((position) => (
                    <span className="catalogue-custody-line" key={position.positionId}>
                      {custodyName(position)} · {stockValue(position.available, item.unit)}
                    </span>
                  ))}
                </dd>
              </div>
            ) : Number(item.kind) === 1 && presentation?.ingredientStockLabels ? (
              <>
                <div>
                  <dt>{presentation.ingredientStockLabels.supplier}</dt>
                  <dd>{stock.supplier}</dd>
                </div>
                <div>
                  <dt>{presentation.ingredientStockLabels.distributor}</dt>
                  <dd>{stock.distributor}</dd>
                </div>
              </>
            ) : (
              <div>
                <dt>Available</dt>
                <dd>{availability(item, batch)}</dd>
              </div>
            )}
            {hasPresentationValue(item.price) && (
              <div>
                <dt>Indicative price</dt>
                <dd>{price(item)}</dd>
              </div>
            )}
            <div>
              <dt>Credential</dt>
              <dd>{credentialValue}</dd>
            </div>
          </dl>
          {expiryWarning(batch?.expiresAt) && (
            <p className="catalogue-warning">{expiryWarning(batch.expiresAt)}</p>
          )}
          {distributorUnavailable && (
            <p className="catalogue-card__request-status">Not yet available to request</p>
          )}
          <div className="catalogue-card__actions">{actions}</div>
        </div>
      ) : (
        <>
          <div className="ingredient-card__list-content">
            <div className="ingredient-card__list-heading">
              {identity}
              <div className="ingredient-card__list-status" aria-label="Item status">
                <Badge label={kindLabel} variant="default" />
                <Badge label={state.label} variant={state.variant} />
              </div>
            </div>
            <dl className="ingredient-card__list-metrics">
              <InventoryFact label="Origin" value={originValue} />
              {Number(item.kind) === 1 && presentation?.custodyOnly ? (
                <InventoryFact
                  label="In custody"
                  value={custodyStock(item)
                    .map(
                      (position) =>
                        `${custodyName(position)} · ${stockValue(position.available, item.unit)}`,
                    )
                    .join(', ')}
                />
              ) : Number(item.kind) === 1 && presentation?.ingredientStockLabels ? (
                <>
                  <InventoryFact
                    label={presentation.ingredientStockLabels.supplier}
                    value={stock.supplier}
                  />
                  <InventoryFact
                    label={presentation.ingredientStockLabels.distributor}
                    value={stock.distributor}
                  />
                </>
              ) : (
                <InventoryFact label="Available" value={availability(item, batch)} />
              )}
              {hasPresentationValue(item.price) && (
                <InventoryFact label="Indicative price" value={price(item)} />
              )}
              <InventoryFact label="Credential" value={credentialValue} />
            </dl>
            {expiryWarning(batch?.expiresAt) && (
              <p className="catalogue-warning">{expiryWarning(batch.expiresAt)}</p>
            )}
            {distributorUnavailable && (
              <p className="catalogue-card__request-status">Not yet available to request</p>
            )}
          </div>
          {actions}
        </>
      )}
    </article>
  );
}

function CatalogueDetail({
  actor,
  requestProgress,
  item,
  mode,
  busy,
  onClose,
  onMode,
  onEvidenceRequest,
  onOpenEvidence,
  onQuantityRequest,
  locations,
  onRegisterLocation,
  role,
  presentation,
}: {
  actor: string;
  requestProgress?: string;
  role: WorkspaceRole;
  locations: OrderRecord[];
  onRegisterLocation?: (label: string) => Promise<void>;
  item: OrderRecord;
  mode: 'details' | 'quantity' | 'evidence';
  busy: boolean;
  onClose: () => void;
  onMode: (mode: 'details' | 'quantity' | 'evidence') => void;
  onEvidenceRequest: (item: OrderRecord, input: EvidenceRequestInput) => Promise<void>;
  onOpenEvidence: () => void;
  onQuantityRequest: (item: OrderRecord, input: QuantityRequestInput) => Promise<void>;
  presentation?: CataloguePresentation;
}) {
  const batch = item.batchDetails?.[0] ?? {};
  const company = item.sellerName ?? 'Verified company name unavailable';
  const stock = ingredientStock(item, batch);
  const [quantity, setQuantity] = useState('');
  const [deadline, setDeadline] = useState('');
  const [note, setNote] = useState('');
  const policy: IngredientRequestPolicy = { policyVersion: 2, template: 'custom' };
  const [evidenceReason, setEvidenceReason] = useState(
    'Verify ingredient batch provenance and compliance claims.',
  );
  const [evidenceDeadline, setEvidenceDeadline] = useState(() => {
    const date = new Date(Date.now() + 24 * 60 * 60 * 1000);
    date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
    return date.toISOString().slice(0, 16);
  });
  const [evidenceBatch, setEvidenceBatch] = useState(
    Number(item.kind) === 1 ? item.batches[0] : '',
  );
  const ingredientLinks: OrderRecord[] =
    Number(item.kind) === 2
      ? (item.batchDetails ?? []).flatMap((entry: OrderRecord) => entry.ingredientLinks ?? [])
      : [];
  const [claims, setClaims] = useState<Record<string, string>>({
    countryOfOrigin: 'optional',
    expiryDate: 'required',
  });
  const [unavailableClaims, setUnavailableClaims] = useState<string[]>([]);
  const evidenceHolder =
    Number(item.kind) === 2
      ? ingredientLinks.find((link) => link.batchId === evidenceBatch)?.supplier
      : item.seller;
  useEffect(() => {
    setUnavailableClaims([]);
    if (mode !== 'evidence' || !evidenceBatch || !evidenceHolder) return;
    let active = true;
    void getUnavailableIngredientClaims(evidenceBatch, evidenceHolder)
      .then((missing) => {
        if (!active) return;
        setUnavailableClaims(missing);
        setClaims((current) =>
          Object.fromEntries(
            Object.entries(current).map(([id, value]) => [
              id,
              missing.includes(id) ? 'not-requested' : value,
            ]),
          ),
        );
      })
      .catch(() => undefined); // The Supplier's own response still limits what is shared.
    return () => {
      active = false;
    };
  }, [mode, evidenceBatch, evidenceHolder]);
  const [receiving, setReceiving] = useState('');
  const [attachCompanyVc, setAttachCompanyVc] = useState(false);
  const [companyCredentialId, setCompanyCredentialId] = useState<string | null>(null);
  const custodyOnly = presentation?.custodyOnly && Number(item.kind) === 1;
  // Requests always draw on Distributor warehouse stock, never on the seller's own stock.
  const sources: OrderRecord[] = (
    custodyOnly
      ? custodyStock(item)
      : Number(item.kind) === 1
        ? (item.custodyPositions ?? [])
        : (item.storageLocations ?? [])
  ).filter((entry: OrderRecord) => BigInt(entry.available ?? '0') > 0n);
  const [source, setSource] = useState('0');
  const chosenSource = sources[Number(source)];
  const panelSource = chosenSource?.credentialPanel
    ? chosenSource
    : [...(item.custodyPositions ?? []), ...(item.storageLocations ?? [])].find(
        (entry: OrderRecord) => Boolean(entry.credentialPanel),
      );
  const rawCredentialPanel = (panelSource?.credentialPanel ?? item.credentialPanel) as
    CredentialPanelData | undefined;
  const filteredCredentialPanel: CredentialPanelData | undefined = rawCredentialPanel
    ? {
        ...rawCredentialPanel,
        items: rawCredentialPanel.items.filter(
          (entry) =>
            entry.credentialKind === 'INGREDIENT_BATCH' ||
            entry.credentialKind === 'PRODUCT_BATCH' ||
            // Company identity belongs to the order and shipment pages, not the catalogue.
            (entry.attached && Number(item.kind) !== 2),
        ),
      }
    : undefined;
  const requiresLocation = Number(item.kind) === 1 || Number(item.kind) === 2;

  const validQuantity =
    /^[1-9]\d*$/.test(quantity) &&
    Boolean(deadline) &&
    (!requiresLocation || !!receiving) &&
    !!chosenSource &&
    BigInt(chosenSource.available) >= BigInt(quantity || '0');
  const requestedClaims = Object.keys(claims).filter((claim) => claims[claim] !== 'not-requested');
  return (
    <section className="catalogue-detail-page" aria-label={`${item.name} details`}>
      <BackNavigation onClick={onClose}>Back to catalogue</BackNavigation>
      <div className="catalogue-dialog-content">
        <section className="catalogue-dialog-hero" aria-label="Item summary">
          <CatalogueImage
            path={item.imagePath}
            category={item.category}
            alt={`Supplier-provided image of ${item.name}`}
            large
          />
          <div className="catalogue-dialog-hero__content">
            <div className="catalogue-dialog-title-row">
              <div>
                <span className="catalogue-dialog-eyebrow">
                  {Number(item.kind) === 1 ? 'Ingredient' : 'Product'}
                </span>
                <h3>{item.name}</h3>
              </div>
              <Badge label={itemState(item).label} variant={itemState(item).variant} />
            </div>
            <div className="catalogue-company catalogue-company--large">
              <CompanyAvatar name={company} logoPath={item.sellerLogoPath} size="lg" />
              <div>
                <strong>{company}</strong>
                <span>
                  {item.sellerRole
                    ? String(item.sellerRole).replaceAll('_', ' ')
                    : 'Verified Supplier'}
                </span>
              </div>
            </div>
            {hasPresentationValue(item.price) && (
              <div className="catalogue-dialog-price">
                <span>Indicative price</span>
                <strong>{price(item)}</strong>
                <small>Indicative only. Requests do not take payment.</small>
              </div>
            )}
          </div>
        </section>
        <section className="catalogue-dialog-section catalogue-stock-section">
          <div className="catalogue-dialog-section__heading">
            <h3>Stock availability</h3>
          </div>
          <dl className="catalogue-stock-grid">
            {Number(item.kind) === 1 && presentation?.custodyOnly ? (
              custodyStock(item).map((position) => (
                <Fact
                  key={position.positionId}
                  label={custodyName(position)}
                  value={`${stockValue(position.available, item.unit)} · expires ${date(batchExpiry(item, position.batchId))}`}
                />
              ))
            ) : Number(item.kind) === 1 && presentation?.ingredientStockLabels ? (
              <>
                <Fact label={presentation.ingredientStockLabels.supplier} value={stock.supplier} />
                <Fact
                  label={presentation.ingredientStockLabels.distributor}
                  value={stock.distributor}
                />
              </>
            ) : (
              <Fact label="Available" value={availability(item, batch)} />
            )}
          </dl>
        </section>
        {mode === 'quantity' && (
          <Modal
            title={`Request quantity — ${item.name}`}
            onClose={() => onMode('details')}
            width={640}
          >
            <form
              className="catalogue-request-form"
              onSubmit={(event) => {
                event.preventDefault();
                if (validQuantity)
                  void onQuantityRequest(item, {
                    quantity,
                    deadline,
                    note,
                    ...(requiresLocation ? { location: receiving } : {}),
                    ...(chosenSource
                      ? Number(item.kind) === 1
                        ? { positionId: chosenSource.positionId, batchId: chosenSource.batchId }
                        : {
                            custodySource: {
                              distributor: chosenSource.distributor,
                              location: chosenSource.location,
                            },
                          }
                      : {}),
                    ...(attachCompanyVc && companyCredentialId ? { companyCredentialId } : {}),
                  });
              }}
            >
              <div className="catalogue-request-primary">
                <Input
                  label={`Requested quantity (${item.unit})`}
                  type="number"
                  min="1"
                  step="1"
                  value={quantity}
                  onChange={setQuantity}
                  required
                />
                <p className="catalogue-section-note">
                  {sources.length
                    ? 'This uses the selected Distributor custody stock under the existing reservation rules. No payment or goods movement happens now.'
                    : 'No Distributor warehouse holds stock of this item yet, so it cannot be requested.'}
                </p>
              </div>
              {requiresLocation && (
                <>
                  <SelectField
                    label="Your receiving location"
                    value={receiving}
                    onChange={setReceiving}
                    required
                    options={[
                      { value: '', label: 'Select your receiving location' },
                      ...locations.map((entry) => ({
                        value: entry.location,
                        label: formatLocationLabel(entry, entry.location),
                      })),
                    ]}
                  />
                  {!locations.length && (
                    <Link to={workspacePath(role, 'profile')}>
                      Add your receiving location in Profile
                    </Link>
                  )}
                </>
              )}
              <SelectField
                label="Request from"
                value={source}
                onChange={setSource}
                options={sources.map((entry, index) => ({
                  value: String(index),
                  label: `${custodyOnly ? custodyName(entry) : (entry.warehouseName ?? 'Distributor warehouse')} · ${entry.available} ${item.unit} available`,
                }))}
              />
              <Input
                label="Response deadline"
                type="datetime-local"
                value={deadline}
                onChange={setDeadline}
                required
              />
              <Input label="Private note" value={note} onChange={setNote} maxLength={500} />
              <OptionalCompanyVcSelector
                attach={attachCompanyVc}
                onChange={(nextAttach, nextId) => {
                  setAttachCompanyVc(nextAttach);
                  setCompanyCredentialId(nextId);
                }}
              />
              <div className="catalogue-detail__actions action-row">
                <Btn
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => onMode('details')}
                >
                  Cancel
                </Btn>
                <Btn type="submit" disabled={busy || !validQuantity}>
                  {busy ? 'Submitting…' : 'Submit request'}
                </Btn>
                {busy && requestProgress && <p role="status">{requestProgress}</p>}
              </div>
            </form>
          </Modal>
        )}
        <section className="catalogue-dialog-section catalogue-batch-section">
          <div className="catalogue-dialog-section__heading">
            <h3>Batch details</h3>
          </div>
          {hasPresentationValue(batch.description ?? item.description) && (
            <div>
              <h4>Description</h4>
              <p>{batch.description ?? item.description}</p>
            </div>
          )}
          <dl className="catalogue-batch-grid">
            <Fact
              label="Batch reference"
              value={item.batchReference || batch.batchReference || 'Not disclosed'}
            />
            <Fact label="Country of origin" value={item.countryOfOrigin || 'Not disclosed'} />
            <Fact label="Category" value={item.category || 'Not disclosed'} />
            <Fact
              label="Registered quantity"
              value={
                batch.totalQuantity !== undefined
                  ? `${batch.totalQuantity} ${item.unit}`
                  : 'Unavailable'
              }
            />
            <Fact label="Production date" value={date(batch.producedAt)} />
            <Fact label="Expiry date" value={date(batch.expiresAt)} />
          </dl>
        </section>
        <section className="catalogue-dialog-section catalogue-credential-section">
          <div className="catalogue-dialog-section__heading">
            <h3>Credential & evidence</h3>
          </div>
          <dl>
            <Fact
              label="Credential lifecycle"
              value={
                item.evidenceAvailability ||
                (Number(item.credentialStatus) === 1 ? 'Active credential' : 'Status unavailable')
              }
            />
          </dl>
          <p className="catalogue-section-note">
            Supplier-provided details are separate from credential verification. Verification does
            not independently prove physical quality.
          </p>
          {filteredCredentialPanel && (
            <CredentialPanelWithModal
              resourceType="CUSTODY_POSITION"
              resourceId={String(
                panelSource?.positionId ??
                  item.credentialPanelResourceId ??
                  item.batches?.[0] ??
                  item.itemId,
              )}
              batchId={String(panelSource?.batchId ?? item.batches?.[0] ?? '') || undefined}
              actor={actor}
              actorRole={role.toUpperCase()}
              panel={filteredCredentialPanel}
            />
          )}
        </section>
        {ingredientLinks.length > 0 && (
          <section className="catalogue-dialog-section" aria-label="Ingredients in this product">
            <div className="catalogue-dialog-section__heading">
              <h3>Ingredients in this product</h3>
            </div>
            <div className="evidence-table-card">
              <PaginatedTable resetKey={item.itemId}>
                <table className="evidence-table" aria-label="Ingredients in this product">
                  <thead>
                    <tr>
                      <th scope="col">Ingredient</th>
                      <th scope="col">Batch</th>
                      <th scope="col">Supplier</th>
                      <th scope="col">Quantity used</th>
                      <th scope="col">
                        <span className="sr-only">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {ingredientLinks.map((link) => (
                      <tr key={String(link.batchId)}>
                        <td>{link.name ?? 'Ingredient name unavailable'}</td>
                        <td>{link.batchReference ?? short(link.batchId)}</td>
                        <td>{link.supplierName ?? short(link.supplier)}</td>
                        <td>{`${link.quantity}${link.unit ? ` ${link.unit}` : ''}`}</td>
                        <td>
                          <Btn
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              setEvidenceBatch(link.batchId);
                              onMode('evidence');
                            }}
                          >
                            Request evidence
                          </Btn>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </PaginatedTable>
            </div>
          </section>
        )}
        {
          <div className="catalogue-detail__actions action-row">
            {!custodyOnly && Number(item.kind) !== 2 && (
              <Btn variant="outline" onClick={() => onMode('evidence')}>
                Request evidence or information
              </Btn>
            )}
            <Btn disabled={!canRequest(item)} onClick={() => onMode('quantity')}>
              Request quantity
            </Btn>
          </div>
        }
        {mode === 'evidence' && (
          <Modal
            title={
              Number(item.kind) === 2
                ? 'Request details · Ingredient Batch Credential'
                : `Request evidence or information · ${item.name}`
            }
            onClose={() => onMode('details')}
            width={720}
            footer={
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'flex-end',
                  gap: '0.5rem',
                  width: '100%',
                }}
              >
                <Btn variant="outline" disabled={busy} onClick={() => onMode('details')}>
                  Cancel
                </Btn>
                <Btn
                  loading={busy}
                  disabled={
                    busy ||
                    !evidenceReason.trim() ||
                    !evidenceDeadline ||
                    !evidenceBatch ||
                    !requestedClaims.length
                  }
                  onClick={() =>
                    void onEvidenceRequest(item, {
                      batchId: evidenceBatch,
                      claims: requestedClaims,
                      policy,
                      deadline: evidenceDeadline,
                      reason: evidenceReason,
                      requiredClaims: requestedClaims,
                    })
                  }
                >
                  {busy ? 'Requesting…' : 'Send request'}
                </Btn>
              </div>
            }
          >
            <div style={{ display: 'grid', gap: '0.85rem' }}>
              <Alert
                type="info"
                message="Wallet confirmation is required to send this request. Attaching a credential does not automatically share private fields."
              />
              <Input
                label="Purpose"
                value={evidenceReason}
                onChange={setEvidenceReason}
                maxLength={500}
                required
                hint="Explains to the credential holder why these claims are requested."
              />
              <Input
                label="Request expiry"
                type="datetime-local"
                value={evidenceDeadline}
                onChange={setEvidenceDeadline}
                required
              />
              <ClaimToggleGrid
                claims={INGREDIENT_REQUEST_CLAIMS.map(([id, label]) => ({ id, label }))}
                selected={requestedClaims}
                unavailable={unavailableClaims}
                onToggle={(id) =>
                  setClaims((current) => ({
                    ...current,
                    [id]:
                      (current[id] ?? 'not-requested') === 'not-requested'
                        ? 'required'
                        : 'not-requested',
                  }))
                }
              />
            </div>
          </Modal>
        )}
        <TechnicalDetails
          fields={[
            { label: 'Item ID', value: item.itemId },
            { label: 'Batch ID', value: item.batches?.[0] ?? '' },
            { label: 'Supplier wallet', value: item.seller },
            { label: 'Listing hash', value: item.listingHash ?? '' },
          ]}
        />
      </div>
    </section>
  );
}

export function CatalogueSkeleton() {
  return <InventorySkeleton view="grid" label="Loading catalogue" />;
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function itemState(item: OrderRecord) {
  const batch = item.batchDetails?.[0];
  if (Number(batch?.expiresAt) <= Date.now() / 1000)
    return { label: 'Expired', variant: 'expired' as const };
  if (Number(batch?.status) === 2) return { label: 'Suspended', variant: 'suspended' as const };
  if (Number(batch?.status) === 3) return { label: 'Recalled', variant: 'revoked' as const };
  return item.active
    ? { label: 'Active', variant: 'active' as const }
    : { label: 'Unavailable', variant: 'pending' as const };
}

function price(item: OrderRecord) {
  return item.price !== undefined
    ? `${item.currency} ${item.price} / ${item.priceBasis || item.unit}`
    : 'Not provided';
}

function date(value: string | number | undefined) {
  return Number(value) ? new Date(Number(value) * 1000).toLocaleDateString() : 'Not recorded';
}

function expiryWarning(value: string | number | undefined) {
  if (!Number(value)) return '';
  const days = Math.ceil((Number(value) * 1000 - Date.now()) / 86_400_000);
  if (days < 0) return 'Expired';
  return days <= 30 ? `Expires in ${days} days` : '';
}

function unique(values: unknown[]) {
  return [
    ...new Set(
      values.filter((value): value is string => typeof value === 'string' && Boolean(value.trim())),
    ),
  ].sort();
}

function options(values: string[]) {
  return values.map((value) => ({ value, label: value }));
}

function same(left: string, right: string) {
  return left?.toLowerCase() === right?.toLowerCase();
}

function short(value: string) {
  return value.length > 18 ? `${value.slice(0, 10)}…${value.slice(-6)}` : value;
}

function ingredientStock(item: OrderRecord, batch: OrderRecord | undefined) {
  const supplier = stockValue(batch?.supplierAvailable, item.unit);
  if (!Array.isArray(item.custodyPositions)) return { supplier, distributor: 'Stock unavailable' };
  const orderable = item.custodyPositions.filter((entry: OrderRecord) => entry.orderable);
  if (orderable.some((entry: OrderRecord) => !isStockQuantity(entry.available)))
    return { supplier, distributor: 'Stock unavailable' };
  const total = orderable.reduce(
    (sum: bigint, entry: OrderRecord) => sum + BigInt(entry.available),
    0n,
  );
  return { supplier, distributor: stockValue(total.toString(), item.unit) };
}

function isStockQuantity(value: unknown) {
  return typeof value === 'string' && /^\d+$/.test(value);
}

function stockValue(value: unknown, unit: string) {
  if (!isStockQuantity(value)) return 'Stock unavailable';
  return BigInt(value as string) === 0n ? 'No stock' : `${value} ${unit}`;
}

function availability(item: OrderRecord, batch: OrderRecord | undefined) {
  if (Number(item.kind) !== 1) {
    const custodyTotal = (item.storageLocations ?? [])
      .filter((entry: OrderRecord) => isStockQuantity(entry.available))
      .reduce((sum: bigint, entry: OrderRecord) => sum + BigInt(entry.available), 0n);
    const hasManufacturerStock =
      isStockQuantity(batch?.manufacturerAvailable) && BigInt(batch!.manufacturerAvailable) > 0n;
    if (!hasManufacturerStock && custodyTotal > 0n) {
      return `${custodyTotal} ${item.unit} in custody`;
    }
    return isStockQuantity(batch?.manufacturerAvailable)
      ? stockValue(batch?.manufacturerAvailable, item.unit)
      : 'Availability not recorded';
  }
  const custody = (item.custodyPositions ?? [])
    .filter((entry: OrderRecord) => entry.orderable)
    .reduce((sum: bigint, entry: OrderRecord) => sum + BigInt(entry.available), 0n);
  return `Supplier: ${batch?.supplierAvailable ?? 'Unavailable'} ${item.unit} · Distributor custody: ${custody} ${item.unit}`;
}

/** Orderable custody holdings with stock, excluding batches that have expired. */
function custodyStock(item: OrderRecord): OrderRecord[] {
  return (item.custodyPositions ?? []).filter((position: OrderRecord) => {
    const expiresAt = Number(batchExpiry(item, position.batchId));
    return (
      position.orderable &&
      isStockQuantity(position.available) &&
      BigInt(position.available) > 0n &&
      !(expiresAt && expiresAt <= Date.now() / 1000)
    );
  });
}

function batchExpiry(item: OrderRecord, batchId: string) {
  return item.batchDetails?.find((entry: OrderRecord) => same(entry.batchId, batchId))?.expiresAt;
}

/** Which custody holds the stock: the warehouse and its Distributor. */
function custodyName(position: OrderRecord) {
  return [position.warehouseName ?? 'Distributor warehouse', position.distributorName]
    .filter(Boolean)
    .join(' · ');
}
