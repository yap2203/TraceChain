import { authRequestScope } from '../auth/auth-request-scope';
import { readChangedVpRequest } from './vp-record';
import { useListState, ParentListNavigation } from '../../components/ui/ListNavigation';
import { companyEvidenceNeedsAction } from '../workspaces/action-counts';
import { BackNavigation } from '../../components/ui/BackNavigation';
import { submitProductionTransaction } from '../production-flow/production-flow.transaction';
import {
  BATCH_DISPLAY_FIELDS,
  BATCH_EVIDENCE_CLAIMS,
  COMPANY_ALWAYS_CLAIMS,
  COMPANY_REQUIRED_CLAIMS,
  INGREDIENT_ALWAYS_CLAIMS,
  ingredientClaimLabel,
} from '@tracechain/shared';
import {
  CompanyRequestFields,
  normalizeCompanyRequestFields,
} from '../production-flow/CompanyRequestFields';
import { reportError } from '../../components/ui/feedback';
import { LoadingIndicator } from '../../components/ui/LoadingIndicator';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { BadgeCheck, Inbox, RefreshCw, Search, Send } from 'lucide-react';
import {
  ListPageHeader,
  ListToolbar,
  ListToolbarExtraContext,
  SiblingListContext,
  ListResultCount,
} from '../workspaces/shared/ui/ListPage';
import { ClaimRow } from '../workspaces/shared/ui/ClaimRow';
import { ReadModelStatus } from './ReadModelStatus';
import { IngredientClaimValue } from '../production-flow/IngredientClaimValue';
import { createWalletPresentation } from '../production-flow/wallet-presentation';
import { beginWorkflowProgress } from '../blockchain/transaction-progress';
import {
  getInformationRequests,
  getOrders,
  getCustodyOffer,
  getCustodyCredentialVpMaterial,
  getCustodyCredentialVpDocument,
  listCustodyCredentialVpRequests,
  rejectCustodyCredentialVp,
  respondCustodyCredentialVp,
  verifyCustodyCredentialVp,
  type CustodyOffer,
  type CustodyVpMaterial,
  type CustodyVpRequest,
  type CustodyVpStatus,
  type CompanyProofRequestRow,
  type OrdersState,
} from './orders.api';
import {
  DeliveryIdentityPanel,
  proofStatusLabel,
  proofStatusVariant,
} from './DeliveryIdentityPanel';
import { OrdersPage } from './OrdersPage';
import { ProductPresentationDetail } from './ProductPresentation';
import { productClaimLabel } from './product-claims';
import { CompanyIdentityProofAction } from '../production-flow/CompanyIdentityProofAction';
import {
  getCompanyIdentityProofStatus,
  rejectCompanyIdentityProof,
  requestCompanyIdentityProof,
  verifyCompanyIdentityProof,
  type CompanyIdentityProofStatus,
} from '../production-flow/production-flow.api';
import { workspaceSection, type WorkspaceRole } from '../workspaces/workspace-navigation';
import { workspacePath } from '../workspaces/workspace-paths';
import { Building2, ClipboardList, FileCheck2, Package, ShieldCheck } from 'lucide-react';
import {
  EvidenceCard,
  EvidenceOutcome,
  EvidenceSummaryCard,
  FieldPairs,
  IdentifierFields,
  IssuerCard,
  RequestSummary,
  evidenceDateFields,
} from './EvidenceIdentity';
import {
  Alert,
  Badge,
  Btn,
  Card,
  EmptyState,
  Input,
  StatusTabs,
  TechnicalDetails,
} from '../workspaces/shared/ui';
import { CompanyAvatar } from './CatalogueMedia';
import { formatStructuredClaimValue, friendlyCredentialStatus } from './CredentialDocumentModal';
import {
  EvidenceDecision,
  EvidenceVerificationSummary,
  evidenceVerificationFailure,
  EvidenceDetailLayout,
  EvidenceNextStep,
  SharedClaims,
  friendlyClaim,
  technicalClaim,
  DeadlineCell,
  EvidenceStatusSelect,
  matchesStatusFilter,
  type EvidenceGroup,
  type EvidenceStatusFilter,
} from './EvidenceParts';
import { PaginatedTable, PaginationBar, usePagination } from '../../components/ui/PaginatedTable';

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export function InformationRequestsWorkspace({
  role,
  children,
  initialDirection,
}: {
  role: WorkspaceRole;
  children?: ReactNode;
  initialDirection?: 'received' | 'sent';
}) {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [rows, setRows] = useState<CompanyProofRequestRow[]>([]),
    [custodyVpRequests, setCustodyVpRequests] = useState<CustodyVpRequest[]>([]),
    [custodyVpError, setCustodyVpError] = useState(''),
    [data, setData] = useState<OrdersState>(),
    [error, setError] = useState(''),
    [unreadable, setUnreadable] = useState(0),
    [retryable, setRetryable] = useState(0),
    [loading, setLoading] = useState(true),
    [search, setSearch] = useListState('InformationRequestsWorkspace.search', ''),
    [status, setStatus] = useListState<EvidenceStatusFilter>(
      'InformationRequestsWorkspace.status',
      'all',
    );
  const direction =
    location.pathname === workspacePath(role, 'sent-requests')
      ? 'sent'
      : location.pathname === workspacePath(role, 'requests')
        ? params.get('direction') === 'sent'
          ? 'sent'
          : 'received'
        : (initialDirection ?? (params.get('direction') === 'sent' ? 'sent' : 'received'));
  const reference = params.get('referenceId') ?? params.get('orderId') ?? '',
    context = params.get('context') ?? 'order';
  const loadGeneration = useRef(0);
  // Confirmed by receipt: shown at once, and kept while a list answer still has the earlier status.
  const confirmedVp = useRef(
    new Map<string, { from: CustodyVpStatus; change: ConfirmedVpChange }>(),
  );
  const withConfirmed = useCallback((row: CustodyVpRequest) => {
    const confirmed = confirmedVp.current.get(row.requestId);
    return confirmed && row.status === confirmed.from ? { ...row, ...confirmed.change } : row;
  }, []);
  const load = useCallback(
    async (refresh = false) => {
      setLoading(true);
      setError('');
      setCustodyVpError('');
      const generation = ++loadGeneration.current;
      const ownerScope = authRequestScope();
      const stale = () =>
        generation !== loadGeneration.current || ownerScope !== authRequestScope();
      try {
        const [requests, vpList] = await Promise.all([
          getInformationRequests(refresh ? { refresh } : undefined),
          typeof listCustodyCredentialVpRequests === 'function'
            ? Promise.resolve(listCustodyCredentialVpRequests()).catch((cause) => {
                setCustodyVpError(
                  reportError(cause, 'Could not load Custody & Ingredient VP requests.'),
                );
                return undefined;
              })
            : Promise.resolve([]),
        ]);
        if (stale()) return;
        setRows(requests.requests);
        // A failed list read keeps what is on screen.
        if (vpList) {
          setCustodyVpRequests(Array.isArray(vpList) ? vpList.map(withConfirmed) : []);
        }
        setUnreadable(requests.unavailableCount ?? 0);
        setRetryable(requests.retryableCount ?? 0);
        if (
          requests.actor &&
          (!reference ||
            context === 'product' ||
            context === 'unavailable' ||
            context === 'retry' ||
            requests.requests.every((row) => row.sharedReference))
        )
          setData({
            actor: requests.actor,
            role,
            catalogue: [],
            orders: [],
            shipments: [],
            locations: [],
          });
        else {
          const orders = await getOrders(
            context === 'order' ? 'order-detail' : undefined,
            context === 'order' ? { orderId: reference } : {},
          );
          if (!stale()) setData(orders);
        }
      } catch (cause) {
        if (!stale()) setError(reportError(cause, 'Information requests unavailable.'));
      } finally {
        if (generation === loadGeneration.current) setLoading(false);
      }
    },
    [role, reference, context],
  );
  useEffect(() => {
    void load();
  }, [load]);
  const vpReads = useRef(new AbortController());
  useEffect(() => {
    const controller = new AbortController();
    vpReads.current = controller;
    return () => controller.abort();
  }, []);
  /** Shows the confirmed status at once, then lets the server's copy of this record replace it. */
  const confirmVp = (row: CustodyVpRequest, change: ConfirmedVpChange) => {
    const { requestId, status: from } = row;
    const ownerScope = authRequestScope();
    confirmedVp.current.set(requestId, { from, change });
    setCustodyVpRequests((list) => list.map(withConfirmed));
    void load(true);
    void readChangedVpRequest(requestId, from, vpReads.current.signal)
      .then((next) => {
        if (ownerScope !== authRequestScope()) return;
        confirmedVp.current.set(requestId, { from, change: next });
        setCustodyVpRequests((list) =>
          list.map((entry) => (same(entry.requestId, requestId) ? next : entry)),
        );
      })
      // The action is already confirmed, so the status shown stays.
      .catch(() => undefined);
  };
  // Clicking the ingredient type remounts the ingredient list, closing any open review.
  const [ingredientMount, setIngredientMount] = useState(0);
  const selected = rows.find((row) => same(row.referenceId, reference) && row.context === context);
  const shipment = data?.logistics?.shipments.find(
    (entry) => same(entry.shipmentId, reference) && Number(entry.leg) === 1,
  );
  const order = data?.orders.find((entry) => same(entry.orderId, reference));
  const deliveryOrder = shipment
    ? {
        orderId: reference,
        seller: shipment.sender,
        buyer: shipment.recipient,
        expiresAt: shipment.expiresAt,
        delivery: shipment.delivery,
      }
    : order?.productDelivery
      ? { ...order, delivery: order.productDelivery }
      : order;
  const canDelivery =
    deliveryOrder?.delivery &&
    (same(data?.actor, deliveryOrder.seller) ||
      same(data?.actor, deliveryOrder.delivery.distributor));
  const showEvidence =
    children &&
    (params.get('tab') === 'evidence' ||
      Boolean(params.get('batchId') || params.get('productBatchId')));
  // The type switch opens on All; Company identity / Ingredient evidence narrow it.
  const kind = !children
    ? 'company'
    : showEvidence
      ? 'ingredient'
      : params.get('tab') === 'company'
        ? 'company'
        : params.get('tab') === 'product' && role !== 'supplier'
          ? 'product'
          : 'all';
  const requestDetail = Boolean(reference && !showEvidence);
  const custodyDetail = requestDetail && context === 'custody';
  const detailDirection = selected?.direction ?? (custodyDetail ? 'sent' : direction);
  const listPath = `${workspacePath(role, 'requests')}?direction=${detailDirection}`;
  const directionRows = useMemo(
    () => rows.filter((row) => row.direction === direction),
    [direction, rows],
  );
  const directionVpRequests = useMemo(() => {
    if (!data?.actor) return [];
    return custodyVpRequests.filter((req) =>
      direction === 'received'
        ? same(req.holderWallet, data.actor)
        : same(req.requester, data.actor),
    );
  }, [custodyVpRequests, data?.actor, direction]);
  const matchesVp = useCallback(
    (req: CustodyVpRequest) => {
      if (!matchesStatusFilter(status, vpRequestGroup(req, direction))) return false;
      const query = search.trim().toLocaleLowerCase();
      if (!query) return true;
      const counterparty = resolveVpCounterparty(req, direction, data?.companies);
      return [
        counterparty.name,
        counterparty.wallet,
        counterparty.roleLabel,
        req.purpose,
        vpCategoryLabel(req.credentialKind),
        vpStatusLabel(req.status),
        RESOURCE_TYPE_LABELS[req.resourceType] ?? req.resourceType,
        ...req.requestedClaims.map((c) => vpClaimLabel(req.credentialKind, c)),
      ]
        .join(' ')
        .toLocaleLowerCase()
        .includes(query);
    },
    [data?.companies, direction, search, status],
  );
  const showsKind = useCallback(
    (isProduct: boolean) =>
      kind === 'product' ? isProduct : children && kind === 'company' ? !isProduct : true,
    [children, kind],
  );
  const visibleItems = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    const companyItems: UnifiedEvidenceItem[] = directionRows
      .filter((row) => {
        const group = requestGroup(row, direction);
        return (
          showsKind(row.context === 'product') &&
          matchesStatusFilter(status, group) &&
          (!query ||
            [row.company, row.purpose, proofStatusLabel(row.status), contextLabel(row.context)]
              .join(' ')
              .toLocaleLowerCase()
              .includes(query))
        );
      })
      .map((row) => ({
        kind: 'company',
        requestId: row.requestId,
        expiresAt: row.expiresAt,
        row,
      }));
    const vpItems: UnifiedEvidenceItem[] = directionVpRequests
      .filter(
        (req) => !(children && kind === 'company' && req.credentialKind === 'INGREDIENT_BATCH'),
      )
      .filter((req) => showsKind(req.credentialKind === 'PRODUCT_BATCH') && matchesVp(req))
      .map((req) => ({
        kind: 'custodyVp',
        requestId: `custody-vp:${req.requestId}`,
        expiresAt: req.expiresAt,
        req,
      }));
    // Newest first; the API has no request time, so the latest deadline stands in for it.
    return [...companyItems, ...vpItems].sort((a, b) => b.expiresAt - a.expiresAt);
  }, [
    children,
    kind,
    direction,
    directionRows,
    directionVpRequests,
    matchesVp,
    search,
    showsKind,
    status,
  ]);
  const pagination = usePagination(
    visibleItems.map((item) => item.requestId),
    [search, status],
    direction,
    'company-evidence-pagination',
  );

  const ingredientVpAll = directionVpRequests.filter(
    (req) => req.credentialKind === 'INGREDIENT_BATCH',
  );
  const ingredientVpRequests = ingredientVpAll.filter(matchesVp);
  const ingredientPagination = usePagination(
    ingredientVpRequests.map((req) => req.requestId),
    [search, status],
    direction,
    'ingredient-evidence-pagination',
  );
  const ingredientActionCount = ingredientVpAll.filter(
    (req) => vpRequestGroup(req, direction) === 'action',
  ).length;
  const productActionCount =
    directionRows.filter(
      (row) => row.context === 'product' && requestGroup(row, direction) === 'action',
    ).length +
    directionVpRequests.filter(
      (req) =>
        req.credentialKind === 'PRODUCT_BATCH' && vpRequestGroup(req, direction) === 'action',
    ).length;
  const actionCount =
    directionRows.filter((row) => requestGroup(row, direction) === 'action').length +
    directionVpRequests.filter(
      (req) =>
        req.credentialKind !== 'INGREDIENT_BATCH' && vpRequestGroup(req, direction) === 'action',
    ).length -
    (children ? productActionCount : 0);
  const allActionCount = actionCount + ingredientActionCount + (children ? productActionCount : 0);

  if (requestDetail && context === 'custody-vp') {
    const vpReq = custodyVpRequests.find((item) => same(item.requestId, reference));
    const vpDirection =
      vpReq && data?.actor
        ? same(vpReq.holderWallet, data.actor)
          ? 'received'
          : 'sent'
        : direction;
    const vpListPath = `${workspacePath(role, 'requests')}?direction=${vpDirection}${
      children && vpReq?.credentialKind === 'INGREDIENT_BATCH' ? '&tab=evidence' : ''
    }`;
    return (
      <div className="information-requests-page is-detail">
        <BackNavigation to={vpListPath}>Back to evidence requests</BackNavigation>
        {error && <Alert type="error" message={error} />}
        {custodyVpError && <Alert type="warning" message={custodyVpError} />}
        {loading && !data ? (
          <LoadingIndicator page layout="detail" label="Loading request…" />
        ) : !vpReq || !data?.actor ? (
          <Alert type="warning" message="This evidence request is not available to your company." />
        ) : (
          <CustodyVpDetailCard
            key={vpReq.requestId}
            req={vpReq}
            role={role}
            actor={data.actor}
            companies={data.companies}
            onConfirmed={(change) => confirmVp(vpReq, change)}
            onRefresh={() => load(true)}
            refreshing={loading}
          />
        )}
      </div>
    );
  }

  if (requestDetail)
    return (
      <div className="information-requests-page is-detail">
        <BackNavigation to={listPath}>Back to evidence requests</BackNavigation>
        {error && <Alert type="error" message={error} />}
        <EvidenceDetailLayout
          asideTitle="Request summary"
          asideIcon={ClipboardList}
          aside={selected && <RequestDetails row={selected} actor={data?.actor} />}
        >
          <EvidenceSummaryCard
            icon={Building2}
            title={
              context === 'product' && !selected
                ? 'Product Credential fields'
                : !selected
                  ? detailTitle(selected, custodyDetail)
                  : selected.direction === 'received'
                    ? 'Your company'
                    : selected.company
            }
            subtitle={
              selected?.direction === 'received'
                ? `Requested by ${selected.company}`
                : formatRole(selected?.counterpartyRole) || undefined
            }
            context={
              context === 'product' || context === 'unavailable' || context === 'retry'
                ? contextLabel(context)
                : `Company identity evidence · ${contextLabel(
                    context as CompanyProofRequestRow['context'],
                  )}`
            }
            badges={
              selected && (
                <>
                  <Badge
                    label={proofStatusLabel(selected.status)}
                    variant={proofStatusVariant(selected.status)}
                  />
                  <button
                    type="button"
                    className="information-request-refresh"
                    aria-label="Refresh evidence request status"
                    title="Refresh"
                    disabled={loading}
                    onClick={() => void load(true)}
                  >
                    <RefreshCw size={16} aria-hidden="true" />
                  </button>
                </>
              )
            }
          />
          {loading && !data ? (
            <LoadingIndicator page layout="detail" label="Loading request…" />
          ) : context === 'retry' ? (
            <EvidenceNextStep
              message="This request could not be loaded yet. Refresh to try again."
              action={
                <Btn variant="outline" loading={loading} onClick={() => void load(true)}>
                  Refresh
                </Btn>
              }
            />
          ) : context === 'unavailable' ? (
            <EvidenceNextStep
              tone="closed"
              message="This request could not be read, so its details and actions are unavailable. Refresh to try again."
            />
          ) : context === 'product' ? (
            data && (
              <ProductPresentationDetail
                key={reference}
                requestId={reference}
                actor={data.actor}
                company={selected?.company}
                revision={rows}
                onChanged={() => load(true)}
              />
            )
          ) : selected?.status === 'UNAVAILABLE' ? (
            <EvidenceNextStep
              tone="closed"
              message="This request is no longer valid: a participant's authorization or binding has changed. No action is possible."
            />
          ) : selected?.sharedReference ? (
            <SharedCompanyProof key={selected.requestId} row={selected} role={role} />
          ) : context === 'custody' && data ? (
            <CustodyCompanyProof referenceId={reference} data={data} role={role} />
          ) : context === 'delivery' ? (
            data && canDelivery ? (
              <DeliveryIdentityPanel
                key={reference}
                order={deliveryOrder!}
                data={data}
                onChanged={() => load(true)}
                showHeading={false}
              />
            ) : (
              <Alert
                type="warning"
                message="This delivery proof is not available to your company."
              />
            )
          ) : context === 'order' ? (
            order ? (
              <OrdersPage role={role} initialOrderId={reference} evidenceOnly mode="manage" />
            ) : (
              <Alert type="warning" message="This order proof is not available to your company." />
            )
          ) : context === 'ingredient' ? (
            <IngredientCompanyProof key={reference} role={role} requestId={reference} />
          ) : (
            <Alert type="error" message="Unknown information request type." />
          )}
        </EvidenceDetailLayout>
      </div>
    );

  const kindSwitch = children ? (
    <div className="evidence-segmented" role="group" aria-label="Evidence type">
      {(
        [
          ['all', 'All'],
          ['company', 'Company identity'],
          ['ingredient', 'Ingredient evidence'],
          ['product', 'Product evidence'],
        ] as const
      )
        .filter(([value]) => value !== 'product' || role !== 'supplier')
        .map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={kind === value}
            onClick={() => {
              setIngredientMount((count) => count + 1);
              setParams({
                ...(direction === 'sent' ? { direction: 'sent' } : {}),
                ...(value === 'ingredient' ? { tab: 'evidence' } : {}),
                ...(value === 'company' ? { tab: 'company' } : {}),
                ...(value === 'product' ? { tab: 'product' } : {}),
              });
            }}
          >
            {label}
            {!error && data && (
              <strong>
                {value === 'all'
                  ? allActionCount
                  : value === 'company'
                    ? actionCount
                    : value === 'product'
                      ? productActionCount
                      : ingredientActionCount}
              </strong>
            )}
          </button>
        ))}
    </div>
  ) : undefined;
  // The ingredient list brings its own toolbar unless credential requests need the page's search and status filters.
  const ingredientListShown =
    showEvidence &&
    !ingredientVpAll.length &&
    direction === (role === 'supplier' ? 'received' : 'sent') &&
    !params.get('requestId');

  return (
    <div className="information-requests-page workspace-page">
      <ListPageHeader
        title="Evidence exchange"
        icon={<BadgeCheck size={30} />}
        status={<ReadModelStatus state={data} refreshing={loading} failed={!!error} />}
        refreshDisabled={loading}
        onRefresh={() => void load(true)}
      />
      <ParentListNavigation>
        <StatusTabs
          label="Request direction"
          value={direction}
          onChange={(value) => {
            navigate(workspacePath(role, value === 'sent' ? 'sent-requests' : 'requests'));
          }}
          variant="tabs"
          tabs={[
            {
              value: 'received',
              label: 'Received requests',
              icon: <Inbox size={16} />,
              count:
                rows.filter((row) => row.direction === 'received').length +
                (data?.actor
                  ? custodyVpRequests.filter((req) => same(req.holderWallet, data.actor)).length
                  : 0),
            },
            {
              value: 'sent',
              label: 'Sent requests',
              icon: <Send size={16} />,
              count:
                rows.filter((row) => row.direction === 'sent').length +
                (data?.actor
                  ? custodyVpRequests.filter((req) => same(req.requester, data.actor)).length
                  : 0),
            },
          ]}
        />
      </ParentListNavigation>
      {!ingredientListShown && (
        <ListToolbar
          label="Evidence filters"
          search={
            showEvidence && !ingredientVpAll.length ? undefined : (
              <Input
                label="Search evidence requests"
                type="search"
                icon={<Search size={16} />}
                value={search}
                onChange={setSearch}
                placeholder="Search evidence requests…"
              />
            )
          }
          filters={
            showEvidence && !ingredientVpAll.length ? undefined : (
              <EvidenceStatusSelect
                value={status}
                onChange={setStatus}
                actionCount={
                  data
                    ? showEvidence
                      ? ingredientActionCount
                      : kind === 'all'
                        ? allActionCount
                        : kind === 'product'
                          ? productActionCount
                          : actionCount
                    : undefined
                }
              />
            )
          }
          extra={kindSwitch}
          clear={(!showEvidence || ingredientVpAll.length > 0) && (!!search || status !== 'all')}
          onClear={() => {
            setSearch('');
            setStatus('all');
          }}
        />
      )}
      {(!showEvidence || ingredientVpAll.length > 0) && (!error || data) && (
        <ListResultCount
          count={
            data ? (showEvidence ? ingredientVpRequests.length : visibleItems.length) : undefined
          }
          singular="request"
          plural="requests"
        />
      )}
      {error && <Alert type="error" message={error} />}
      {!showEvidence && custodyVpError && <Alert type="warning" message={custodyVpError} />}
      {!showEvidence && unreadable > 0 && (
        <Alert
          type="warning"
          message={`${unreadable} shared ${unreadable === 1 ? 'request' : 'requests'} could not be read. Refresh to try again.`}
        />
      )}
      {!showEvidence && retryable > 0 && (
        <Alert
          type="warning"
          message={`${retryable} shared ${retryable === 1 ? 'request is' : 'requests are'} not loaded yet. Refresh to try again.`}
        />
      )}
      {showEvidence ? (
        <>
          {direction === (role === 'supplier' ? 'received' : 'sent') && (
            <ListToolbarExtraContext.Provider value={ingredientVpAll.length ? null : kindSwitch}>
              <SiblingListContext.Provider
                value={
                  ingredientVpAll.length > 0
                    ? { search, status, setSearch, setStatus, parentToolbar: true }
                    : role === 'supplier'
                      ? null
                      : { search, status, setSearch, setStatus }
                }
              >
                <Fragment key={ingredientMount}>{children}</Fragment>
              </SiblingListContext.Provider>
            </ListToolbarExtraContext.Provider>
          )}
          {!params.get('requestId') &&
            ingredientVpAll.length > 0 &&
            !ingredientVpRequests.length && (
              <EmptyState
                icon={<Inbox size={30} />}
                title="No requests match these filters"
                sub="Change the search or status filter."
              />
            )}
          {!params.get('requestId') && ingredientVpRequests.length > 0 && (
            <div className="evidence-table-card">
              <PaginatedTable paginate={false}>
                <table className="evidence-table" aria-label="Ingredient credential requests">
                  <thead>
                    <tr>
                      <th scope="col">
                        {direction === 'received' ? 'Requested by' : 'Requested from'}
                      </th>
                      <th scope="col">Request for</th>
                      <th scope="col">Source</th>
                      <th scope="col">Fields</th>
                      <th scope="col">Deadline</th>
                      <th scope="col">Status</th>
                      <th scope="col">
                        <span className="sr-only">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {ingredientVpRequests
                      .slice(ingredientPagination.start, ingredientPagination.end)
                      .map((req) => (
                        <CustodyVpRequestRow
                          key={req.requestId}
                          req={req}
                          role={role}
                          direction={direction}
                          actionable={vpRequestGroup(req, direction) === 'action'}
                          companies={data?.companies}
                          onOpen={() =>
                            setParams({ context: 'custody-vp', referenceId: req.requestId })
                          }
                        />
                      ))}
                  </tbody>
                </table>
              </PaginatedTable>
            </div>
          )}
          {direction !== (role === 'supplier' ? 'received' : 'sent') &&
            !ingredientVpRequests.length && (
              <EmptyState
                icon={<Inbox size={30} />}
                title="No ingredient evidence requests"
                sub={
                  role !== 'supplier'
                    ? 'Ingredient evidence requests are sent to Suppliers.'
                    : 'Suppliers do not send ingredient evidence requests.'
                }
              />
            )}
        </>
      ) : loading && !data ? (
        <LoadingIndicator page layout="table" label="Loading evidence requests…" />
      ) : error && !data ? null : visibleItems.length ? (
        <div className="evidence-table-card">
          <PaginatedTable paginate={false}>
            <table className="evidence-table" aria-label="Evidence requests">
              <thead>
                <tr>
                  <th scope="col">
                    {direction === 'received' ? 'Requested by' : 'Requested from'}
                  </th>
                  <th scope="col">Request for</th>
                  <th scope="col">Source</th>
                  <th scope="col">Fields</th>
                  <th scope="col">Deadline</th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <span className="sr-only">Action</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {visibleItems.slice(pagination.start, pagination.end).map((item) =>
                  item.kind === 'company' ? (
                    <EvidenceRequestRow
                      key={item.requestId}
                      row={item.row}
                      actionable={requestGroup(item.row, direction) === 'action'}
                      logoPath={
                        data?.companies?.find(
                          (company) =>
                            company.companyName.toLocaleLowerCase() ===
                            item.row.company.toLocaleLowerCase(),
                        )?.logoPath
                      }
                      onOpen={() =>
                        setParams({
                          context: item.row.context,
                          referenceId: item.row.referenceId,
                        })
                      }
                    />
                  ) : (
                    <CustodyVpRequestRow
                      key={item.requestId}
                      req={item.req}
                      role={role}
                      direction={direction}
                      actionable={vpRequestGroup(item.req, direction) === 'action'}
                      companies={data?.companies}
                      onOpen={() =>
                        setParams({ context: 'custody-vp', referenceId: item.req.requestId })
                      }
                    />
                  ),
                )}
              </tbody>
            </table>
          </PaginatedTable>
        </div>
      ) : (
        <EmptyState
          icon={<Inbox size={30} />}
          title={
            directionRows.length + directionVpRequests.length
              ? 'No requests match these filters'
              : 'No evidence requests'
          }
          sub={
            directionRows.length + directionVpRequests.length
              ? 'Change the search or status filter.'
              : direction === 'received'
                ? 'Requests from other companies for your company evidence appear here.'
                : 'Evidence you request from other companies appears here.'
          }
        />
      )}
      {!showEvidence && data && <PaginationBar pagination={pagination} label="Evidence pages" />}
      {showEvidence && !params.get('requestId') && ingredientVpRequests.length > 0 && (
        <PaginationBar pagination={ingredientPagination} label="Ingredient evidence pages" />
      )}
    </div>
  );
}

