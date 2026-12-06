import type { OrderCredentialDetail } from './order-credential.api';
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
import { reconcileRecord } from '../blockchain/reconcile-record';
import { TransactionSyncBanner } from './TransactionSyncBanner';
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
import { targetChainId } from '../../config/chain';
import type { PreparedTransaction } from '../blockchain/blockchain.api';
import { submitProductionTransaction } from '../production-flow/production-flow.transaction';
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
import { OrderDetailLayout, OrderDetailRegion } from './OrderDetailLayout';
import { orderSellerWording } from './order-wording';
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
import { OptionalCompanyVcSection, OptionalCompanyVcSelector } from './OptionalCompanyVcSection';
import { CredentialPanelWithModal } from './CredentialPanelWithModal';
import { attachCompanyCredential } from './orders.api';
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
  const [batchPreview, setBatchPreview] = useState<OrderCredentialDetail>();
  const resolveBatchPreview = useCallback(
    (value: OrderCredentialDetail) => setBatchPreview(value),
    [],
  );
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
  const browseView = !selected && !evidenceOnly && tab === 'catalogue' && role !== 'distributor';
  const loadGeneration = useRef(0);
  const decisionSyncController = useRef<AbortController | null>(null);
  useEffect(() => () => decisionSyncController.current?.abort(), []);
  const listLoadStart = useRef<number | undefined>(undefined);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [pendingDecision, setPendingDecision] = useState<1 | 2>();
  const [decisionReason, setDecisionReason] = useState('');
  const [approvalVc, setApprovalVc] = useState<{ attach: boolean; credentialId: string | null }>({
    attach: false,
    credentialId: null,
  });
  const [receiptConfirmed, setReceiptConfirmed] = useState(false);
  const [companyRequestOpen, setCompanyRequestOpen] = useState(false);
  useEffect(() => {
    setReceiptConfirmed(false);
    setCompanyRequestOpen(false);
  }, [selected]);
  const [form, setForm] = useState<Record<string, string>>({
    quantity: '',
    unit: 'g',
  });
  const [confirmedDecision, setConfirmedDecision] = useState<{
    orderId: string;
    status: number;
    txHash?: string;
    timedOut?: boolean;
  }>();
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
  const viewKey = JSON.stringify([
    summaryList,
    browseView,
    selected,
    listOptions,
    direction,
    role,
    mode,
  ]);
  const load = useCallback(
    async (refresh = true, verified = false) => {
      const ownerScope = authRequestScope();
      const generation = ++loadGeneration.current;
      if (summaryList) listLoadStart.current = performance.now();
      setLoading(true);
      setRefreshFailed(false);
      try {
        const result = await getOrders(
          summaryList
            ? 'order-list'
            : browseView
              ? 'browse'
              : selected
                ? 'order-detail'
                : undefined,
          summaryList
            ? {
                ...listOptions,
                direction: role === 'supplier' ? 'received' : mode === 'manage' ? direction : 'all',
                refresh,
              }
            : browseView
              ? { refresh }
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
  const submit = (
    action: string,
    values: Record<string, unknown>,
    attachCredentialId?: string | null,
  ) =>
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
        let receiptBlockNumber: number | undefined;
        try {
          const receipt = await submitProductionTransaction(prepared.transaction, binding.wallet, {
            onSubmitted: (hash) => {
              pending = { ...pending, stage: 'submitted', transactionHash: hash };
              trackRequest(pending);
              if (ownerScope === authRequestScope())
                setRequestPhase('Waiting for transaction confirmation…');
            },
          });
          receiptBlockNumber = receipt?.blockNumber;
          pending = {
            ...pending,
            stage: receipt?.status === 1 ? 'confirmed' : 'submitted',
            transactionHash: receipt?.hash ?? pending.transactionHash,
          };
          trackRequest(pending);
          if (attachCredentialId && receipt?.status === 1) {
            if (ownerScope === authRequestScope())
              setRequestPhase('Confirm Company Role VC attachment in MetaMask…');
            await attachCompanyCredential({
              target: 0,
              resourceId: prepared.resultId,
              credentialId: attachCredentialId,
              actor: binding.wallet,
            });
          }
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
        invalidateNavigationActions(undefined, receiptBlockNumber);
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
  const buyerOrderDetail =
    !!order &&
    !!data &&
    ((role === 'manufacturer' && Number(item?.kind ?? 1) === 1) ||
      (role === 'retailer' && Number(item?.kind) === 2)) &&
    mode === 'manage' &&
    buyer &&
    !evidenceOnly;
  const ingredientCredential = order &&
    data &&
    Number(item?.kind) === 1 &&
    [0, 1].includes(Number(order.decision?.status)) &&
    (seller || buyer) &&
    !evidenceOnly && (
      <>
        <IngredientCredentialPanel
          onResolved={resolveBatchPreview}
          compact
          issuerName={order.sellerName}
          holderName={order.buyerName}
          key={order.orderId}
          orderId={order.orderId}
          actor={data.actor}
          seller={seller}
          revision={data}
          busy={busy}
        />
      </>
    );
  // The contracts need a second seller transaction before the Distributor can dispatch.
  const productRoute = {
    distributor: order?.details?.custodySource?.distributor,
    fromLocation: order?.details?.custodySource?.location,
    toLocation: order?.deliveryReceivingLocation ?? order?.details?.receivingLocation,
  };
  const releasesProduct =
    Number(item?.kind) === 2 &&
    Object.values(productRoute).every(Boolean) &&
    !order?.productDelivery &&
    !!data?.productDeliverySupported;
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
        !buyerOrderDetail &&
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
          {!reconciliation.error && reconciliation.pending.stage === 'confirmed' && (
            <p className="m-0 text-xs font-medium text-[var(--c-text2)]">
              Confirmed. Updating your order…
            </p>
          )}
          <Alert
            type={reconciliation.error ? 'warning' : 'info'}
            message={
              reconciliation.error ??
              (reconciliation.pending.stage === 'confirmed'
                ? 'Request confirmed. Updating your orders…'
                : 'Checking your submitted request…')
            }
          />
          <div className="flex flex-wrap items-center gap-3">
            {reconciliation.error && (
              <Btn variant="outline" onClick={reconciliation.retry}>
                Check for updates
              </Btn>
            )}
            {reconciliation.pending.transactionHash &&
              reconciliation.pending.chainId === 11155111 && (
                <a
                  href={`https://sepolia.etherscan.io/tx/${reconciliation.pending.transactionHash}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 text-[13px] font-medium text-[var(--c-accent)] hover:underline"
                >
                  View transaction
                </a>
              )}
          </div>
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
            submit(
              'request',
              {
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
              },
              input.companyCredentialId,
            )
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
            <OrderDetailSurface plain={!evidenceOnly}>
              <OrderDetailLayout
                key={`${scope}:${order.orderId}`}
                enabled={!evidenceOnly}
                data={data}
                order={order}
                item={item}
                role={role}
                actionMessage={nextAction(order, data.actor, item)}
                busy={busy || loading}
                onBack={() => setSelected('')}
                onRefresh={() =>
                  void run(async () => {
                    await load();
                  })
                }
                onOpenShipment={
                  buyerOrderDetail && orderShipment
                    ? () =>
                        navigate(
                          workspacePath(role, 'shipments') +
                            '?' +
                            new URLSearchParams({
                              orderId: order.orderId,
                              shipmentId: orderShipment.shipmentId,
                            }),
                        )
                    : undefined
                }
              >
                {buyerOrderDetail && (
                  <ManufacturerIngredientOrderDetail
                    data={data}
                    order={order}
                    item={item}
                    embedded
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
                {!buyerOrderDetail && (
                  <dl className="request-detail-facts">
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
                      <dd>{companyEvidenceStatus(order, item)}</dd>
                    </div>
                  </dl>
                )}
                {evidenceOnly && (
                  <Alert
                    type="info"
                    message={`Next action: ${nextAction(order, data.actor, item)}`}
                  />
                )}
                {!buyerOrderDetail &&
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
                {!buyerOrderDetail && (
                  <p>Private note: {order.details?.note || 'No note recorded'}</p>
                )}
                {ingredientCredential && (
                  <OrderDetailRegion area="credential">{ingredientCredential}</OrderDetailRegion>
                )}
                {(() => {
                  const productBatchPanelItem = order.credentialPanel?.items.find(
                    (entry: {
                      credentialKind?: string;
                      attached?: boolean;
                      attachmentStatus?: string | null;
                    }) => entry.credentialKind === 'PRODUCT_BATCH',
                  );
                  const needsProductRecovery =
                    !productBatchPanelItem ||
                    (seller &&
                      (!productBatchPanelItem.attached ||
                        productBatchPanelItem.attachmentStatus !== 'ACTIVE'));
                  return (
                    needsProductRecovery &&
                    (Number(item?.kind) === 2 ||
                      (!item && (role === 'retailer' || (role === 'manufacturer' && seller)))) &&
                    (seller || buyer) &&
                    !evidenceOnly && (
                      <OrderDetailRegion area="credential">
                        <ProductCredentialPanel
                          onResolved={resolveBatchPreview}
                          compact
                          issuerName={order.sellerName}
                          holderName={order.buyerName}
                          key={`product-credential:${order.orderId}`}
                          orderId={order.orderId}
                          actor={data.actor}
                          seller={seller}
                          revision={data}
                          busy={busy}
                        />
                      </OrderDetailRegion>
                    )
                  );
                })()}
                {Number(item?.kind) === 2 && Number(order.decision?.status) === 1 && (
                  <OrderDetailRegion area="action">
                    <ProductDeliveryPanel
                      credentialReady={
                        batchPreview?.orderId !== order.orderId ||
                        batchPreview?.model !== 'batch-v1' ||
                        (!!batchPreview.attached && !!batchPreview.verification?.verified)
                      }
                      embedded
                      hideCredentialPanel
                      key={`product-delivery:${order.orderId}`}
                      data={data}
                      order={order}
                      item={item}
                      onChanged={async () => {
                        await load();
                      }}
                    />
                  </OrderDetailRegion>
                )}
                <OrderDetailRegion area="credential">
                  {order.credentialPanel ? (
                    <CredentialPanelWithModal
                      key={`attach-order-${order.orderId}`}
                      resourceType="ORDER"
                      resourceId={order.orderId}
                      batchId={order.requestedBatch ?? order.proposedBatch ?? item?.batches?.[0]}
                      actor={data.actor}
                      actorRole={role.toUpperCase()}
                      panel={order.credentialPanel}
                      onChanged={async () => {
                        await load();
                      }}
                    />
                  ) : (
                    <OptionalCompanyVcSection
                      key={`attach-order-${order.orderId}`}
                      resourceType="ORDER"
                      resourceId={order.orderId}
                      actor={data.actor}
                      credentials={order.companyCredentials}
                      onAttached={async () => {
                        await load();
                      }}
                      onRequestVp={() => setCompanyRequestOpen(true)}
                    />
                  )}
                </OrderDetailRegion>
                {order.custodyOrder && !buyerOrderDetail && (
                  <OrderDetailRegion area="action">
                    <div className="mt-auto flex flex-wrap items-center justify-end gap-2 pt-1">
                      <Btn
                        variant={
                          !evidenceOnly &&
                          seller &&
                          Number(order.decision?.status) === 1 &&
                          !order.custodyOrder.arranged &&
                          activeOrder
                            ? 'outline'
                            : 'primary'
                        }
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
                        activeOrder &&
                        (batchPreview?.orderId !== order.orderId ||
                          batchPreview?.model !== 'batch-v1' ||
                          (!!batchPreview.attached && !!batchPreview.verification?.verified)) && (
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
                    </div>
                  </OrderDetailRegion>
                )}
                {order.delivery && !order.custodyOrder && (
                  <OrderDetailRegion area="action">
                    <IngredientDeliveryPanel
                      credentialReady={
                        batchPreview?.orderId !== order.orderId ||
                        batchPreview?.model !== 'batch-v1' ||
                        (!!batchPreview.attached && !!batchPreview.verification?.verified)
                      }
                      embedded
                      key={order.orderId}
                      data={data}
                      order={order}
                      item={item}
                      onChanged={async () => {
                        await load();
                      }}
                    />
                  </OrderDetailRegion>
                )}
                {buyer &&
                  role === 'manufacturer' &&
                  mode === 'manage' &&
                  !evidenceOnly &&
                  !order.delivery &&
                  !order.custodyOrder && (
                    <OrderDetailRegion
                      area={Number(order.decision?.status) === 1 ? 'action' : 'secondary'}
                    >
                      <section className="orders-stage grid gap-[12px]">
                        {Number(order.decision?.status) === 1 && (
                          <h4>Confirm ingredient receipt</h4>
                        )}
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
                                onRetry={() =>
                                  void load().catch((cause) => setError(cause.message))
                                }
                                value={form.receiptLocation ?? ''}
                                onChange={change('receiptLocation')}
                                required
                                options={[
                                  { value: '', label: 'Select your receiving location' },
                                  ...data.locations
                                    .filter((location) => same(location.company, data.actor))
                                    .map((location) => ({
                                      value: location.location,
                                      label: formatLocationLabel(
                                        location,
                                        short(location.location),
                                      ),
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
                    </OrderDetailRegion>
                  )}
                {order.decision?.reason && <p>Seller decision reason: {order.decision.reason}</p>}
                {!buyerOrderDetail && (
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

                {!order.credentialPanel &&
                  seller &&
                  (role === 'supplier' || mode === 'manage') &&
                  !evidenceOnly && (
                    <details>
                      <summary>Company evidence</summary>{' '}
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
                    </details>
                  )}
                {seller && (role === 'supplier' || mode === 'manage') && !evidenceOnly && (
                  <OrderDetailRegion area="action">
                    {!order.decision && (
                      <Alert
                        type="warning"
                        message="Deploy the updated registry suite to enable order decisions. Existing records remain unchanged."
                      />
                    )}
                    {confirmedDecision &&
                      confirmedDecision.orderId === order.orderId &&
                      Number(order.decision?.status) === 0 && (
                        <TransactionSyncBanner
                          status={confirmedDecision.timedOut ? 'timeout' : 'syncing'}
                          syncingMessage="Confirmed. Updating your order…"
                          txHash={confirmedDecision.txHash}
                          busy={busy}
                          onRetry={() => void load()}
                        />
                      )}
                    <div className="action-row">
                      {Number(order.decision?.status) === 0 && (
                        <>
                          <Btn
                            variant="danger"
                            disabled={
                              busy ||
                              !!pendingDecision ||
                              confirmedDecision?.orderId === order.orderId ||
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
                              (batchPreview?.orderId === order.orderId &&
                                batchPreview?.model === 'batch-v1' &&
                                !batchPreview?.verification?.verified) ||
                              busy ||
                              !!pendingDecision ||
                              confirmedDecision?.orderId === order.orderId ||
                              !activeOrder ||
                              !order.isRequestOnly ||
                              Number(order.decision?.status) !== 0
                            }
                            onClick={() => {
                              setError('');
                              if (
                                batchPreview?.orderId === order.orderId &&
                                batchPreview?.model === 'batch-v1' &&
                                !batchPreview?.verification?.verified
                              ) {
                                setError('Verify the Batch VC before approving this request.');
                                return;
                              }
                              setPendingDecision(1);
                              setDecisionReason('Request approved');
                              setApprovalVc({ attach: false, credentialId: null });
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
                          {pendingDecision === 1 &&
                          ((order.custodyOrder && !order.custodyOrder.arranged) || releasesProduct)
                            ? 'Approves this request and releases it to the Distributor. MetaMask asks you to confirm each step. No stock moves yet.'
                            : 'Records your decision. No stock moves.'}
                        </p>
                        <Input
                          label="Decision reason"
                          value={decisionReason}
                          onChange={setDecisionReason}
                          required
                          maxLength={1000}
                        />
                        {pendingDecision === 1 &&
                          !order.companyCredentials?.some(
                            (entry: { wallet: string; attached: boolean }) =>
                              same(entry.wallet, data.actor) && entry.attached,
                          ) && (
                            <OptionalCompanyVcSelector
                              attach={approvalVc.attach}
                              onChange={(attach, credentialId) =>
                                setApprovalVc({ attach, credentialId })
                              }
                            />
                          )}
                        <div className="action-row">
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
                                const prepared = await prepareOrder({
                                  action: 'decide-request',
                                  operationId: crypto.randomUUID(),
                                  orderId: order.orderId,
                                  decision: pendingDecision,
                                  reason: decisionReason.trim(),
                                });
                                const receipt = await submitProductionTransaction(
                                  prepared.transaction,
                                  data.actor,
                                );
                                // The approval is final from here: a failed follow-up must not
                                // leave the dialog offering to approve again.
                                const followUps: string[] = [];
                                if (pendingDecision === 1) {
                                  if (approvalVc.attach && approvalVc.credentialId) {
                                    try {
                                      await attachCompanyCredential({
                                        target: 0,
                                        resourceId: order.orderId,
                                        credentialId: approvalVc.credentialId,
                                        actor: data.actor,
                                      });
                                    } catch {
                                      followUps.push('Your Company Role VC was not attached.');
                                    }
                                  }
                                  if (
                                    (order.custodyOrder && !order.custodyOrder.arranged) ||
                                    releasesProduct
                                  ) {
                                    try {
                                      await releaseDelivery(order.orderId);
                                    } catch {
                                      followUps.push(
                                        'Delivery was not released. Use “Release delivery to Distributor”.',
                                      );
                                    }
                                  }
                                }
                                setConfirmedDecision({
                                  orderId: order.orderId,
                                  status: pendingDecision,
                                  txHash: receipt?.hash,
                                });
                                setPendingDecision(undefined);
                                setNotice('Confirmed. Updating your order…');
                                let refreshed: OrdersState | undefined;
                                try {
                                  refreshed = await load();
                                } catch {
                                  setConfirmedDecision((current) =>
                                    current && current.orderId === order.orderId
                                      ? { ...current, timedOut: true }
                                      : current,
                                  );
                                  throw new Error(
                                    'Confirmed, but records are still updating. Retry loading; do not repeat approval.',
                                  );
                                }
                                const updated = refreshed?.orders.find((entry) =>
                                  same(entry.orderId, order.orderId),
                                );
                                const ownerScope = authRequestScope();
                                if (updated && Number(updated.decision?.status) === 0) {
                                  decisionSyncController.current?.abort();
                                  const controller = new AbortController();
                                  decisionSyncController.current = controller;
                                  void (async () => {
                                    try {
                                      const reconciled = await reconcileRecord(
                                        `decision:${order.orderId}`,
                                        async () => {
                                          const next = await getOrders('order-detail', {
                                            orderId: order.orderId,
                                            refresh: true,
                                          });
                                          const row = next.orders.find((entry) =>
                                            same(entry.orderId, order.orderId),
                                          );
                                          if (!row || Number(row.decision?.status) === 0) {
                                            throw Object.assign(
                                              new Error('Decision index still updating'),
                                              { status: 409, code: 'DECISION_INDEX_PENDING' },
                                            );
                                          }
                                          return next;
                                        },
                                        controller.signal,
                                        {
                                          delays: [1500, 3000, 5000],
                                          pendingCode: 'DECISION_INDEX_PENDING',
                                          message:
                                            'Confirmed, but records are still updating. Retry loading; do not repeat approval.',
                                        },
                                      );
                                      if (ownerScope === authRequestScope()) setData(reconciled);
                                    } catch {
                                      if (ownerScope === authRequestScope()) {
                                        setConfirmedDecision((current) =>
                                          current && current.orderId === order.orderId
                                            ? { ...current, timedOut: true }
                                            : current,
                                        );
                                      }
                                    }
                                  })();
                                }
                                setNotice(
                                  'Decision recorded — syncing confirmed records if still updating. Dispatch is separate.',
                                );
                                if (followUps.length) setError(`Approved. ${followUps.join(' ')}`);
                              })
                            }
                          >
                            {`Confirm ${pendingDecision === 1 ? 'approval' : 'rejection'}`}
                          </Btn>
                        </div>
                      </Modal>
                    )}
                  </OrderDetailRegion>
                )}
                {!buyerOrderDetail && (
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
              </OrderDetailLayout>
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
