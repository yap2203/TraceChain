import { getConnectedWalletProvider } from '../auth/metamask-connection';
import { useListState, useRecordId } from '../../components/ui/ListNavigation';
import { signCompanyPresentation } from '../production-flow/company-presentation';
import {
  CompanyRequestFields,
  normalizeCompanyRequestFields,
} from '../production-flow/CompanyRequestFields';
import {
  COMPANY_ALWAYS_CLAIMS,
  COMPANY_EVIDENCE_CLAIMS,
  COMPANY_REQUIRED_CLAIMS,
  toggleCompanyDisclosure,
} from '@tracechain/shared';
import { BackNavigation } from '../../components/ui/BackNavigation';
import { formatLocationLabel } from './location-format';
import { reportError } from '../../components/ui/feedback';
import { IssuerCard } from './EvidenceIdentity';
import { CompanyAlwaysVisible } from './EvidenceParts';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { authRequestScope, subscribeAuthRequestScope } from '../auth/auth-request-scope';
import { invalidateOperationalData } from '../blockchain/useOperationalData';
import { invalidateNavigationActions } from '../workspaces/action-counts';
import {
  trackRequest,
  forgetRequest,
  pendingRequestFor,
  useRequestReconciliation,
  type PendingRequest,
} from './request-reconciliation';
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { ClipboardList, RefreshCw } from 'lucide-react';
import { BrowserProvider, Contract } from 'ethers';
import { targetChainId } from '../../config/chain';
import { canSendBatch, sendPreparedBatch } from '../blockchain/wallet-batch';
import type { PreparedTransaction } from '../blockchain/blockchain.api';
import { submitProductionTransaction } from '../production-flow/production-flow.transaction';
import { beginWorkflowProgress } from '../blockchain/transaction-progress';
import {
  getOrders,
  prepareOrder,
  prepareLogistics,
  orderIdentity,
  invalidateOrderCaches,
  type OrdersState,
  type OrderRecord,
  type OrderListOptions,
} from './orders.api';
import {
  Alert,
  Badge,
  Btn,
  Card,
  Input,
  Modal,
  SelectField,
  T,
  TechnicalDetails,
} from '../workspaces/shared/ui';
import { workspacePath } from '../workspaces/workspace-paths';
import { OrderLifecycle } from './OrderLifecycle';
import type { WorkspaceRole } from '../workspaces/workspace-navigation';
import { getEvidenceDetails, prepareEvidenceRequest } from '../production-flow/production-flow.api';
import { CatalogueBrowser, CatalogueSkeleton } from './CatalogueBrowser';
import { SupplierStockSummary } from './SupplierStockSummary';
import { ReadModelStatus } from './ReadModelStatus';
import { ListPageHeader, ListToolbarLoading } from '../workspaces/shared/ui/ListPage';
import { EvidenceRequestModal } from './EvidenceRequestModal';
import { IngredientDeliveryPanel } from './IngredientDeliveryPanel';
import { ProductDeliveryPanel } from './ProductDeliveryPanel';
import { IngredientCredentialPanel, ProductCredentialPanel } from './ProductCredentialPanel';
import { getIngredientCredential, registerIngredientCredential } from './ingredient-credential.api';
import { getProductCredential, registerProductCredential } from './product-credential.api';
import { CatalogueImage, CompanyAvatar } from './CatalogueMedia';
import { ManufacturerIngredientOrderDetail } from './ManufacturerIngredientOrderDetail';
import {
  companyEvidenceStatus,
  nextAction,
  requestStatus,
  RequestsLoading,
  RequestsOverview,
} from './RequestsOverview';

const short = (value?: string) =>
  value ? `${value.slice(0, 10)}…${value.slice(-6)}` : 'Unavailable';
const same = (a: string, b: string) => a?.toLowerCase() === b?.toLowerCase();
const timestamp = (value: string | number) =>
  Number(value) ? new Date(Number(value) * 1000).toLocaleString() : 'Not recorded';
const now = () => Math.floor(Date.now() / 1000);
const orderError = (cause: unknown) => {
  const message = reportError(cause, 'Action failed.');
  if (/\b(rpc|provider)\b.*unavailable|unavailable.*\b(rpc|provider)\b/i.test(message))
    return 'Blockchain/RPC unavailable. Try again when the configured network is reachable.';
  if (/fetch failed|network error|order service is unavailable/i.test(message))
    return 'The order service is unavailable. Try again shortly.';
  return message;
};
/** Chain check for a batched approval; approval and release are atomic, so one answer covers both. */
async function isApproved(ordersAddress: string, orderId: string) {
  const orders = new Contract(
    ordersAddress,
    ['function requestDecision(bytes32) view returns (uint8, bytes32, string, uint64)'],
    new BrowserProvider(getConnectedWalletProvider()!),
  );
  const decision = await orders.getFunction('requestDecision')(orderId);
  return Number(decision[0]) === 1;
}