function EvidenceRequestRow({
  row,
  actionable,
  logoPath,
  onOpen,
}: {
  row: CompanyProofRequestRow;
  actionable: boolean;
  logoPath?: string;
  onOpen: () => void;
}) {
  const verb = actionable ? (row.direction === 'received' ? 'Respond' : 'Verify') : 'View';
  return (
    <tr className={actionable ? 'is-actionable' : undefined} onClick={onOpen}>
      <td>
        <span className="evidence-table__company">
          <CompanyAvatar name={row.company} logoPath={logoPath} size="sm" />
          <span>
            <strong>{row.company}</strong>
            <small>
              {[formatRole(row.counterpartyRole), shortWallet(row.counterpartyWallet)]
                .filter(Boolean)
                .join(' · ')}
            </small>
          </span>
        </span>
      </td>
      <td>
        <span className="evidence-table__stack">
          <strong>{contextLabel(row.context)}</strong>
          <small title={row.purpose}>{row.purpose}</small>
        </span>
      </td>
      <td>
        <span className="evidence-table__stack">
          <strong>
            {row.subject ??
              (row.productBatchId
                ? `Batch ${shortWallet(row.productBatchId)}`
                : shortWallet(row.referenceId))}
          </strong>
          <small>Ref: {shortWallet(row.referenceId)}</small>
        </span>
      </td>
      <td>
        <span className="evidence-table__stack">
          <strong>{row.requiredFieldsCount ?? '—'} required</strong>
          <small>
            {Math.max(0, (row.requestedFieldsCount ?? 0) - (row.requiredFieldsCount ?? 0))} optional
          </small>
        </span>
      </td>
      <DeadlineCell dueAt={row.expiresAt} closed={isClosed(row.status)} />
      <td>
        <Badge label={proofStatusLabel(row.status)} variant={proofStatusVariant(row.status)} />
      </td>
      <td className="evidence-table__action">
        <Btn
          size="xs"
          variant={actionable ? 'primary' : 'outline'}
          aria-label={`${verb} request from ${row.company}`}
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
        >
          {verb}
        </Btn>
      </td>
    </tr>
  );
}

/** Who, what, which fields and when — shown on every request, open or closed. */
function RequestDetails({ row, actor }: { row: CompanyProofRequestRow; actor?: string }) {
  const received = row.direction === 'received';
  const required = row.requiredClaims ?? [];
  const optional = (row.optionalClaims ?? []).filter((claim) => !required.includes(claim));
  const counterparty = {
    name: row.company,
    role: formatRole(row.counterpartyRole) || undefined,
    wallet: row.counterpartyWallet,
  };
  const you = { name: 'Your company', wallet: actor, you: true };
  return (
    <RequestSummary
      requester={received ? counterparty : you}
      provider={received ? you : counterparty}
      facts={[
        {
          label: 'Request for',
          value: (
            <>
              {contextLabel(row.context)}
              {row.subject && <small>{row.subject}</small>}
            </>
          ),
        },
        ...evidenceDateFields({
          dueAt: row.expiresAt,
          open: !isClosed(row.status),
          verifiedAt: row.verifiedAt,
        }),
      ]}
      purpose={row.purpose}
      requested={[...required, ...optional].map((claim) => ({
        claim,
        label: row.context === 'product' ? productClaimLabel(claim) : friendlyClaim(claim),
        required: required.includes(claim),
        state: 'requested' as const,
      }))}
    />
  );
}