export function OrdersPage({
  role,
  initialOrderId = '',
  evidenceOnly = false,
  mode = 'combined',
  initialBatchId = '',
  fixedDirection,
}: {
  role: WorkspaceRole;
  initialOrderId?: string;
  evidenceOnly?: boolean;
  mode?: 'combined' | 'browse' | 'manage';
  initialBatchId?: string;
  fixedDirection?: 'sent' | 'received';
}) {
  const [data, setData] = useState<OrdersState>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  // The approval succeeded but its credential did not: a warning, never a failed approval.
  const [credentialWarning, setCredentialWarning] = useState<{
    orderId: string;
    message: string;
    retry: boolean;
  }>();
  const [busy, setBusy] = useState(false);
  const [requestPhase, setRequestPhase] = useState('');
  const [availableRequest, setAvailableRequest] = useState('');
  const scope = useSyncExternalStore(subscribeAuthRequestScope, authRequestScope, authRequestScope);
  const busyRef = useRef(false);
  const [tab, setTab] = useState(
    role === 'supplier' || evidenceOnly || mode === 'manage' ? 'orders' : 'catalogue',
  );
  const [direction, setDirection] = useListState<'sent' | 'received'>(
    'orders.direction',
    fixedDirection ?? 'sent',
  );
  const [selected, setSelected] = useRecordId('orderId', initialOrderId);
  const [listOptionsByDirection, setListOptionsByDirection] = useListState<
    Record<'sent' | 'received', OrderListOptions>
  >('orders.queries', {
    sent: { page: 1, pageSize: 10 },
    received: { page: 1, pageSize: 10 },
  });
  const listOptions = listOptionsByDirection[direction];
  const setListOptions = (update: (current: OrderListOptions) => OrderListOptions) => {
    setListOptionsByDirection((current) => ({
      ...current,
      [direction]: update(current[direction]),
    }));
  };
  const summaryList = !selected && !evidenceOnly && tab === 'orders' && role !== 'distributor';
  const loadGeneration = useRef(0);
  const listLoadStart = useRef<number | undefined>(undefined);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [pendingDecision, setPendingDecision] = useState<1 | 2>();
  const [decisionReason, setDecisionReason] = useState('');
  const [receiptConfirmed, setReceiptConfirmed] = useState(false);
  const [companyRequestOpen, setCompanyRequestOpen] = useState(false);
  useEffect(() => {
    setReceiptConfirmed(false);
    setCompanyRequestOpen(false);
    setCredentialWarning(undefined);
  }, [selected]);
  const [form, setForm] = useState<Record<string, string>>({
    quantity: '',
    unit: 'g',
  });
  const [confirmedDecision, setConfirmedDecision] = useState<{ orderId: string; status: number }>();
  const [identityMaterial, setIdentityMaterial] = useState<any>();
  const [optionalIdentityClaims, setOptionalIdentityClaims] = useState<string[]>([]);
  const [identitySelectedClaims, setIdentitySelectedClaims] = useState<string[]>([]);
  const [identityStatus, setIdentityStatus] = useState<any>();
  const [requiredClaims, setRequiredClaims] = useState<string[]>([...COMPANY_REQUIRED_CLAIMS]);
  const navigate = useNavigate();
  const change = (field: string) => (value: string) =>
    setForm((current) => ({ ...current, [field]: value }));
  const dataScope = useRef(scope);
  const appliedView = useRef('');
  const viewKey = JSON.stringify([summaryList, selected, listOptions, direction, role, mode]);
  const load = useCallback(
    async (refresh = true, verified = false) => {
      const ownerScope = authRequestScope();
      const generation = ++loadGeneration.current;
      if (summaryList) listLoadStart.current = performance.now();
      setLoading(true);
      setRefreshFailed(false);
      try {
        const result = await getOrders(
          summaryList ? 'order-list' : selected ? 'order-detail' : undefined,
          summaryList
            ? {
                ...listOptions,
                direction: role === 'supplier' ? 'received' : mode === 'manage' ? direction : 'all',
                refresh,
              }
            : selected
              ? { orderId: selected }
              : {},
        );
        if (ownerScope !== authRequestScope()) return;
        if (generation === loadGeneration.current) {
          const tracking =
            result.actor &&
            result.chainId &&
            result.ordersAddress &&
            pendingRequestFor({
              wallet: result.actor,
              chainId: result.chainId,
              contractAddress: result.ordersAddress,
            });
          dataScope.current = ownerScope;
          const preserveRows =
            !verified && tracking && appliedView.current === viewKey && !result.orders.length;
          setData((previous) =>
            preserveRows && previous?.orders.length
              ? {
                  ...previous,
                  readModel: previous.readModel
                    ? { ...previous.readModel, stale: true }
                    : undefined,
                }
              : result,
          );
          appliedView.current = viewKey;
          setError('');
        }
        return result;
      } catch (cause) {
        if (generation === loadGeneration.current) setRefreshFailed(true);
        throw cause;
      } finally {
        if (generation === loadGeneration.current) setLoading(false);
      }
    },
    [summaryList, selected, listOptions, direction, role, mode, scope],
  );
  const loadLatest = useRef(load);
  loadLatest.current = load;
  const binding =
    dataScope.current === scope && data?.actor && data.chainId && data.ordersAddress
      ? { wallet: data.actor, chainId: data.chainId, contractAddress: data.ordersAddress }
      : undefined;
  const reconciliation = useRequestReconciliation(binding, tab === 'orders', async (result) => {
    invalidateOrderCaches();
    invalidateOperationalData();
    invalidateNavigationActions();
    const refreshed = await loadLatest.current(true, true);
    if (!refreshed) throw new Error('The order view changed. Retry loading.');
    setAvailableRequest(result.order.orderId);
  });
  useEffect(() => {
    if (reconciliation.pending) invalidateNavigationActions();
  }, [reconciliation.pending, data]);
  useEffect(() => {
    setAvailableRequest('');
    setRequestPhase('');
    setBusy(false);
    busyRef.current = false;
  }, [scope]);
  useEffect(() => {
    let active = true;
    setData((current) =>
      dataScope.current === scope && summaryList && current?.pagination ? current : undefined,
    );
    setError('');
    load(false).catch((cause) => {
      if (active) setError(orderError(cause));
    });
    return () => {
      active = false;
      loadGeneration.current++;
    };
  }, [load]);
  useEffect(() => {
    if (data?.pagination && !loading && listLoadStart.current !== undefined) {
      if (typeof performance.measure === 'function')
        performance.measure('TraceChain Orders: usable list', {
          start: listLoadStart.current,
          end: performance.now(),
        });
      listLoadStart.current = undefined;
    }
  }, [data, loading]);
  useEffect(() => {
    if (!initialBatchId || !data) return;
    const entry = data.catalogue.find((item) =>
      item.batches?.some((batch: string) => same(batch, initialBatchId)),
    );
    if (!entry)
      setError(
        'This linked ingredient is not currently available in the registered Supplier records. Refresh or contact its Supplier.',
      );
  }, [initialBatchId, data]);
  useEffect(() => {
    if (!notice) return;
    const timeout = window.setTimeout(() => setNotice(''), 5000);
    return () => window.clearTimeout(timeout);
  }, [notice]);
  const run = async (operation: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    setCredentialWarning(undefined);
    const ownerScope = authRequestScope();
    try {
      await operation();
    } catch (cause) {
      if (ownerScope === authRequestScope()) setError(orderError(cause));
    } finally {
      if (ownerScope === authRequestScope()) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };
  const sign = async (transaction: PreparedTransaction) => {
    if (!getConnectedWalletProvider()) throw new Error('Connect MetaMask to sign this action.');
    if (BigInt(transaction.chainId) !== targetChainId)
      throw new Error('The prepared transaction targets a different chain.');
    if (!data?.actor) throw new Error('Refresh the authenticated company before signing.');
    await submitProductionTransaction(transaction, data.actor);
    setNotice('Transaction confirmed on-chain.');
    try {
      await load();
    } catch {
      throw new Error(
        'Transaction confirmed, but refresh failed. Refresh the page; do not repeat the transaction.',
      );
    }
  };
  const releaseDelivery = async (orderId: string) => {
    const prepared = await prepareLogistics({
      ...(releasesProduct
        ? { action: 'product-order-select', mode: 2, ...productRoute }
        : { action: 'arrange-delivery' }),
      operationId: crypto.randomUUID(),
      orderId,
    });
    await submitProductionTransaction(prepared.transaction, data!.actor);
  };
  const submit = (action: string, values: Record<string, unknown>) =>
    run(async () => {
      const ownerScope = authRequestScope();
      if (action === 'request' && binding && pendingRequestFor(binding)) {
        throw new Error(
          'A request is already being tracked. Open Orders and retry loading; do not submit again.',
        );
      }
      if (action === 'request') setRequestPhase('Preparing request…');
      const prepared = await prepareOrder({ ...values, action, operationId: crypto.randomUUID() });
      if (ownerScope !== authRequestScope()) return;
      if (action === 'request') {
        if (!binding || !prepared.resultId)
          throw new Error('Refresh the company and deployment before creating a request.');
        let pending: PendingRequest = {
          ...binding,
          requestId: prepared.resultId,
          itemId: String(values.itemId),
          stage: 'awaiting-wallet',
        };
        trackRequest(pending);
        setRequestPhase('Confirm request in MetaMask…');
        try {
          const receipt = await submitProductionTransaction(prepared.transaction, binding.wallet, {
            onSubmitted: (hash) => {
              pending = { ...pending, stage: 'submitted', transactionHash: hash };
              trackRequest(pending);
              if (ownerScope === authRequestScope())
                setRequestPhase('Waiting for transaction confirmation…');
            },
          });
          pending = {
            ...pending,
            stage: receipt?.status === 1 ? 'confirmed' : 'submitted',
            transactionHash: receipt?.hash ?? pending.transactionHash,
          };
          trackRequest(pending);
        } catch (cause) {
          const failure = cause as { code?: string; phase?: string };
          if (
            ['REJECTED', 'METAMASK_UNAVAILABLE', 'WRONG_NETWORK', 'WRONG_WALLET'].includes(
              failure.code ?? '',
            ) ||
            (failure.code === 'REVERTED' && failure.phase !== 'submission')
          ) {
            forgetRequest(pending);
            throw cause;
          }
          // A transport failure after submission is not proof of transaction failure.
          trackRequest({ ...pending, stage: 'submitted' });
        }
        if (ownerScope !== authRequestScope()) return;
        invalidateOrderCaches();
        invalidateOperationalData();
        invalidateNavigationActions();
        if (mode === 'browse') navigate(workspacePath(role, 'orders'));
        else {
          setTab('orders');
          setSelected('');
        }
        return;
      }
      await sign(prepared.transaction);
      if (action === 'approved-receipt') setReceiptConfirmed(false);
    });
  const recordedOrder = data?.orders.find((entry) => entry.orderId === selected);
  const order =
    recordedOrder &&
    confirmedDecision &&
    confirmedDecision.orderId === recordedOrder.orderId &&
    Number(recordedOrder.decision?.status) === 0
      ? {
          ...recordedOrder,
          decision: { ...recordedOrder.decision, status: confirmedDecision.status },
        }
      : recordedOrder;
  const item = data?.catalogue.find((entry) => entry.itemId === (order?.itemId ?? selected));
  const seller = !!order && !!data && same(order.seller, data.actor);
  const buyer = !!order && !!data && same(order.buyer, data.actor);
  const orderShipment = data?.logistics?.shipments.find(
    (entry) =>
      same(entry.orderId, order?.orderId) &&
      (same(entry.recipient, data.actor) || same(entry.sender, data.actor)),
  );
  const manufacturerIngredientDetail =
    !!order &&
    !!data &&
    role === 'manufacturer' &&
    mode === 'manage' &&
    buyer &&
    !evidenceOnly &&
    Number(item?.kind ?? 1) === 1;
  const ingredientCredential = order &&
    data &&
    Number(item?.kind) === 1 &&
    Number(order.decision?.status) === 1 &&
    (seller || buyer) &&
    !evidenceOnly && (
      <IngredientCredentialPanel
        key={order.orderId}
        orderId={order.orderId}
        actor={data.actor}
        seller={seller}
        revision={data}
        busy={busy}
        onDone={() => setCredentialWarning(undefined)}
        retry={!!credentialWarning?.retry && credentialWarning.orderId === order.orderId}
      />
    );
  // The contracts need a second seller transaction before the Distributor can dispatch.
  const releasesIngredient =
    !!order?.custodyOrder && !order.custodyOrder.arranged && !!data?.shipmentReviewSupported;
  const productRoute = {
    distributor: order?.details?.custodySource?.distributor,
    fromLocation: order?.details?.custodySource?.location,
    toLocation: order?.deliveryReceivingLocation ?? order?.details?.receivingLocation,
  };
  const releasesProduct =
    Object.values(productRoute).every(Boolean) &&
    !order?.productDelivery &&
    !!data?.productDeliverySupported;
  const releasesDelivery = releasesIngredient || releasesProduct;
  const activeOrder =
    !!order &&
    Number(order.status) < 3 &&
    Number(order.expiresAt) > now() &&
    Number(order.delivery?.stage) !== 6;
  const receiptOccurredAt = form.receivedAt ? Math.floor(Date.parse(form.receivedAt) / 1000) : 0;
  const managedOrders =
    data?.orders.filter((entry) =>
      role === 'distributor'
        ? same(entry.delivery?.distributor, data.actor)
        : role === 'supplier' || direction === 'received'
          ? same(entry.seller, data.actor)
          : same(entry.buyer, data.actor),
    ) ?? [];
  const availableItems =
    data?.catalogue.filter(
      (entry) =>
        !entry.archived &&
        (mode !== 'browse' || Number(entry.kind) === (role === 'retailer' ? 2 : 1)) &&
        (role !== 'manufacturer' || Number(entry.kind) === 1 || same(entry.seller, data.actor)) &&
        (role !== 'retailer' || Number(entry.kind) === 2),
    ) ?? [];
  const openTab = (value: string) => {
    setTab(value);
    setSelected('');
    setIdentityMaterial(undefined);
    setIdentityStatus(undefined);
  };
  const fields = {
    display: 'grid',
    gridTemplateColumns: 'repeat(2,minmax(0,1fr))',
    alignItems: 'start',
    gap: 12,
  } as const;
  const refreshIdentity = () =>
    run(async () => {
      if (order) setIdentityStatus(await orderIdentity(order.orderId, { action: 'status' }));
    });
  const catalogueHeader = (
    <ListPageHeader
      title={role === 'manufacturer' ? 'Supplier ingredients' : 'Browse products'}
      subtitle={
        role === 'manufacturer'
          ? 'Browse supplier ingredients, check stock, or request evidence.'
          : 'Browse products and send requests.'
      }
      icon={<ClipboardList size={30} />}
      status={
        <ReadModelStatus
          pending={!!reconciliation.pending}
          state={data}
          refreshing={loading}
          failed={refreshFailed}
        />
      }
      refreshDisabled={busy || loading}
      refreshLabel="Refresh data"
      onRefresh={() =>
        void run(async () => {
          await load();
        })
      }
    />
  );
  return (
    <div className="orders-page workspace-page">
      {mode === 'browse' && !evidenceOnly && !data && !initialBatchId && catalogueHeader}
      {(mode !== 'browse' || evidenceOnly) &&
        !selected &&
        !manufacturerIngredientDetail &&
        (!selected &&
        !evidenceOnly &&
        (mode === 'manage' || (role === 'supplier' && tab === 'orders')) ? (
          <ListPageHeader
            title="Orders"
            icon={<ClipboardList size={30} />}
            subtitle={
              role === 'supplier'
                ? 'Review requests from Manufacturers.'
                : role === 'retailer'
                  ? 'Track requests to Manufacturers.'
                  : fixedDirection === 'received'
                    ? 'Review requests from Retailers.'
                    : 'Track requests to Suppliers.'
            }
            status={
              <ReadModelStatus
                pending={!!reconciliation.pending}
                state={data}
                refreshing={!!data && loading}
                failed={refreshFailed}
              />
            }
            refreshDisabled={busy || loading}
            onRefresh={() =>
              void run(async () => {
                await load();
              })
            }
          />
        ) : (
          <header className="orders-page-header">
            <div>
              <h2 style={{ color: T.navy }}>
                <ClipboardList size={21} aria-hidden="true" />
                {evidenceOnly
                  ? 'Company evidence request'
                  : mode === 'manage'
                    ? role === 'distributor'
                      ? 'Ingredient deliveries'
                      : fixedDirection === 'received'
                        ? role === 'supplier'
                          ? 'Ingredient requests'
                          : 'Product requests'
                        : role === 'retailer'
                          ? 'Product requests'
                          : 'Ingredient requests'
                    : mode === 'browse'
                      ? role === 'retailer'
                        ? 'Browse products'
                        : 'Supplier ingredients'
                      : role === 'supplier'
                        ? evidenceOnly
                          ? 'Company evidence request'
                          : 'Incoming quantity requests'
                        : 'Browse & requests'}
              </h2>
              <p>
                {mode === 'manage'
                  ? role === 'distributor'
                    ? 'Review assigned deliveries and confirm physical pickup.'
                    : role === 'manufacturer' && fixedDirection !== 'received'
                      ? 'Track requests to Suppliers.'
                      : role === 'retailer'
                        ? 'Track requests to Manufacturers.'
                        : role === 'manufacturer'
                          ? 'Review requests from Retailers.'
                          : 'Review requests from Manufacturers.'
                  : mode === 'browse'
                    ? role === 'manufacturer'
                      ? 'Browse supplier ingredients, check stock, or request evidence.'
                      : 'Open an item to see its registered details or send a request.'
                    : role === 'supplier'
                      ? evidenceOnly
                        ? 'Manage company evidence linked to this request. Verification does not approve the order automatically.'
                        : 'Review quantity requests and approve or reject them.'
                      : 'Find products, request quantities and track delivery. No payments are processed.'}
              </p>
            </div>
            <div className="orders-page-header__actions">
              <ReadModelStatus
                pending={!!reconciliation.pending}
                state={data}
                refreshing={!!data && loading}
                failed={refreshFailed}
              />
              <Btn
                variant="outline"
                icon={<RefreshCw size={16} />}
                disabled={busy || loading}
                onClick={() =>
                  void run(async () => {
                    await load();
                  })
                }
              >
                {tab === 'orders' ? 'Refresh' : 'Refresh data'}
              </Btn>
            </div>
          </header>
        ))}
      {!selected && role !== 'supplier' && mode === 'combined' && !evidenceOnly && (
        <nav aria-label="Browse and requests" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <Btn
            variant={tab === 'catalogue' ? 'primary' : 'outline'}
            aria-pressed={tab === 'catalogue'}
            disabled={busy}
            onClick={() => openTab('catalogue')}
          >
            Browse items
          </Btn>
          <Btn
            variant={tab === 'orders' ? 'primary' : 'outline'}
            aria-pressed={tab === 'orders'}
            disabled={busy}
            onClick={() => openTab('orders')}
          >
            My requests
          </Btn>
        </nav>
      )}
      {error && <Alert type="error" message={error} />}
      {data?.ingredientDeliverySupported === false &&
        ['supplier', 'manufacturer', 'distributor'].includes(role) && (
          <Alert
            type="warning"
            message="Distributor ingredient delivery requires the updated contract suite. This deployment still uses the legacy request/receipt workflow. Deploy the new suite and update registry addresses before testing QR handoffs."
          />
        )}
      {notice && <Alert type="success" message={notice} />}
      {tab === 'orders' && reconciliation.pending && (
        <div role="status" className="space-y-2">
          <Alert
            type={reconciliation.error ? 'warning' : 'info'}
            message={
              reconciliation.error ??
              (reconciliation.pending.stage === 'confirmed'
                ? 'Request confirmed. Updating your orders…'
                : 'Checking your submitted request…')
            }
          />
          {reconciliation.error && (
            <Btn variant="outline" onClick={reconciliation.retry}>
              Retry loading
            </Btn>
          )}
          {reconciliation.pending.transactionHash &&
            reconciliation.pending.chainId === 11155111 && (
              <a
                href={`https://sepolia.etherscan.io/tx/${reconciliation.pending.transactionHash}`}
                target="_blank"
                rel="noreferrer"
              >
                View transaction
              </a>
            )}
          <TechnicalDetails
            fields={[
              { label: 'Request ID', value: reconciliation.pending.requestId },
              ...(reconciliation.pending.transactionHash
                ? [{ label: 'Transaction hash', value: reconciliation.pending.transactionHash }]
                : []),
            ]}
          />
        </div>
      )}
      {tab === 'orders' && availableRequest && !reconciliation.pending && (
        <Alert
          type="success"
          message={
            data?.orders.some((row) => same(row.orderId, availableRequest))
              ? 'Request available.'
              : 'Request available outside the current filters, direction or page.'
          }
        />
      )}
      {credentialWarning && <Alert type="warning" message={credentialWarning.message} />}
      {!data &&
        !error &&
        (tab === 'orders' ? (
          <>
            {!selected && !evidenceOnly && <ListToolbarLoading />}
            <RequestsLoading />
          </>
        ) : (
          <CatalogueSkeleton />
        ))}
      {data && role !== 'supplier' && tab === 'catalogue' && (
        <CatalogueBrowser
          listHeader={mode === 'browse' ? catalogueHeader : undefined}
          actor={data.actor}
          busy={busy}
          requestProgress={busy ? requestPhase : undefined}
          items={availableItems}
          initialBatchId={initialBatchId}
          role={role}
          onOpenEvidence={() => navigate(workspacePath(role, 'sent-requests'))}
          locations={data.locations.filter((location) => same(location.company, data.actor))}
          onRegisterLocation={(label) => submit('location', { label })}
          presentation={
            role === 'manufacturer' && mode === 'browse'
              ? {
                  hideIntro: true,
                  resultNoun: { singular: 'ingredient', plural: 'ingredients' },
                  ingredientStockLabels: {
                    supplier: 'At supplier',
                    distributor: 'At distributor',
                  },
                  custodyOnly: true,
                }
              : undefined
          }
          onQuantityRequest={(selectedItem, input) =>
            submit('request', {
              itemId: selectedItem.itemId,
              batchId: input.batchId ?? selectedItem.batches[0],
              kind: Number(selectedItem.kind),
              requestOnly: true,
              quantity: input.quantity,
              unit: selectedItem.unit,
              expiresAt: Math.floor(Date.parse(input.deadline) / 1000),
              evidenceRequired: false,
              note: input.note,
              ...(input.location ? { location: input.location } : {}),
              ...(input.positionId ? { positionId: input.positionId } : {}),
              ...(input.custodySource ? { custodySource: input.custodySource } : {}),
            })
          }
          onEvidenceRequest={(selectedItem, input) =>
            run(async () => {
              const prepared = await prepareEvidenceRequest({
                batchId: input.batchId,
                ...(Number(selectedItem.kind) === 2
                  ? { productBatchId: selectedItem.batches[0] }
                  : {}),
                operationId: crypto.randomUUID(),
                claims: input.claims,
                policy: input.policy,
                requiredClaims: input.requiredClaims,
                reason: input.reason,
                dueAt: new Date(input.deadline).toISOString(),
              });
              if (!prepared.transaction || !prepared.requestId)
                throw new Error('Information request could not be prepared.');
              await sign(prepared.transaction);
              setNotice(
                'Information requested. Open Information requests to review the Supplier response.',
              );
            })
          }
        />
      )}
      {data && selected && !order && (
        <section>
          <BackNavigation onClick={() => setSelected('')}>Back to orders</BackNavigation>
          <h2>Order unavailable</h2>
          <Alert
            type="warning"
            message="This order was not found or is not available to your company."
          />
        </section>
      )}
      {data && tab === 'orders' && (
        <>
          {mode === 'manage' &&
            role !== 'distributor' &&
            !order &&
            !fixedDirection &&
            !evidenceOnly && (
              <>
                <nav aria-label="Order direction" className="flex flex-wrap gap-[8px]">
                  <Btn
                    variant={direction === 'sent' ? 'primary' : 'outline'}
                    onClick={() => setDirection('sent')}
                  >
                    Sent to Suppliers
                  </Btn>
                  <Btn
                    variant={direction === 'received' ? 'primary' : 'outline'}
                    onClick={() => setDirection('received')}
                  >
                    Received from buyers
                  </Btn>
                </nav>
              </>
            )}
          {order && !evidenceOnly && !manufacturerIngredientDetail && (
            <div className="workspace-process-page-heading">
              <BackNavigation onClick={() => setSelected('')}>Back to orders</BackNavigation>
              <h3>Order request</h3>
              <p>Review the request, its current stage and the next required action.</p>
            </div>
          )}
          {!selected && !order && !evidenceOnly && (
            <RequestsOverview
              pending={!!reconciliation.pending}
              recordAvailable={!!availableRequest}
              actor={data.actor}
              direction={direction}
              catalogue={data.catalogue}
              orders={mode === 'manage' || role === 'supplier' ? managedOrders : data.orders}
              role={role}
              pagination={data.pagination}
              options={listOptions}
              onQueryChange={(options) => setListOptions((current) => ({ ...current, ...options }))}
              onView={(orderId) => {
                setSelected(orderId);
                setPendingDecision(undefined);
                setIdentityMaterial(undefined);
                setIdentityStatus(undefined);
              }}
            />
          )}
          {order && (
            <OrderDetailSurface plain={manufacturerIngredientDetail}>
              <div className={manufacturerIngredientDetail ? '' : 'request-detail-modal'}>
                {manufacturerIngredientDetail && (
                  <ManufacturerIngredientOrderDetail
                    data={data}
                    order={order}
                    item={item}
                    credential={ingredientCredential}
                    shipment={orderShipment}
                    busy={busy}
                    onBack={() => setSelected('')}
                    onRefresh={() =>
                      void run(async () => {
                        await load();
                        setNotice(
                          'Order refreshed. Changes recorded by other stakeholders are now shown.',
                        );
                      })
                    }
                    onOpenShipment={() =>
                      navigate(
                        workspacePath(role, 'shipments') +
                          '?' +
                          new URLSearchParams({
                            orderId: order.orderId,
                            ...(orderShipment?.shipmentId
                              ? { shipmentId: orderShipment.shipmentId }
                              : {}),
                          }),
                      )
                    }
                    onRespondEvidence={() =>
                      navigate(
                        workspacePath(role, 'requests') +
                          '?direction=received&orderId=' +
                          encodeURIComponent(order.orderId),
                      )
                    }
                  />
                )}
                {!evidenceOnly && !manufacturerIngredientDetail && (
                  <OrderLifecycle order={order} actor={data.actor} role={role} />
                )}
                {!manufacturerIngredientDetail && (
                  <section
                    className="request-detail-summary"
                    aria-label="Requested item and requester"
                  >
                    <CatalogueImage
                      path={item?.imagePath}
                      alt={`${item?.name ?? 'Ingredient'} catalogue image`}
                      category={item?.category}
                      large
                    />
                    <div>
                      <Badge
                        label={requestStatus(order, data.actor).label}
                        variant={requestStatus(order, data.actor).variant}
                      />
                      <h3>{item?.name ?? 'Requested item'}</h3>
                      <p>Batch reference: {item?.batchReference || 'Not disclosed'}</p>
                      <div className="request-detail-company">
                        <CompanyAvatar
                          name={
                            same(order.seller, data.actor)
                              ? (order.buyerName ?? 'Company name unavailable')
                              : (order.sellerName ?? 'Company name unavailable')
                          }
                          logoPath={
                            same(order.seller, data.actor)
                              ? order.buyerLogoPath
                              : order.sellerLogoPath
                          }
                          size="lg"
                        />
                        <div>
                          <span>
                            {same(order.seller, data.actor)
                              ? 'Requesting company'
                              : 'Supplying company'}
                          </span>
                          <strong>
                            {same(order.seller, data.actor)
                              ? (order.buyerName ?? 'Company name unavailable')
                              : (order.sellerName ?? 'Company name unavailable')}
                          </strong>
                        </div>
                      </div>
                    </div>
                  </section>
                )}
                {!manufacturerIngredientDetail && (
                  <dl className="request-detail-facts">
                    <div>
                      <dt>Requested quantity</dt>
                      <dd>
                        {order.requested} {item?.unit ?? ''}
                      </dd>
                    </div>
                    <div>
                      <dt>Submitted</dt>
                      <dd>{timestamp(order.createdAt ?? order.requestedAt)}</dd>
                    </div>
                    <div>
                      <dt>Response deadline</dt>
                      <dd>{timestamp(order.expiresAt)}</dd>
                    </div>
                    <div>
                      <dt>Company evidence</dt>
                      <dd>{companyEvidenceStatus(order)}</dd>
                    </div>
                  </dl>
                )}
                {evidenceOnly && (
                  <Alert type="info" message={`Next action: ${nextAction(order, data.actor)}`} />
                )}
                {!manufacturerIngredientDetail &&
                  buyer &&
                  mode === 'manage' &&
                  !evidenceOnly &&
                  order.identityChallenge &&
                  !/^0x0+$/.test(order.identityChallenge) && (
                    <Btn
                      variant="outline"
                      onClick={() =>
                        navigate(
                          workspacePath(role, 'requests') +
                            '?direction=received&orderId=' +
                            encodeURIComponent(order.orderId),
                        )
                      }
                    >
                      Respond to company evidence request
                    </Btn>
                  )}
                {!manufacturerIngredientDetail && (
                  <p>Private note: {order.details?.note || 'No note recorded'}</p>
                )}
                {!manufacturerIngredientDetail && ingredientCredential}
                {Number(item?.kind) === 2 &&
                  Number(order.decision?.status) === 1 &&
                  (seller || buyer) &&
                  !evidenceOnly && (
                    <ProductCredentialPanel
                      key={order.orderId}
                      onDone={() => setCredentialWarning(undefined)}
                      orderId={order.orderId}
                      actor={data.actor}
                      seller={seller}
                      revision={data}
                      busy={busy}
                    />
                  )}
                {Number(item?.kind) === 2 && Number(order.decision?.status) === 1 && (
                  <ProductDeliveryPanel
                    key={order.orderId}
                    data={data}
                    order={order}
                    item={item}
                    onChanged={async () => {
                      await load();
                    }}
                  />
                )}
                {order.custodyOrder && !manufacturerIngredientDetail && (
                  <section className="grid gap-[12px] rounded-lg border border-[var(--c-border)] p-[16px]">
                    <h3>Distributor warehouse fulfilment</h3>
                    <p>
                      Supplier → {order.custodyOrder.warehouseName || 'Distributor warehouse'} →
                      Manufacturer
                    </p>
                    <p>
                      Reserved at order placement: {order.requested} {item?.unit}. Dispatched:{' '}
                      {order.custodyOrder.dispatched} {item?.unit}. Physically received:{' '}
                      {order.custodyOrder.received} {item?.unit}.
                    </p>
                    <p>
                      {Number(order.decision?.status) === 1
                        ? order.custodyOrder.arranged === false
                          ? 'Supplier approved, but the delivery is not released yet. The Distributor can dispatch only after the Supplier releases it.'
                          : 'Supplier approved. The Distributor dispatches from the warehouse; the Manufacturer scans the shipment QR and confirms physical receipt.'
                        : Number(order.decision?.status) === 2
                          ? 'Supplier rejected. Undispatched stock is available again.'
                          : 'Awaiting Supplier approval. The requested quantity is reserved until rejection or expiry.'}
                    </p>
                    <Btn
                      variant="outline"
                      onClick={() =>
                        navigate(
                          workspacePath(role, 'shipments') +
                            '?orderId=' +
                            encodeURIComponent(order.orderId),
                        )
                      }
                    >
                      View shipments & receipt
                    </Btn>
                    {!evidenceOnly &&
                      seller &&
                      Number(order.decision?.status) === 1 &&
                      !order.custodyOrder.arranged &&
                      activeOrder && (
                        <Btn
                          disabled={busy || !data.shipmentReviewSupported}
                          onClick={() =>
                            void run(async () => {
                              await releaseDelivery(order.orderId);
                              await load();
                            })
                          }
                        >
                          Release delivery to Distributor
                        </Btn>
                      )}
                    {order.custodyOrder.arranged && (
                      <p>Delivery released. The Distributor can now record physical dispatch.</p>
                    )}
                  </section>
                )}
                {order.delivery && !order.custodyOrder && (
                  <IngredientDeliveryPanel
                    key={order.orderId}
                    data={data}
                    order={order}
                    item={item}
                    onChanged={async () => {
                      await load();
                    }}
                  />
                )}
                {buyer &&
                  role === 'manufacturer' &&
                  mode === 'manage' &&
                  !evidenceOnly &&
                  !order.delivery &&
                  !order.custodyOrder && (
                    <section className="orders-stage grid gap-[12px]">
                      <h3>Confirm ingredients received</h3>
                      <p>
                        Supplier decision:{' '}
                        {Number(order.decision?.status) === 1
                          ? 'Approved'
                          : Number(order.decision?.status) === 2
                            ? 'Rejected'
                            : order.decision
                              ? 'Awaiting approval'
                              : 'Unavailable — refresh the request'}
                      </p>
                      <p>
                        Supplier approved: {order.requested} {item?.unit}. Received so far:{' '}
                        {order.approvedReceivedQuantity ?? 'Unavailable'} {item?.unit}. Only
                        confirmed receipt adds stock for production.
                      </p>
                      {Number(order.decision?.status) !== 1 ? (
                        <Alert
                          type="info"
                          message="Receipt confirmation becomes available after the Supplier approves this quantity request."
                        />
                      ) : !data.approvedReceiptsSupported ? (
                        <Alert
                          type="warning"
                          message="Deploy the updated registry suite to enable receipt confirmation for approved requests."
                        />
                      ) : Number(item?.kind) !== 1 ? (
                        <Alert
                          type="warning"
                          message="Ingredient details are unavailable. Refresh before confirming receipt."
                        />
                      ) : (
                        activeOrder && (
                          <>
                            <SelectField
                              label="Receiving / production location"
                              loading={loading}
                              loadError={
                                refreshFailed ? 'Locations could not be refreshed.' : undefined
                              }
                              loadingLabel="Loading locations…"
                              emptyLabel="No registered locations"
                              onRetry={() => void load().catch((cause) => setError(cause.message))}
                              value={form.receiptLocation ?? ''}
                              onChange={change('receiptLocation')}
                              required
                              options={[
                                { value: '', label: 'Select your receiving location' },
                                ...data.locations
                                  .filter((location) => same(location.company, data.actor))
                                  .map((location) => ({
                                    value: location.location,
                                    label: formatLocationLabel(location, short(location.location)),
                                  })),
                              ]}
                            />
                            {!data.locations.some((location) =>
                              same(location.company, data.actor),
                            ) && (
                              <a href={workspacePath(role, 'profile')}>
                                Add a receiving location in Profile
                              </a>
                            )}
                            <Input
                              label={`Quantity received (${item?.unit})`}
                              type="number"
                              min="1"
                              max={(
                                BigInt(order.requested) -
                                BigInt(order.approvedReceivedQuantity ?? '0')
                              ).toString()}
                              step="1"
                              value={form.receiptQuantity ?? ''}
                              onChange={change('receiptQuantity')}
                              required
                            />
                            <Input
                              label="Actual receipt date and time"
                              type="datetime-local"
                              step="1"
                              value={form.receivedAt ?? ''}
                              onChange={change('receivedAt')}
                              required
                            />
                            <label className="flex items-start gap-[8px]">
                              <input
                                type="checkbox"
                                disabled={busy}
                                checked={receiptConfirmed}
                                onChange={(event) => setReceiptConfirmed(event.target.checked)}
                              />
                              I confirm these ingredients physically arrived at my receiving
                              location.
                            </label>
                            <Btn
                              disabled={
                                busy ||
                                !receiptConfirmed ||
                                !form.receiptLocation ||
                                !/^[1-9]\d*$/.test(form.receiptQuantity ?? '') ||
                                !form.receivedAt ||
                                !Number.isFinite(receiptOccurredAt) ||
                                receiptOccurredAt > now() ||
                                BigInt(form.receiptQuantity || '0') >
                                  BigInt(order.requested) -
                                    BigInt(order.approvedReceivedQuantity ?? '0')
                              }
                              onClick={() =>
                                void submit('approved-receipt', {
                                  orderId: order.orderId,
                                  quantity: form.receiptQuantity,
                                  location: form.receiptLocation,
                                  occurredAt: receiptOccurredAt,
                                })
                              }
                            >
                              Confirm receipt with MetaMask
                            </Btn>
                          </>
                        )
                      )}
                    </section>
                  )}
                {!manufacturerIngredientDetail && order.decision?.reason && (
                  <p>Seller decision reason: {order.decision.reason}</p>
                )}
                {!manufacturerIngredientDetail && (
                  <p>
                    {order.custodyOrder
                      ? 'Warehouse stock is reserved at request placement. Supplier approval permits Distributor dispatch; only Manufacturer physical receipt credits production stock.'
                      : order.delivery
                        ? 'Approval is separate from custody. Distributor pickup sets goods aside; only Manufacturer receipt credits usable production stock.'
                        : order.isRequestOnly || order.details?.requestOnly
                          ? 'This request does not reserve stock, dispatch goods or confirm delivery.'
                          : 'Earlier physical-flow records are preserved. Removing fulfilment controls does not undo any existing reservations or shipments.'}
                  </p>
                )}
                {seller && (role === 'supplier' || mode === 'manage') && !evidenceOnly && (
                  <>
                    {role === 'supplier' &&
                      data.supplierStock
                        ?.filter((stock) =>
                          same(
                            stock.batchId,
                            order.requestedBatch ??
                              (item?.batches?.length === 1 ? item.batches[0] : undefined),
                          ),
                        )
                        .map((stock) => <SupplierStockSummary key={stock.batchId} stock={stock} />)}
                    <h4>Available actions</h4>
                    <p>
                      Decision:{' '}
                      {Number(order.decision?.status) === 1
                        ? 'Approved'
                        : Number(order.decision?.status) === 2
                          ? 'Rejected'
                          : 'Awaiting review'}
                    </p>
                    {!order.decision && (
                      <Alert
                        type="warning"
                        message="Deploy the updated registry suite to enable order decisions. Existing records remain unchanged."
                      />
                    )}
                    <div className="request-detail-actions action-row">
                      <Btn
                        variant="outline"
                        disabled={!activeOrder}
                        onClick={() => {
                          setForm((current) => ({
                            ...current,
                            purpose:
                              current.purpose ||
                              'Verify the requesting company before approving this order',
                          }));
                          setCompanyRequestOpen(true);
                        }}
                      >
                        Request company evidence
                      </Btn>
                      {Number(order.decision?.status) === 0 && (
                        <>
                          <Btn
                            variant="danger"
                            disabled={
                              busy ||
                              !!pendingDecision ||
                              !activeOrder ||
                              !order.isRequestOnly ||
                              Number(order.decision?.status) !== 0
                            }
                            onClick={() => {
                              setError('');
                              setPendingDecision(2);
                              setDecisionReason('');
                            }}
                          >
                            Reject
                          </Btn>
                          <Btn
                            disabled={
                              busy ||
                              !!pendingDecision ||
                              !activeOrder ||
                              !order.isRequestOnly ||
                              Number(order.decision?.status) !== 0
                            }
                            onClick={() => {
                              setError('');
                              setPendingDecision(1);
                              setDecisionReason('Request approved');
                            }}
                          >
                            Approve
                          </Btn>
                        </>
                      )}
                    </div>
                    {pendingDecision && Number(order.decision?.status) === 0 && (
                      <Modal
                        title={pendingDecision === 1 ? 'Approve request' : 'Reject request'}
                        onClose={() => {
                          if (!busy) setPendingDecision(undefined);
                        }}
                      >
                        {error && <Alert type="error" announce={false} message={error} />}
                        <p>
                          {pendingDecision === 1 && releasesDelivery
                            ? 'Approving also releases the delivery to the Distributor. MetaMask asks once if your wallet can combine both, and may offer to upgrade it to a smart account; that is your choice. Otherwise it asks twice. No stock moves yet.'
                            : 'Records your decision. No payment or stock movement.'}
                        </p>
                        {pendingDecision === 1 && [1, 2].includes(Number(item?.kind)) && (
                          <p>
                            Where {Number(item?.kind) === 1 ? 'Ingredient' : 'Product'} Credentials
                            are supported, MetaMask then asks once more to register this
                            order&apos;s credential.
                          </p>
                        )}
                        <Input
                          label="Decision reason"
                          value={decisionReason}
                          onChange={setDecisionReason}
                          required
                          maxLength={1000}
                        />
                        <div className="request-detail-actions action-row">
                          <Btn
                            variant="outline"
                            disabled={busy}
                            onClick={() => setPendingDecision(undefined)}
                          >
                            Cancel
                          </Btn>
                          <Btn
                            variant={pendingDecision === 2 ? 'danger' : 'primary'}
                            loading={busy}
                            disabled={busy || !decisionReason.trim()}
                            onClick={() =>
                              void run(async () => {
                                const release = pendingDecision === 1 && releasesDelivery;
                                const progress = release
                                  ? beginWorkflowProgress(['Approve request', 'Release delivery'])
                                  : undefined;
                                let releaseFailed = false;
                                let releaseReason = '';
                                try {
                                  const wallet = getConnectedWalletProvider();
                                  const batch =
                                    release && !!wallet && (await canSendBatch(wallet, data.actor));
                                  const prepared = await prepareOrder({
                                    action: 'decide-request',
                                    operationId: crypto.randomUUID(),
                                    orderId: order.orderId,
                                    decision: pendingDecision,
                                    reason: decisionReason.trim(),
                                    ...(batch ? { withRelease: true } : {}),
                                  });
                                  const batched =
                                    batch &&
                                    !!prepared.releaseTransaction &&
                                    (await sendPreparedBatch(
                                      wallet!,
                                      data.actor,
                                      [prepared.transaction, prepared.releaseTransaction],
                                      () => isApproved(prepared.transaction.to, order.orderId),
                                    )) === 'confirmed';
                                  // Asked and got none: the server says this order needs no release.
                                  const noRelease = batch && !prepared.releaseTransaction;
                                  if (!batched)
                                    await submitProductionTransaction(
                                      prepared.transaction,
                                      data.actor,
                                    );
                                  progress?.advance();
                                  if (batched || noRelease) progress?.advance();
                                  setConfirmedDecision({
                                    orderId: order.orderId,
                                    status: pendingDecision,
                                  });
                                  setPendingDecision(undefined);
                                  if (release && !batched && !noRelease) {
                                    try {
                                      await releaseDelivery(order.orderId);
                                      progress?.advance();
                                    } catch (cause) {
                                      releaseFailed = true;
                                      releaseReason = (cause as Error).message;
                                    }
                                  }
                                } finally {
                                  progress?.finish();
                                }
                                // A separate transaction: the server needs the approval on-chain first.
                                let credentialFailure = '';
                                let credentialRetry = false;
                                if (pendingDecision === 1 && [1, 2].includes(Number(item?.kind))) {
                                  const ingredient = Number(item?.kind) === 1;
                                  const name = ingredient
                                    ? 'Ingredient Credential'
                                    : 'Product Credential';
                                  const register = ingredient
                                    ? registerIngredientCredential
                                    : registerProductCredential;
                                  try {
                                    // An unreadable status still tries; the server refuses what it cannot issue.
                                    const credential = await (
                                      ingredient ? getIngredientCredential : getProductCredential
                                    )(order.orderId).catch(() => undefined);
                                    if (
                                      credential?.supported !== false &&
                                      credential?.productTransferable !== false &&
                                      credential?.ingredientSourceValid !== false &&
                                      [undefined, 'NOT_ISSUED', 'PENDING'].includes(
                                        credential?.status,
                                      )
                                    )
                                      await register(order.orderId, data.actor).catch(
                                        async (cause) => {
                                          // The API can lag a block; a refusal opened no prompt.
                                          if (cause.code !== 'ORDER_NOT_APPROVED') throw cause;
                                          await new Promise((resolve) =>
                                            setTimeout(resolve, 3_000),
                                          );
                                          await register(order.orderId, data.actor);
                                        },
                                      );
                                  } catch (cause) {
                                    const failure = cause as Error & {
                                      code?: string;
                                      confirmationSucceeded?: boolean;
                                    };
                                    if (failure.confirmationSucceeded)
                                      credentialFailure = failure.message;
                                    else if (failure.code === 'ORDER_NOT_APPROVED')
                                      credentialFailure = `Request approved. The approval is still being confirmed; use Retry under ${name} shortly.`;
                                    else if (
                                      !failure.code?.endsWith('_CREDENTIAL_UPGRADE_REQUIRED')
                                    )
                                      credentialFailure = `Request approved, but the ${name} is not registered. Retry it under ${name}; do not approve again. ${failure.message}`;
                                    credentialRetry = !failure.confirmationSucceeded;
                                  }
                                }
                                if (credentialFailure)
                                  setCredentialWarning({
                                    orderId: order.orderId,
                                    message: credentialFailure,
                                    retry: credentialRetry,
                                  });
                                try {
                                  await load();
                                } catch {
                                  throw new Error(
                                    'Order decision confirmed. Refresh records; do not repeat approval.',
                                  );
                                }
                                if (releaseFailed)
                                  throw new Error(
                                    `Request approved, but the delivery was not released. Choose "Release delivery to Distributor" to retry. ${releaseReason}`,
                                  );
                                setNotice('Decision recorded. Dispatch is separate.');
                              })
                            }
                          >
                            Confirm {pendingDecision === 1 ? 'approval' : 'rejection'}
                          </Btn>
                        </div>
                      </Modal>
                    )}
                  </>
                )}
                {!manufacturerIngredientDetail && (
                  <TechnicalDetails
                    fields={[
                      { label: 'Request ID', value: order.orderId },
                      { label: 'Batch ID', value: item?.batches?.[0] ?? '' },
                      { label: 'Requester wallet', value: order.buyer },
                      { label: 'Recipient wallet', value: order.seller },
                      {
                        label: 'Transaction identifier',
                        value: order.transactionHash ?? order.txHash ?? '',
                      },
                    ]}
                  />
                )}
                {(seller || buyer) && activeOrder && evidenceOnly && (
                  <details className="orders-stage" open>
                    <summary>Company identity evidence</summary>
                    <p>
                      Seller requests a proof → buyer previews and approves sharing → seller
                      verifies and records the result. This can happen before ingredient evidence is
                      shared.
                    </p>
                    <p>
                      Request necessary company claims. The presenter chooses optional claims in an
                      authority-signed selective proof linked to its current Company Role
                      Credential. Company name and role are always requested; other fields are
                      shared only if requested. This does not grant access to ingredient evidence.
                    </p>
                    {seller && (
                      <>
                        <div style={fields}>
                          <Input
                            label="Identity proof purpose"
                            value={form.purpose ?? ''}
                            onChange={change('purpose')}
                            maxLength={500}
                          />
                          <Input
                            label="Identity proof deadline"
                            type="datetime-local"
                            value={form.identityDeadline ?? ''}
                            onChange={change('identityDeadline')}
                          />
                        </div>

                        <CompanyRequestFields
                          required={requiredClaims}
                          optional={optionalIdentityClaims}
                          onChange={(required, optional) => {
                            setRequiredClaims(required);
                            setOptionalIdentityClaims(optional);
                          }}
                        />
                        <Btn
                          disabled={busy || !form.purpose?.trim() || !form.identityDeadline}
                          onClick={() =>
                            void run(async () => {
                              const claims = normalizeCompanyRequestFields(
                                requiredClaims,
                                optionalIdentityClaims,
                              );
                              const result = await orderIdentity(order.orderId, {
                                action: 'request',
                                purpose: form.purpose,
                                expiresAt: Math.floor(Date.parse(form.identityDeadline) / 1000),
                                required: false,
                                requiredClaims: claims.required,
                                optionalClaims: claims.optional,
                              });
                              await sign(result.transaction);
                            })
                          }
                        >
                          Request company identity proof
                        </Btn>
                        <Btn
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              const result = await orderIdentity(order.orderId, {
                                action: 'verify',
                              });
                              if (result.transaction) await sign(result.transaction);
                              else
                                setNotice(
                                  'Company identity verification is already recorded on-chain.',
                                );
                              setIdentityStatus(
                                await orderIdentity(order.orderId, { action: 'status' }),
                              );
                            })
                          }
                        >
                          Verify company identity & record result
                        </Btn>
                      </>
                    )}
                    <Btn disabled={busy} onClick={refreshIdentity}>
                      Check identity status
                    </Btn>
                    {identityStatus && (
                      <p role="status">
                        Identity proof: {identityStatus.status}. {identityStatus.checks?.join(', ')}
                      </p>
                    )}
                    <IssuerCard issuer={identityMaterial?.issuer ?? identityStatus?.issuer} />
                    {identityStatus?.credential && (
                      <dl>
                        {Object.entries(identityStatus.credential).map(([key, value]) => (
                          <div key={key}>
                            <dt>{key}</dt>
                            <dd style={{ overflowWrap: 'anywhere' }}>{String(value)}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                    {buyer && (
                      <>
                        <Btn
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              const material = await orderIdentity(order.orderId, {
                                action: 'material',
                              });
                              setIdentitySelectedClaims([
                                ...new Set<string>([
                                  ...(material.requiredClaims ?? []),
                                  ...(material.lockedClaims ?? []),
                                ]),
                              ]);
                              setIdentityMaterial(material);
                            })
                          }
                        >
                          Preview requested Company Role VP
                        </Btn>
                        <Btn
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              const result = await orderIdentity(order.orderId, {
                                action: 'decline',
                              });
                              if (result.transaction && result.actorWallet)
                                await submitProductionTransaction(
                                  result.transaction,
                                  result.actorWallet,
                                );
                              setIdentityStatus(
                                await orderIdentity(order.orderId, { action: 'status' }),
                              );
                            })
                          }
                        >
                          Decline identity request
                        </Btn>
                      </>
                    )}
                    {identityMaterial && (
                      <>
                        <Alert
                          type="warning"
                          message={
                            identityMaterial.format === 'COMPANY_IDENTITY_SD_JWT'
                              ? 'Select the claims to share. Locked claims and the cryptographic binding remain visible. This authority-derived proof references your existing credential; it does not alter that credential.'
                              : 'Full disclosure: this legacy request shares the entire signed Company Role Credential. Optional fields cannot be hidden in this format.'
                          }
                        />
                        <p>
                          Verifier: {short(identityMaterial.audience)} · Purpose:{' '}
                          {identityMaterial.purpose} · Expires:{' '}
                          {timestamp(identityMaterial.expiresAt)}
                        </p>
                        <dl>
                          {Object.entries(
                            identityMaterial.claims ??
                              identityMaterial.credential.credentialSubject,
                          ).map(([key, value]) => (
                            <div key={key}>
                              <dt>{key}</dt>
                              {identityMaterial.format === 'COMPANY_IDENTITY_SD_JWT' && (
                                <label>
                                  <input
                                    type="checkbox"
                                    aria-label={`Share ${key}`}
                                    checked={identitySelectedClaims.includes(key)}
                                    disabled={(
                                      identityMaterial.lockedClaims ??
                                      identityMaterial.requiredClaims
                                    ).includes(key)}
                                    onChange={(event) =>
                                      setIdentitySelectedClaims((current) =>
                                        toggleCompanyDisclosure(current, key, event.target.checked),
                                      )
                                    }
                                  />
                                  {(
                                    identityMaterial.lockedClaims ?? COMPANY_ALWAYS_CLAIMS
                                  ).includes(key)
                                    ? 'Always included'
                                    : identityMaterial.requiredClaims.includes(key)
                                      ? 'Required by this request'
                                      : 'Optional'}
                                </label>
                              )}
                              <dd style={{ overflowWrap: 'anywhere' }}>{String(value)}</dd>
                            </div>
                          ))}
                        </dl>
                        {identityMaterial.format === 'COMPANY_IDENTITY_SD_JWT' &&
                          identityMaterial.requiredClaims.some(
                            (key: string) =>
                              identityMaterial.claims?.[key] &&
                              !identitySelectedClaims.includes(key),
                          ) && (
                            <Alert
                              type="warning"
                              message="You are not sharing every required field. The requester will see the proof as incomplete and may reject it."
                            />
                          )}
                        {identityMaterial.ecosystemId && (
                          <CompanyAlwaysVisible ecosystemId={identityMaterial.ecosystemId} />
                        )}
                        {identityMaterial.binding && (
                          <TechnicalDetails
                            fields={Object.entries(identityMaterial.binding).map(
                              ([label, value]) => ({ label, value: String(value) }),
                            )}
                          />
                        )}
                        {identityMaterial.format === 'COMPANY_IDENTITY_SD_JWT' &&
                          identityMaterial.requiredClaims.some(
                            (key: string) => !identityMaterial.claims?.[key],
                          ) && (
                            <Alert
                              type="warning"
                              message="A required signed field is unavailable. Request an authorized replacement credential or decline; profile fields cannot supply a missing signed claim."
                            />
                          )}
                        <Btn
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              const presentation = await signCompanyPresentation(
                                identityMaterial,
                                // Only claims in the previewed material may be presented.
                                identitySelectedClaims.filter(
                                  (key) =>
                                    !identityMaterial.claims || key in identityMaterial.claims,
                                ),
                              );
                              const result = await orderIdentity(order.orderId, {
                                action: 'present',
                                presentation,
                              });
                              if (result.transaction) await sign(result.transaction);
                              setIdentityMaterial(undefined);
                              setIdentityStatus({ status: 'PRESENTED' });
                            })
                          }
                        >
                          Approve selected claims & send proof
                        </Btn>
                      </>
                    )}
                  </details>
                )}

                {!activeOrder && (
                  <p>
                    This request is closed or expired. Its record remains available for reference.
                  </p>
                )}
              </div>
            </OrderDetailSurface>
          )}
        </>
      )}
      {companyRequestOpen && data && order && (
        <EvidenceRequestModal
          evidenceType="Company identity"
          requester={
            data.companies?.find((company) => same(company.wallet, order.seller))?.companyName ??
            'Your company'
          }
          requesterRole={
            data.companies?.find((company) => same(company.wallet, order.seller))?.role ?? data.role
          }
          recipient={
            data.companies?.find((company) => same(company.wallet, order.buyer))?.companyName ??
            'Requesting company'
          }
          recipientRole={data.companies?.find((company) => same(company.wallet, order.buyer))?.role}
          reference={order.orderId}
          catalogue={COMPANY_EVIDENCE_CLAIMS}
          configuration={<p>Company name and approved role are always required.</p>}
          required={requiredClaims}
          optional={optionalIdentityClaims}
          purpose={form.purpose ?? ''}
          deadline={form.identityDeadline ?? ''}
          contextDeadline={Number(order.expiresAt)}
          contextDeadlineLabel="order"
          busy={busy}
          separationNote="Evidence sharing does not approve the order or move stock."
          onClose={() => setCompanyRequestOpen(false)}
          onChange={(value) => {
            const claims = normalizeCompanyRequestFields(value.required, value.optional);
            setRequiredClaims(claims.required);
            setOptionalIdentityClaims(claims.optional);
            setForm((current) => ({
              ...current,
              purpose: value.purpose,
              identityDeadline: value.deadline,
            }));
          }}
          onSubmit={() =>
            void run(async () => {
              const claims = normalizeCompanyRequestFields(requiredClaims, optionalIdentityClaims);
              const result = await orderIdentity(order.orderId, {
                action: 'request',
                purpose: form.purpose,
                expiresAt: Math.floor(Date.parse(form.identityDeadline) / 1000),
                required: false,
                requiredClaims: claims.required,
                optionalClaims: claims.optional,
              });
              await sign(result.transaction);
              setCompanyRequestOpen(false);
              setNotice('Company evidence requested. The buyer can now review and respond.');
            })
          }
        />
      )}
    </div>
  );
}

function OrderDetailSurface({ plain = false, children }: { plain?: boolean; children: ReactNode }) {
  return plain ? (
    <>{children}</>
  ) : (
    <section aria-label="Order details">
      <Card>{children}</Card>
    </section>
  );
}