function shortWallet(wallet?: string) {
  return wallet && wallet.length > 14 ? `${wallet.slice(0, 6)}…${wallet.slice(-4)}` : wallet;
}

function formatRole(role?: string) {
  return role ? role.charAt(0) + role.slice(1).toLocaleLowerCase().replaceAll('_', ' ') : '';
}

function detailTitle(row: CompanyProofRequestRow | undefined, custody: boolean) {
  if (!row) return custody ? 'Request company evidence' : 'Company identity request';
  return row.direction === 'received'
    ? `${row.company} asks for your company identity`
    : `Company identity from ${row.company}`;
}

function isClosed(status: string) {
  return ['VERIFIED', 'UNAVAILABLE', 'EXPIRED', 'DECLINED', 'REJECTED'].includes(status);
}

function requestGroup(row: CompanyProofRequestRow, direction: 'received' | 'sent') {
  if (isClosed(row.status) || row.expiresAt * 1000 <= Date.now()) return 'closed' as const;
  if (row.direction === direction && companyEvidenceNeedsAction(row)) return 'action' as const;
  return 'open' as const;
}

function contextLabel(context: CompanyProofRequestRow['context']) {
  if (context === 'custody') return 'Custody offer';
  if (context === 'delivery') return 'Delivery';
  if (context === 'order') return 'Order';
  if (context === 'product') return 'Product Credential fields';
  if (context === 'unavailable') return 'Unreadable request';
  if (context === 'retry') return 'Request not loaded yet';
  return 'Ingredient information';
}

function SharedCompanyProof({ row, role }: { row: CompanyProofRequestRow; role: WorkspaceRole }) {
  const [status, setStatus] = useState<CompanyIdentityProofStatus>(),
    [error, setError] = useState(''),
    [busy, setBusy] = useState('');
  // Preview and verification are read-only; acceptance and rejection are explicit decisions.
  const decide = (key: 'accept' | 'reject', reason = '') => {
    setBusy(key);
    setError('');
    void (
      key === 'accept'
        ? verifyCompanyIdentityProof(row.requestId)
        : rejectCompanyIdentityProof(row.requestId, reason)
    )
      .then(async (result) => {
        if (result.transaction && result.actorWallet)
          await submitProductionTransaction(result.transaction, result.actorWallet);
        setStatus({ ...result, ...(await getCompanyIdentityProofStatus(row.requestId)) });
      })
      .catch((cause) => setError(reportError(cause, 'Company evidence could not be updated.')))
      .finally(() => setBusy(''));
  };
  useEffect(() => {
    void getCompanyIdentityProofStatus(row.requestId)
      .then(setStatus)
      .catch((error) => setError(error.message));
  }, [row.requestId]);
  if (row.direction === 'received')
    return (
      <>
        {error && <Alert type="error" message={error} />}
        <CompanyIdentityProofAction requestId={row.requestId} role={role} />
      </>
    );
  const current = status?.status ?? row.status;
  const outcome = companyOutcome(current, row.company);
  return (
    <div className="evidence-panel">
      {error && <Alert type="error" message={error} />}
      {status?.credential && (
        <SharedClaims
          values={status.credential as Record<string, unknown>}
          missing={status.missingClaims}
          undisclosed={status.undisclosedClaims}
        />
      )}
      <IssuerCard issuer={status?.issuer} />
      {status?.verification && <EvidenceVerificationSummary verification={status.verification} />}
      <EvidenceNextStep tone={outcome.tone} title={outcome.title} message={outcome.message}>
        {current === 'PRESENTED' && (
          <EvidenceDecision
            busy={busy}
            verification={status?.verification}
            onVerify={() => {
              setBusy('verify');
              void getCompanyIdentityProofStatus(row.requestId)
                .then(setStatus)
                .catch((cause) => {
                  setError(cause.message);
                  setStatus((current) =>
                    current
                      ? { ...current, verification: evidenceVerificationFailure(cause) }
                      : current,
                  );
                })
                .finally(() => setBusy(''));
            }}
            recipient={row.company}
            onAccept={() => decide('accept')}
            onReject={(reason) => decide('reject', reason)}
          />
        )}
      </EvidenceNextStep>
    </div>
  );
}

function CustodyCompanyProof({
  referenceId,
  data,
  role,
}: {
  referenceId: string;
  data: OrdersState;
  role: WorkspaceRole;
}) {
  const [offer, setOffer] = useState<CustodyOffer>(),
    [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      setOffer((await getCustodyOffer(referenceId)).offer);
    } catch (cause) {
      setError(reportError(cause, 'Custody offer unavailable.'));
    }
  }, [referenceId]);
  useEffect(() => {
    void load();
  }, [load]);
  if (error) return <Alert type="error" message={error} />;
  if (!offer) return <LoadingIndicator page layout="detail" label="Loading request…" />;
  const delivery = {
    distributor: offer.distributor,
    stage:
      offer.status === 'REQUESTED'
        ? 2
        : ['ACCEPTED', 'SCHEDULED'].includes(offer.status)
          ? 3
          : offer.status === 'DISPATCHED'
            ? 4
            : offer.status === 'RECEIVED'
              ? 5
              : 6,
  };
  const item = (data.catalogue ?? []).find((entry) =>
    (entry.batches ?? []).some((batchId: string) => same(batchId, offer.batchId)),
  );
  return (
    <div className="evidence-panel">
      <div className="evidence-context-strip">
        <span>
          <small>Custody offer</small>
          <strong>{offer.itemName || item?.name || 'Registered stock'}</strong>
        </span>
        <span>
          <small>Quantity</small>
          <strong>
            {offer.quantity} {offer.unit}
          </strong>
        </span>
        <span>
          <small>Offer status</small>
          <strong>{offerStatusLabel(offer.status)}</strong>
        </span>
        <Link to={custodyOfferPath(role, offer.offerId)}>View custody offer</Link>
      </div>
      <DeliveryIdentityPanel
        data={data}
        order={{
          orderId: offer.offerId,
          seller: offer.sender,
          buyer: offer.distributor,
          expiresAt: offer.expiresAt,
          delivery,
          ...(offer.kind === 2 ? { productDelivery: delivery } : {}),
        }}
        requestedBy={offer.distributorName}
        hideRefresh
        showHeading={false}
        onChanged={load}
      />
      <TechnicalDetails
        fields={[
          { label: 'Offer ID', value: offer.offerId },
          { label: 'Batch ID', value: offer.batchId },
          { label: 'Raw custody status', value: offer.status },
          { label: 'Sender wallet', value: offer.sender },
          { label: 'Distributor wallet', value: offer.distributor },
        ]}
      />
    </div>
  );
}

function custodyOfferPath(role: WorkspaceRole, offerId: string) {
  const page = role === 'distributor' ? 'intake' : 'transfers';
  return `${workspacePath(role, page)}?offerId=${encodeURIComponent(offerId)}`;
}

function offerStatusLabel(status: CustodyOffer['status']) {
  return (
    {
      REQUESTED: 'Awaiting acceptance',
      ACCEPTED: 'Accepted',
      SCHEDULED: 'Pickup arranged',
      REJECTED: 'Rejected',
      CANCELLED: 'Cancelled',
      DISPATCHED: 'In transit',
      RECEIVED: 'Received',
      EXPIRED: 'Expired',
    } satisfies Record<CustodyOffer['status'], string>
  )[status];
}

function IngredientCompanyProof({ role, requestId }: { role: WorkspaceRole; requestId: string }) {
  const [required, setRequired] = useState<string[]>([...COMPANY_REQUIRED_CLAIMS]);
  const [optional, setOptional] = useState<string[]>([]);
  const [purpose, setPurpose] = useState(
    'Verify requesting company identity before sharing ingredient evidence',
  );
  const [deadline, setDeadline] = useState('');
  const [status, setStatus] = useState<CompanyIdentityProofStatus>(),
    [error, setError] = useState(''),
    [busy, setBusy] = useState('');
  useEffect(() => {
    let active = true;
    void getCompanyIdentityProofStatus(requestId)
      .then((result) => {
        if (active) setStatus(result);
      })
      .catch((cause) => {
        if (active) setError(cause.message);
      });
    return () => {
      active = false;
    };
  }, [requestId]);
  const run = async (action: 'accept' | 'reject' | 'request', reason = '') => {
    setBusy(action);
    setError('');
    try {
      const normalized = normalizeCompanyRequestFields(required, optional);
      const result =
        action === 'accept'
          ? await verifyCompanyIdentityProof(requestId)
          : action === 'reject'
            ? await rejectCompanyIdentityProof(requestId, reason)
            : await requestCompanyIdentityProof(requestId, {
                purpose,
                requiredClaims: normalized.required,
                optionalClaims: normalized.optional,
                ...(deadline ? { expiresAt: Math.floor(Date.parse(deadline) / 1000) } : {}),
              });
      if (result.transaction && result.actorWallet)
        await submitProductionTransaction(result.transaction, result.actorWallet);
      setStatus({ ...result, ...(await getCompanyIdentityProofStatus(requestId)) });
    } catch (cause) {
      setError(reportError(cause, 'Company proof action failed.'));
    } finally {
      setBusy('');
    }
  };
  if (!status)
    return (
      <>
        {error && <Alert type="error" message={error} />}
        {!error && <LoadingIndicator page layout="detail" label="Loading request…" />}
      </>
    );
  if (role !== 'supplier') return <CompanyIdentityProofAction requestId={requestId} role={role} />;
  const canRequest = ['NOT_REQUESTED', 'EXPIRED'].includes(status.status);
  const outcome = canRequest
    ? {
        tone: 'default' as const,
        title: 'Not requested',
        message:
          'Ask the requesting company to prove its identity before you share ingredient evidence.',
      }
    : companyOutcome(status.status, 'The company', status.verifiedAt);
  return (
    <div className="evidence-panel">
      {error && <Alert type="error" message={error} />}
      {status.credential && (
        <SharedClaims
          values={status.credential}
          missing={status.missingClaims}
          undisclosed={status.undisclosedClaims}
        />
      )}
      <IssuerCard issuer={status.issuer} />
      {status.verification && <EvidenceVerificationSummary verification={status.verification} />}
      <EvidenceNextStep tone={outcome.tone} title={outcome.title} message={outcome.message}>
        {status.status === 'PRESENTED' && (
          <EvidenceDecision
            busy={busy}
            verification={status.verification}
            onVerify={() => {
              setBusy('verify');
              void getCompanyIdentityProofStatus(requestId)
                .then(setStatus)
                .catch((cause) => {
                  setError(cause.message);
                  setStatus((current) =>
                    current
                      ? { ...current, verification: evidenceVerificationFailure(cause) }
                      : current,
                  );
                })
                .finally(() => setBusy(''));
            }}
            recipient="the requesting company"
            onAccept={() => void run('accept')}
            onReject={(reason) => void run('reject', reason)}
          />
        )}
      </EvidenceNextStep>
      {canRequest && (
        <div className="evidence-request-form">
          <CompanyRequestFields
            required={required}
            optional={optional}
            onChange={(r, o) => {
              setRequired(r);
              setOptional(o);
            }}
          />
          <Input label="Purpose" value={purpose} onChange={setPurpose} maxLength={500} />
          <Input label="Deadline" type="datetime-local" value={deadline} onChange={setDeadline} />
          <div className="company-evidence-card__footer">
            <Btn
              loading={busy === 'request'}
              disabled={!purpose.trim() || Boolean(busy)}
              onClick={() => void run('request')}
            >
              {busy === 'request' ? 'Requesting…' : 'Request company proof'}
            </Btn>
          </div>
        </div>
      )}
      {status.checks?.length ? (
        <p className="evidence-panel__checks">Checks: {status.checks.join(' · ')}</p>
      ) : null}
    </div>
  );
}

/** Requester-side outcome of a company identity request, worded like ingredient evidence. */
function companyOutcome(status: string, company: string, verifiedAt?: string) {
  if (status === 'VERIFIED')
    return {
      tone: 'done' as const,
      title: 'Evidence accepted',
      message: verifiedAt
        ? `Accepted on ${new Date(verifiedAt).toLocaleString()}. No further action is required.`
        : 'No further action is required.',
    };
  if (status === 'PRESENTED' || status === 'SHARED')
    return {
      tone: 'default' as const,
      title: 'Evidence shared',
      message:
        'Review the shared fields and verification results, then accept or reject the evidence.',
    };
  if (status === 'REJECTED')
    return {
      tone: 'closed' as const,
      title: 'Evidence rejected',
      message: 'You rejected this evidence. No further action is possible.',
    };
  if (isClosed(status))
    return {
      tone: 'closed' as const,
      title: `Request ${proofStatusLabel(status).toLowerCase()}`,
      message: 'This request is closed. No further action is possible.',
    };
  return {
    tone: 'default' as const,
    title: 'Awaiting response',
    message: `Waiting for ${company} to respond.`,
  };
}

const RESOURCE_TYPE_LABELS: Record<string, string> = {
  CUSTODY_OFFER: 'Custody offer',
  ORDER: 'Order',
  SHIPMENT: 'Shipment',
  CUSTODY_POSITION: 'Custody position',
  CUSTODY_TRANSFER: 'Custody transfer',
};

function vpStatusVariant(status: CustodyVpRequest['status']) {
  if (status === 'VERIFIED') return 'verified' as const;
  if (status === 'EXPIRED' || status === 'REJECTED' || status === 'VERIFICATION_FAILED')
    return 'rejected' as const;
  if (status === 'REVOKED') return 'revoked' as const;
  if (status === 'SUBMITTED') return 'shared' as const;
  return 'pending' as const;
}

function vpClaimLabel(credentialKind: CustodyVpRequest['credentialKind'], key: string): string {
  if (credentialKind === 'INGREDIENT_BATCH') return ingredientClaimLabel(key);
  if (credentialKind === 'PRODUCT_BATCH') {
    return BATCH_EVIDENCE_CLAIMS.find((c) => c.id === key)?.label ?? productClaimLabel(key);
  }
  return friendlyClaim(key);
}

type UnifiedEvidenceItem =
  | { kind: 'company'; requestId: string; expiresAt: number; row: CompanyProofRequestRow }
  | { kind: 'custodyVp'; requestId: string; expiresAt: number; req: CustodyVpRequest };

function vpCategoryLabel(credentialKind: CustodyVpRequest['credentialKind']) {
  if (credentialKind === 'INGREDIENT_BATCH') return 'Ingredient batch credential';
  if (credentialKind === 'PRODUCT_BATCH') return 'Product batch credential';
  return 'Company credential';
}

/** A requested claim covers its own key and, for certifications, the per-item keys it expands to. */
function requestedCovers(requested: string[], key: string) {
  return (
    requested.includes(key) ||
    (requested.includes('certifications') && key.startsWith('certification_')) ||
    (requested.includes('certificationDocuments') && key.startsWith('certificationDocuments_'))
  );
}

function vpAlwaysClaims(credentialKind: CustodyVpRequest['credentialKind']): readonly string[] {
  if (credentialKind === 'INGREDIENT_BATCH') return INGREDIENT_ALWAYS_CLAIMS;
  if (credentialKind === 'PRODUCT_BATCH') return BATCH_DISPLAY_FIELDS;
  return COMPANY_ALWAYS_CLAIMS;
}

function vpStatusLabel(status: CustodyVpRequest['status']): string {
  if (status === 'REQUESTED') return 'Request pending';
  if (status === 'SUBMITTED') return 'Submitted';
  if (status === 'VERIFIED') return 'Verified';
  if (status === 'REJECTED') return 'Rejected';
  if (status === 'VERIFICATION_FAILED') return 'Verification failed';
  if (status === 'EXPIRED') return 'Expired';
  if (status === 'REVOKED') return 'Revoked';
  return friendlyCredentialStatus(status) ?? status;
}

function isVpClosed(req: CustodyVpRequest) {
  return (
    ['VERIFIED', 'REJECTED', 'VERIFICATION_FAILED', 'EXPIRED', 'REVOKED'].includes(req.status) ||
    req.expiresAt * 1000 <= Date.now()
  );
}

function vpRequestGroup(req: CustodyVpRequest, direction: 'received' | 'sent'): EvidenceGroup {
  if (isVpClosed(req)) return 'closed';
  if (direction === 'received' && req.status === 'REQUESTED') return 'action';
  if (direction === 'sent' && req.status === 'SUBMITTED') return 'action';
  return 'open';
}

function resolveVpCounterparty(
  req: CustodyVpRequest,
  direction: 'received' | 'sent',
  companies?: OrdersState['companies'],
) {
  const wallet = direction === 'received' ? req.requester : req.holderWallet;
  const rawRole = direction === 'received' ? req.requesterRole : req.holderRole;
  const roleLabel = formatRole(rawRole);
  const company = companies?.find((entry) => same(entry.wallet, wallet));
  const name = company?.companyName || roleLabel || shortWallet(wallet) || 'Counterparty';
  const meta = company?.companyName
    ? [roleLabel, shortWallet(wallet)].filter(Boolean).join(' · ')
    : shortWallet(wallet);
  return { wallet, roleLabel, name, meta, logoPath: company?.logoPath };
}

function vpResourceLink(
  role: WorkspaceRole,
  req: CustodyVpRequest,
): { label: string; to?: string } {
  const label = RESOURCE_TYPE_LABELS[req.resourceType] ?? formatRole(req.resourceType);
  if (role === 'admin') return { label };
  switch (req.resourceType) {
    case 'CUSTODY_OFFER':
      return {
        label,
        to: `${workspacePath(role, role === 'distributor' ? 'intake' : 'transfers')}?offerId=${encodeURIComponent(req.resourceId)}`,
      };
    case 'SHIPMENT':
      return {
        label,
        to: `${workspacePath(
          role,
          role === 'distributor'
            ? 'arrivals'
            : role === 'retailer'
              ? 'receive'
              : req.credentialKind === 'PRODUCT_BATCH'
                ? 'product-shipments'
                : 'shipments',
        )}?shipmentId=${encodeURIComponent(req.resourceId)}`,
      };
    case 'ORDER':
      return {
        label,
        to: `${workspacePath(role, role === 'supplier' ? 'requests' : 'orders')}?orderId=${encodeURIComponent(req.resourceId)}`,
      };
    case 'CUSTODY_POSITION':
      return {
        label,
        to: workspacePath(role, role === 'distributor' ? 'inventory' : 'transfers'),
      };
    case 'CUSTODY_TRANSFER':
      return {
        label,
        to: workspacePath(
          role,
          role === 'distributor'
            ? 'arrivals'
            : role === 'retailer'
              ? 'receive'
              : 'product-shipments',
        ),
      };
    default:
      return { label };
  }
}

function CustodyVpRequestRow({
  req,
  role,
  direction,
  actionable,
  companies,
  onOpen,
}: {
  req: CustodyVpRequest;
  role: WorkspaceRole;
  direction: 'received' | 'sent';
  actionable: boolean;
  companies?: OrdersState['companies'];
  onOpen: () => void;
}) {
  const counterparty = resolveVpCounterparty(req, direction, companies);
  const source = vpResourceLink(role, req);
  const verb = actionable ? 'Review' : 'Open';
  return (
    <tr className={actionable ? 'is-actionable' : undefined} onClick={onOpen}>
      <td>
        <span className="evidence-table__company">
          <CompanyAvatar name={counterparty.name} logoPath={counterparty.logoPath} size="sm" />
          <span>
            <strong>{counterparty.name}</strong>
            {counterparty.meta && <small>{counterparty.meta}</small>}
          </span>
        </span>
      </td>
      <td>
        <span className="evidence-table__stack">
          <strong>{vpCategoryLabel(req.credentialKind)}</strong>
          <small title={req.purpose}>{req.purpose}</small>
        </span>
      </td>
      <td>
        <span className="evidence-table__stack">
          <strong>{source.label}</strong>
          {source.to ? (
            <small>
              <Link
                to={source.to}
                onClick={(event) => event.stopPropagation()}
                style={{ color: 'var(--c-teal)', textDecoration: 'none' }}
              >
                Open {source.label.toLowerCase()} →
              </Link>
            </small>
          ) : (
            <small>{shortWallet(req.resourceId)}</small>
          )}
        </span>
      </td>
      <td>
        <span className="evidence-table__stack">
          <strong>
            {req.requestedClaims.length} {req.requestedClaims.length === 1 ? 'claim' : 'claims'}
          </strong>
          <small>{shortWallet(req.resourceId)}</small>
        </span>
      </td>
      <DeadlineCell dueAt={req.expiresAt} closed={isVpClosed(req)} />
      <td>
        <Badge label={vpStatusLabel(req.status)} variant={vpStatusVariant(req.status)} />
      </td>
      <td className="evidence-table__action">
        <Btn
          size="xs"
          variant={actionable ? 'primary' : 'outline'}
          aria-label={`${verb} custody VP request from ${counterparty.name}`}
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
        >
          {verb}
        </Btn>
      </td>
    </tr>
  );
}

type ConfirmedVpChange = Pick<CustodyVpRequest, 'status' | 'disclosedClaims'>;

function CustodyVpDetailCard({
  req,
  role,
  actor,
  companies,
  onConfirmed,
  onRefresh,
  refreshing = false,
}: {
  req: CustodyVpRequest;
  role: WorkspaceRole;
  actor: string;
  companies?: OrdersState['companies'];
  onConfirmed: (change: ConfirmedVpChange) => void;
  onRefresh?: () => Promise<unknown> | void;
  refreshing?: boolean;
}) {
  const isHolder = same(req.holderWallet, actor);
  const isRequester = same(req.requester, actor);
  const direction = isHolder ? 'received' : 'sent';
  const counterparty = resolveVpCounterparty(req, direction, companies);

  const [material, setMaterial] = useState<CustodyVpMaterial | null>(null);
  const [materialLoading, setMaterialLoading] = useState(isHolder && req.status === 'REQUESTED');
  const [selectedClaims, setSelectedClaims] = useState<string[]>([]);
  const [busy, setBusy] = useState<'approve' | 'reject' | 'verify' | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (!isHolder || req.status !== 'REQUESTED') {
      setMaterialLoading(false);
      return;
    }
    let cancelled = false;
    setMaterialLoading(true);
    setError('');
    void getCustodyCredentialVpMaterial(req.requestId)
      .then((loaded) => {
        if (cancelled) return;
        setMaterial(loaded);
        const alwaysSet = new Set(vpAlwaysClaims(req.credentialKind));
        const claimKeys = Object.keys(loaded.claims ?? {});
        const mandatoryKeys = claimKeys.filter((c) => alwaysSet.has(c));
        const requestedKeys = claimKeys.filter(
          (c) =>
            !alwaysSet.has(c) &&
            (req.requestedClaims.length === 0 || requestedCovers(req.requestedClaims, c)),
        );
        setSelectedClaims(Array.from(new Set([...mandatoryKeys, ...requestedKeys])));
      })
      .catch((cause) => {
        // Already answered: the list is catching up, so there is nothing to load or report.
        if (cancelled || (cause as { code?: string }).code === 'PRESENTATION_REQUEST_ANSWERED')
          return;
        setError(reportError(cause, 'Could not load credential material for this VP request.'));
      })
      .finally(() => {
        if (!cancelled) setMaterialLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isHolder, req.credentialKind, req.requestId, req.requestedClaims, req.status]);

  const handleApprove = async () => {
    if (!material) return;
    setBusy('approve');
    setError('');
    setNotice('');
    const progress = beginWorkflowProgress(
      [
        'Sign verifiable presentation',
        ...(material.bindingTransaction ? ['Confirm wallet binding'] : []),
        'Publish presentation response',
      ],
      0,
      'Sign the verifiable presentation in MetaMask',
    );
    try {
      const alwaysSet = new Set(alwaysClaims);
      const finalClaims = Array.from(
        new Set([
          ...Object.keys(material.claims ?? {}).filter((c) => alwaysSet.has(c)),
          ...selectedClaims,
        ]),
      );
      const presentation = await createWalletPresentation(
        material.sdJwt,
        finalClaims,
        material.walletContext,
      );
      progress.advance();
      await respondCustodyCredentialVp(
        req.requestId,
        presentation,
        actor,
        material.bindingTransaction,
      );
      setMaterial(null);
      setNotice('Verifiable presentation signed and submitted.');
      onConfirmed({ status: 'SUBMITTED' });
    } catch (cause) {
      setError(reportError(cause, 'Could not submit verifiable presentation.'));
    } finally {
      progress.finish();
      setBusy(null);
    }
  };

  const handleReject = async () => {
    setBusy('reject');
    setError('');
    setNotice('');
    const progress = beginWorkflowProgress([], 0, 'Confirm rejection in MetaMask');
    try {
      await rejectCustodyCredentialVp(req.requestId, actor);
      setMaterial(null);
      setNotice('Credential presentation request rejected.');
      onConfirmed({ status: 'REJECTED' });
    } catch (cause) {
      setError(reportError(cause, 'Could not reject presentation request.'));
    } finally {
      progress.finish();
      setBusy(null);
    }
  };

  const handleVerify = async () => {
    setBusy('verify');
    setError('');
    setNotice('');
    try {
      const res = await verifyCustodyCredentialVp(req.requestId, actor);
      if (res.status === 'VERIFIED') {
        setNotice('Verifiable presentation verified.');
        onConfirmed({ status: res.status, disclosedClaims: res.disclosedClaims });
      } else {
        setError(res.reason ?? `Verification status: ${res.status}`);
        void onRefresh?.();
      }
    } catch (cause) {
      setError(reportError(cause, 'Could not verify presentation.'));
    } finally {
      setBusy(null);
    }
  };

  const alwaysClaims = vpAlwaysClaims(req.credentialKind);
  const alwaysSet = new Set(alwaysClaims);
  const mandatoryKeys = material
    ? Object.keys(material.claims ?? {}).filter((key) => alwaysSet.has(key))
    : [];
  const selectableKeys = material
    ? Object.keys(material.claims ?? {}).filter(
        (key) =>
          !alwaysSet.has(key) &&
          (req.requestedClaims.length === 0 || requestedCovers(req.requestedClaims, key)),
      )
    : [];
  // Requested claims this credential has no value for are shown, never silently dropped.
  const unavailableKeys = material
    ? req.requestedClaims.filter(
        (claim) =>
          !alwaysSet.has(claim) &&
          !Object.keys(material.claims ?? {}).some((key) => requestedCovers([claim], key)),
      )
    : [];
  const source = vpResourceLink(role, req);
  const isCompany = req.credentialKind === 'COMPANY_ROLE';
  const HeaderIcon = isCompany ? Building2 : Package;
  const issuerDid =
    (typeof material?.claims?.issuerDid === 'string' && material.claims.issuerDid) ||
    (typeof req.disclosedClaims?.issuerDid === 'string' && req.disclosedClaims.issuerDid) ||
    '';
  const issuerName =
    (typeof material?.claims?.issuerName === 'string' && material.claims.issuerName) ||
    (typeof req.disclosedClaims?.issuerName === 'string' && req.disclosedClaims.issuerName) ||
    undefined;
  const issuer =
    material?.issuer ??
    req.issuer ??
    (issuerDid ? { did: issuerDid, name: issuerName } : undefined);
  const disclosedEntries = Object.entries(req.disclosedClaims ?? {}).filter(
    ([key]) =>
      ![
        'issuerDid',
        'issuerName',
        'credentialModel',
        'chainId',
        'batchRegistry',
        'credentialRegistry',
        'ecosystemId',
        'policyVersion',
        'credentialId',
        'credentialType',
        'vcVersion',
        'iss',
        'sub',
        'iat',
        'exp',
        'nbf',
        'jti',
      ].includes(key),
  );
  const readableDisclosed = disclosedEntries
    .filter(([key]) => !technicalClaim(key))
    .map(([key, value]) => ({
      label: vpClaimLabel(req.credentialKind, key),
      value:
        isRequester &&
        req.credentialKind === 'INGREDIENT_BATCH' &&
        /^(certification|quality)Documents_/.test(key) ? (
          <IngredientClaimValue
            name={key}
            value={value}
            label={false}
            notes={false}
            loadDocument={(documentId) => getCustodyCredentialVpDocument(req.requestId, documentId)}
          />
        ) : (
          (formatStructuredClaimValue(key, value) ?? 'Undisclosed')
        ),
    }));
  const technicalDisclosed = disclosedEntries
    .filter(([key]) => technicalClaim(key))
    .map(([key, value]) => ({
      label: vpClaimLabel(req.credentialKind, key),
      value: formatStructuredClaimValue(key, value) ?? '',
    }));
  const omittedRequestedKeys = material
    ? [...selectableKeys.filter((key) => !selectedClaims.includes(key)), ...unavailableKeys]
    : [];
  const disclosedKeySet = new Set(Object.keys(req.disclosedClaims ?? {}));
  const isClaimDisclosed = (claim: string) =>
    disclosedKeySet.has(claim) ||
    (claim === 'certifications' &&
      [...disclosedKeySet].some((k) => k.startsWith('certification_'))) ||
    (claim === 'certificationDocuments' &&
      [...disclosedKeySet].some((k) => k.startsWith('certificationDocuments_')));
  const omittedDisclosedClaims =
    (req.status === 'SUBMITTED' || req.status === 'VERIFIED') && req.disclosedClaims
      ? req.requestedClaims.filter((c) => !isClaimDisclosed(c))
      : [];

  const requestSummary = (
    <RequestSummary
      requester={{
        name: isHolder ? counterparty.name : 'Your company',
        wallet: isHolder ? req.requester : actor,
      }}
      provider={{
        name: isHolder ? 'Your company' : counterparty.name,
        wallet: isHolder ? actor : req.holderWallet,
      }}
      facts={[
        {
          label: 'Request for',
          value: source.to ? (
            <Link to={source.to} style={{ color: 'var(--c-teal)', fontWeight: 600 }}>
              {source.label} →
            </Link>
          ) : (
            source.label
          ),
        },
        {
          label: 'Request deadline',
          value: new Date(req.expiresAt * 1000).toLocaleString(),
        },
      ]}
      purpose={req.purpose}
      requested={req.requestedClaims.map((c) => ({
        claim: c,
        label: vpClaimLabel(req.credentialKind, c),
        required: true,
        tag: 'Requested',
        state:
          req.status === 'VERIFIED' || req.status === 'SUBMITTED'
            ? req.disclosedClaims && !isClaimDisclosed(c)
              ? ('notShared' as const)
              : ('shared' as const)
            : req.status === 'REJECTED'
              ? ('notShared' as const)
              : ('requested' as const),
      }))}
    />
  );

  return (
    <EvidenceDetailLayout
      aside={requestSummary}
      asideTitle="Request summary"
      asideIcon={ClipboardList}
    >
      <EvidenceSummaryCard
        icon={HeaderIcon}
        title={
          isHolder ? `Requested by ${counterparty.name}` : `Requested from ${counterparty.name}`
        }
        subtitle={counterparty.meta}
        context={vpCategoryLabel(req.credentialKind)}
        badges={
          <>
            {omittedDisclosedClaims.length > 0 && (
              <Badge variant="pending" label="Incomplete share" />
            )}
            <Badge variant={vpStatusVariant(req.status)} label={vpStatusLabel(req.status)} />
            {onRefresh && (
              <button
                type="button"
                className="information-request-refresh"
                aria-label="Refresh evidence request status"
                title="Refresh"
                disabled={refreshing}
                onClick={() => void onRefresh()}
              >
                <RefreshCw size={16} aria-hidden="true" />
              </button>
            )}
          </>
        }
      >
        <EvidenceOutcome
          tone={
            req.status === 'VERIFIED'
              ? 'done'
              : req.status === 'REJECTED' ||
                  req.status === 'EXPIRED' ||
                  req.status === 'VERIFICATION_FAILED'
                ? 'closed'
                : (isRequester && req.status === 'SUBMITTED') ||
                    (isHolder && req.status === 'REQUESTED')
                  ? 'action'
                  : 'waiting'
          }
          title={
            req.status === 'VERIFIED'
              ? 'Presentation verified'
              : req.status === 'SUBMITTED'
                ? isRequester
                  ? 'Ready to verify presentation'
                  : 'Presentation submitted'
                : req.status === 'REQUESTED'
                  ? isHolder
                    ? 'Review and select claims to disclose'
                    : 'Waiting for holder response'
                  : vpStatusLabel(req.status)
          }
          message={
            omittedDisclosedClaims.length > 0
              ? `Incomplete credential share — not shared: ${omittedDisclosedClaims.map((c) => vpClaimLabel(req.credentialKind, c)).join(', ')}.`
              : req.status === 'VERIFIED'
                ? 'Verification is complete. No further action is required for this request.'
                : req.status === 'SUBMITTED'
                  ? isRequester
                    ? 'The holder submitted a verifiable presentation. Verify it to complete this request.'
                    : 'Waiting for the requester to verify the submitted presentation.'
                  : req.status === 'REQUESTED'
                    ? isHolder
                      ? 'Choose the fields you want to share.'
                      : 'Waiting for the holder to respond.'
                    : 'This request is closed.'
          }
        />
      </EvidenceSummaryCard>

      {/* The server can overrule a confirmed action; no success line then. */}
      {notice && req.status !== 'REVOKED' && req.status !== 'VERIFICATION_FAILED' && (
        <Alert type="success" message={notice} />
      )}
      {error && <Alert type="error" message={error} />}

      {issuer?.did && (
        <IssuerCard
          issuer={issuer}
          mark={
            typeof req.disclosedClaims?.ecosystemName === 'string'
              ? `Ecosystem: ${req.disclosedClaims.ecosystemName}`
              : typeof req.disclosedClaims?.ecosystemId === 'string'
                ? `Ecosystem: ${req.disclosedClaims.ecosystemId}`
                : issuer.name
                  ? 'Verified issuer'
                  : undefined
          }
        />
      )}

      {disclosedEntries.length > 0 && (
        <EvidenceCard
          icon={ShieldCheck}
          title={isCompany ? 'Shared company information' : 'Shared credential information'}
          meta={`${disclosedEntries.length} ${disclosedEntries.length === 1 ? 'field' : 'fields'} shared`}
        >
          <FieldPairs rows fields={[...readableDisclosed, ...technicalDisclosed]} />
        </EvidenceCard>
      )}

      {isHolder && req.status === 'REQUESTED' && (
        <EvidenceCard icon={FileCheck2} title="Select claims to disclose">
          {materialLoading ? (
            <LoadingIndicator label="Loading credential claims…" />
          ) : (
            material && (
              <div style={{ display: 'grid', gap: '0.5rem' }}>
                {mandatoryKeys.map((key) => {
                  const formattedValue =
                    formatStructuredClaimValue(key, material.claims[key]) ?? '';
                  return (
                    <ClaimRow
                      key={key}
                      label={vpClaimLabel(req.credentialKind, key)}
                      value={formattedValue || 'Required'}
                      requirement="always"
                      requirementLabel="Required"
                      included
                      locked
                      technical={technicalClaim(key)}
                    />
                  );
                })}
                {selectableKeys.map((key) => {
                  const formattedValue =
                    formatStructuredClaimValue(key, material.claims[key]) ?? '';
                  return (
                    <ClaimRow
                      key={key}
                      label={vpClaimLabel(req.credentialKind, key)}
                      value={formattedValue || 'Undisclosed'}
                      requirement="required"
                      requirementLabel="Requested"
                      included={selectedClaims.includes(key)}
                      technical={technicalClaim(key)}
                      onToggle={() =>
                        setSelectedClaims((prev) =>
                          prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
                        )
                      }
                    />
                  );
                })}
                {unavailableKeys.map((key) => (
                  <ClaimRow
                    key={key}
                    label={vpClaimLabel(req.credentialKind, key)}
                    value="Not in this credential"
                    requirement="required"
                    requirementLabel="Requested"
                    included={false}
                    disabled
                  />
                ))}
                {mandatoryKeys.length === 0 &&
                  selectableKeys.length === 0 &&
                  unavailableKeys.length === 0 && (
                    <p
                      style={{
                        margin: 0,
                        fontSize: 'var(--text-body, 14px)',
                        color: 'var(--c-text2)',
                      }}
                    >
                      No selectable claims available for this credential.
                    </p>
                  )}
              </div>
            )
          )}
          {material && omittedRequestedKeys.length > 0 && (
            <Alert
              type="warning"
              message={`Incomplete credential share: ${omittedRequestedKeys.map((k) => vpClaimLabel(req.credentialKind, k)).join(', ')} ${omittedRequestedKeys.length === 1 ? 'is' : 'are'} not selected. You can still continue, and this response will be marked as an incomplete share.`}
            />
          )}
          <div
            style={{
              display: 'flex',
              justifyContent: 'flex-end',
              gap: '0.5rem',
              flexWrap: 'wrap',
              marginTop: '0.5rem',
            }}
          >
            <Btn
              size="sm"
              variant="danger"
              loading={busy === 'reject'}
              disabled={busy !== null}
              onClick={() => void handleReject()}
            >
              Reject
            </Btn>
            {material && (
              <Btn
                size="sm"
                loading={busy === 'approve'}
                disabled={busy !== null}
                onClick={() => void handleApprove()}
              >
                Approve &amp; disclose
              </Btn>
            )}
          </div>
        </EvidenceCard>
      )}

      {isRequester && req.status === 'SUBMITTED' && (
        <div
          style={{
            display: 'flex',
            justifyContent: 'flex-end',
            gap: '0.5rem',
            flexWrap: 'wrap',
          }}
        >
          <Btn
            size="sm"
            variant="danger"
            loading={busy === 'reject'}
            disabled={busy !== null}
            onClick={() => void handleReject()}
          >
            Reject
          </Btn>
          <Btn
            size="sm"
            loading={busy === 'verify'}
            disabled={busy !== null}
            onClick={() => void handleVerify()}
          >
            Verify &amp; approve
          </Btn>
        </div>
      )}
    </EvidenceDetailLayout>
  );
}
