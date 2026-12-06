import { OrderDetailLayout, OrderDetailRegion } from './OrderDetailLayout';
import { nextAction as orderNextAction } from './RequestsOverview';
import { useRecordId } from '../../components/ui/ListNavigation';
import { beginWorkflowProgress } from '../blockchain/transaction-progress';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { confirmedOrderShipment, shipmentNextAction } from './delivery-state';
import { shipmentStatusVariant } from '../workspaces/shared/shipment-status';
import { BackNavigation } from '../../components/ui/BackNavigation';
import { formatLocationLabel } from './location-format';
import { reportError, readableError } from '../../components/ui/feedback';
import { LoadingIndicator } from '../../components/ui/LoadingIndicator';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, CheckCircle2, Package, Plus, RefreshCw, Truck, Upload } from 'lucide-react';
import { ReadModelStatus } from './ReadModelStatus';
import { ListPageHeader } from '../workspaces/shared/ui/ListPage';
import { decodeShipmentQr } from '@tracechain/shared';
import { shipmentAppOrigin } from './shipment-receipt-link';
import {
  getOrders,
  getCustodyOffers,
  type CustodyOffer,
  prepareLogistics,
  prepareOrder,
  type OrderRecord,
  type OrdersState,
} from './orders.api';
import {
  submitProductionTransaction,
  WorkflowRefreshPendingError,
} from '../production-flow/production-flow.transaction';
import { reconcileRecord } from '../blockchain/reconcile-record';
import { TransactionSyncBanner } from './TransactionSyncBanner';
import { authRequestScope } from '../auth/auth-request-scope';
import { ProductQrDisplay } from '../product-traceability/ProductQrDisplay';
import { IngredientDeliveryPanel } from './IngredientDeliveryPanel';
import { ProductDeliveryPanel } from './ProductDeliveryPanel';
import { CatalogueImage, CompanyAvatar } from './CatalogueMedia';
import {
  ZxingTransferQrReader,
  cameraErrorMessage,
  qrImageErrorMessage,
} from '../custody-transfers/qr-reader';
import {
  Alert,
  Badge,
  Btn,
  Card,
  EmptyState,
  Input,
  LoadFailed,
  SectionTitle,
  SelectField,
  StatusTimeline,
  TechnicalDetails,
} from '../workspaces/shared/ui';
import type { WorkspaceRole } from '../workspaces/workspace-navigation';
import { workspacePath } from '../workspaces/workspace-paths';
import { ShipmentWorkflowDetail } from './ShipmentWorkflowDetail';
import { CredentialPanelWithModal } from './CredentialPanelWithModal';
import { DistributorIngredientDeliveries } from './DistributorIngredientDeliveries';
import { DistributorProductDeliveryReview } from './DistributorIngredientDeliveryReview';
import { DistributorIngredientDeliveryReview } from './DistributorIngredientDeliveryReview';
import { DistributorIngredientDispatchForm } from './DistributorIngredientDispatchForm';
import { ShipmentList, ShipmentListLoading } from './ShipmentList';
import { CustodyPickupPanel } from './CustodyPickupPanel';

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const short = (value?: string) =>
  value ? `${value.slice(0, 10)}…${value.slice(-6)}` : 'Unavailable';
const when = (value: unknown) =>
  Number(value) ? new Date(Number(value) * 1000).toLocaleString() : 'Unavailable';
const localTime = (offset = 0) => {
  const value = new Date(Date.now() + offset);
  value.setMinutes(value.getMinutes() - value.getTimezoneOffset());
  return value.toISOString().slice(0, 19);
};
const stateLabel = (shipment: OrderRecord) =>
  shipment.kind === 'ingredient'
    ? Number(shipment.leg) === 1
      ? ([
          'Unknown',
          Number(shipment.custodyDecision) === 1
            ? 'Awaiting receipt'
            : 'Awaiting Distributor review',
          'Partially received',
          'Received',
          'Rejected — return pending',
          'Returned to Supplier',
        ][Number(shipment.status)] ?? 'Unknown')
      : (['Unknown', 'Sent to manufacturer', 'Partially received', 'Received by manufacturer'][
          Number(shipment.status)
        ] ?? 'Unknown')
    : (['Unknown', 'Dispatched', 'Received', 'Rejected', 'Cancelled', 'Discrepancy'][
        Number(shipment.status)
      ] ?? 'Unknown');
export function ShipmentsWorkspace({
  role,
  initialView = 'shipments',
  initialShipmentId = '',
  initialOfferId = '',
  initialOrderId = '',
  initialBatchId = '',
  initialQr = '',
  initialKind,
  section,
  embedded = false,
}: {
  role: WorkspaceRole;
  /** Shown inside another page (a custody offer): the host page owns back navigation. */
  embedded?: boolean;
  initialView?: 'shipments' | 'transfer' | 'locations';
  initialKind?: 'ingredient' | 'product';
  section?: 'intake' | 'deliveries' | 'tracking' | 'profile';
  initialShipmentId?: string;
  /** Custody offer whose pickup is arranged: its shipment stage opens here. */
  initialOfferId?: string;
  initialOrderId?: string;
  initialBatchId?: string;
  initialQr?: string;
}) {
  const routeLocation = useLocation();
  const navigate = useNavigate();
  const [routeParams, setRouteParams] = useSearchParams();
  const firstRoute = useRef(true);
  const navigateShipment = (shipmentId: string, replace = false) => {
    if (!shipmentId && routeLocation.pathname === '/receive/shipment') {
      const parent =
        role === 'distributor' && section === 'intake'
          ? 'arrivals'
          : kind === 'product' && (role === 'manufacturer' || role === 'distributor')
            ? 'product-shipments'
            : 'shipments';
      navigate(workspacePath(role, parent));
      return;
    }
    setSelected(shipmentId);
    setSelectedDeliveryOrder('');
    setReviewDeliveryOrderId('');
    const next = new URLSearchParams(routeParams);
    next.delete('orderId');
    next.delete('offerId');
    next.delete('reviewOrderId');
    if (shipmentId) next.set('shipmentId', shipmentId);
    else {
      next.delete('shipmentId');
      next.delete('qr');
    }
    setRouteParams(next, { replace });
  };
  const navigateOrder = (orderId: string) => {
    const entry = data?.orders.find((order) => same(order.orderId, orderId));
    const recorded = confirmedOrderShipment(entry, data?.logistics?.shipments ?? []);
    if (recorded) {
      navigateShipment(recorded.shipmentId);
      return;
    }
    setSelected('');
    setSelectedDeliveryOrder(orderId);
    const next = new URLSearchParams(routeParams);
    next.delete('shipmentId');
    next.delete('offerId');
    next.delete('reviewOrderId');
    next.delete('qr');
    if (orderId) next.set('orderId', orderId);
    else next.delete('orderId');
    setRouteParams(next);
  };
  useEffect(() => {
    if (firstRoute.current) {
      firstRoute.current = false;
      return;
    }
    setSelected(routeParams.get('shipmentId') ?? '');
    setSelectedDeliveryOrder(routeParams.get('orderId') ?? '');
    setPickupOfferId(routeParams.get('offerId') ?? '');
  }, [routeLocation.search]);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [data, setData] = useState<OrdersState>(),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState<{
    shipmentId?: string;
    txHash?: string;
    status: 'syncing' | 'timeout';
  }>();
  const syncController = useRef<AbortController | undefined>(undefined);
  const [custodyOffers, setCustodyOffers] = useState<CustodyOffer[]>([]),
    [pickupOfferId, setPickupOfferId] = useState(initialOfferId);
  // Offers also name the other company's sites, so load them wherever shipments are listed.
  const loadOffers = useCallback(async () => {
    if (role === 'retailer' || section === 'profile') return;
    setCustodyOffers((await getCustodyOffers()).offers);
  }, [section, role]);
  useEffect(() => {
    void loadOffers().catch((cause) => {
      if (section === 'intake' || section === 'tracking' || initialOfferId) setError(cause.message);
    });
  }, [loadOffers]);
  // Legacy standalone transfer links open the retained shipment detail/list instead.
  const [view, setView] = useState<string>(
      role === 'distributor' && initialView === 'transfer' ? 'shipments' : initialView,
    ),
    [kind, setKind] = useState<'ingredient' | 'product'>(
      role === 'retailer'
        ? 'product'
        : role === 'supplier'
          ? 'ingredient'
          : (initialKind ?? (role === 'manufacturer' ? 'product' : 'ingredient')),
    );
  const [selected, setSelected] = useState(initialShipmentId),
    [selectedDeliveryOrder, setSelectedDeliveryOrder] = useState(initialOrderId),
    [reviewDeliveryOrderId, setReviewDeliveryOrderId] = useRecordId('reviewOrderId'),
    [orderId, setOrderId] = useState(initialOrderId),
    [batchId, setBatchId] = useState(initialBatchId);
  const [receiptAccepted, setReceiptAccepted] = useState('');
  const [from, setFrom] = useState(''),
    [to, setTo] = useState(''),
    [recipient, setRecipient] = useState(''),
    [distributor, setDistributor] = useState(''),
    [quantity, setQuantity] = useState(''),
    [vehicle, setVehicle] = useState('');
  const [actual, setActual] = useState(localTime()),
    [eta, setEta] = useState(localTime(4 * 3600000)),
    [confirmed, setConfirmed] = useState(false);
  const [siteName, setSiteName] = useState(''),
    [siteAddress, setSiteAddress] = useState(''),
    [existingSite, setExistingSite] = useState(''),
    [checked, setChecked] = useState(''),
    [qrFileName, setQrFileName] = useState(''),
    [cameraActive, setCameraActive] = useState(false),
    [receiveVehicle, setReceiveVehicle] = useState(''),
    [recordVehicle, setRecordVehicle] = useState('');
  const uploadAttempt = useRef(0);
  const lock = useRef(false),
    video = useRef<HTMLVideoElement>(null),
    stop = useRef<() => void>(undefined),
    cameraAttempt = useRef(0),
    scanner = useRef(new ZxingTransferQrReader());
  const focusedList =
    view === 'shipments' && !selected && !selectedDeliveryOrder && !reviewDeliveryOrderId;
  const loadGeneration = useRef(0);
  const load = useCallback(
    async (refresh = false) => {
      const generation = ++loadGeneration.current;
      setRefreshing(true);
      setRefreshFailed(false);
      try {
        const result = await getOrders(focusedList ? 'shipment-workspace' : undefined, { refresh });
        if (generation === loadGeneration.current) setData(result);
        return result;
      } catch (cause) {
        if (generation === loadGeneration.current) setRefreshFailed(true);
        throw cause;
      } finally {
        if (generation === loadGeneration.current) setRefreshing(false);
      }
    },
    [focusedList],
  );
  useEffect(() => {
    let active = true;
    void load().catch((cause) => {
      if (active) setError(cause.message);
    });
    return () => {
      active = false;
      loadGeneration.current++;
      cameraAttempt.current++;
      uploadAttempt.current++;
      stop.current?.();
      syncController.current?.abort();
    };
  }, [load]);
  const warehouse = data?.logistics;
  useEffect(() => {
    if (data?.orders.some((entry) => same(entry.orderId, initialOrderId) && entry.productDelivery))
      setKind('product');
  }, [data?.actor, initialOrderId]);
  const shipments = warehouse?.shipments ?? [];
  const shipment = shipments.find((entry) => same(entry.shipmentId, selected));
  const workflowDetail = view === 'shipments' && !!shipment;
  const pickupOffer = custodyOffers.find((offer) => same(offer.offerId, pickupOfferId));
  // One status per shipment for the list and the detail page.
  const listStatus = (entry: OrderRecord) =>
    entry.workflowLabel ??
    (entry.pickupOfferId
      ? 'Waiting for pickup'
      : // A custody offer accepts before pickup, so its shipment needs no separate review.
        entry.kind === 'ingredient' &&
          Number(entry.leg) === 1 &&
          Number(entry.status) === 1 &&
          custodyOffers.some((offer) => same(offer.shipmentId, entry.shipmentId))
        ? 'Awaiting receipt'
        : stateLabel(entry));
  // Arranged pickups join the shipment list as "Waiting for pickup" rows: on the sender's
  // shipments page and the Distributor's warehouse arrivals, not its outgoing deliveries.
  const pickupRows: OrderRecord[] = custodyOffers
    .filter(
      (offer) =>
        offer.status === 'SCHEDULED' &&
        (role === 'distributor'
          ? section === 'intake'
          : offer.kind === 1
            ? kind === 'ingredient'
            : kind === 'product') &&
        (same(offer.sender, data?.actor) || same(offer.distributor, data?.actor)),
    )
    .map((offer) => ({
      shipmentId: offer.plannedShipmentId ?? offer.offerId,
      pickupOfferId: offer.offerId,
      kind: offer.kind === 1 ? 'ingredient' : 'product',
      batchId: offer.batchId,
      itemName: offer.itemName,
      quantity: offer.quantity,
      unit: offer.unit,
      sender: offer.sender,
      senderName: offer.senderName,
      recipientName: offer.distributorName,
      fromLocation: offer.fromLocation,
      toLocation: offer.toLocation,
      pickupAt: offer.pickupAt,
      vehicle: offer.vehicle,
      expectedAt: offer.expectedAt,
      createdAt: Date.parse(offer.createdAt ?? '') / 1000 || offer.pickupAt,
    }));
  const productDeliveryOrder = data?.orders.find(
    (entry) =>
      same(entry.orderId, selectedDeliveryOrder) && (entry.productDelivery || entry.delivery),
  );
  const resolvedInitialOrder = useRef(false);
  useEffect(() => {
    if (resolvedInitialOrder.current || !data || !initialOrderId) return;
    resolvedInitialOrder.current = true;
    const recorded = confirmedOrderShipment(productDeliveryOrder, shipments);
    if (recorded && !selected) navigateShipment(recorded.shipmentId, true);
  }, [data, initialOrderId]);
  const linkedCustodyOffer = custodyOffers.find(
    (offer) =>
      same(offer.shipmentId, shipment?.shipmentId) &&
      ['DISPATCHED', 'RECEIVED'].includes(offer.status),
  );
  const returning =
    shipment?.kind === 'ingredient' &&
    Number(shipment.leg) === 1 &&
    Number(shipment.status) === 4 &&
    same(shipment.sender, data?.actor);
  const intake = shipment?.kind === 'ingredient' && Number(shipment.leg) === 1;
  const proofPending =
    !!shipment?.delivery?.identityChallenge &&
    !/^0x0+$/.test(shipment.delivery.identityChallenge) &&
    (!shipment.delivery.identityCredentialHash ||
      /^0x0+$/.test(shipment.delivery.identityCredentialHash) ||
      Number(shipment.delivery.identityValidUntil) <= Date.now() / 1000);
  const ownLocations = data?.locations.filter((entry) => same(entry.company, data.actor)) ?? [];
  const label = (id?: string) =>
    formatLocationLabel(
      data?.locations.find((entry) => same(entry.location, id)),
      warehouse?.warehouses.find((entry) => same(entry.location, id))?.name ??
        custodyOffers.find((offer) => same(offer.fromLocation, id))?.fromLocationName ??
        custodyOffers.find((offer) => same(offer.toLocation, id))?.toLocationName ??
        short(id),
    );
  const cardLocationName = (id?: string) =>
    data?.locations.find((entry) => same(entry.location, id))?.label ??
    warehouse?.warehouses.find((entry) => same(entry.location, id))?.name ??
    custodyOffers.find((offer) => same(offer.fromLocation, id))?.fromLocationName ??
    custodyOffers.find((offer) => same(offer.toLocation, id))?.toLocationName;
  const item = (id?: string) =>
    data?.catalogue.find((entry) => entry.batches?.some((batch: string) => same(batch, id)));
  const shipmentItem = item(shipment?.batchId);
  const run = async (operation: () => Promise<unknown>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await operation();
    } catch (cause) {
      setError(reportError(cause, 'Action failed.'));
    } finally {
      setBusy(false);
      lock.current = false;
    }
  };
  const sign = async (
    prepared: Awaited<ReturnType<typeof prepareOrder>>,
    expectStatusChange = true,
  ) => {
    const previousStatus = shipment?.status;
    const targetShipmentId = shipment?.shipmentId;
    const ownerScope = authRequestScope();
    const receipt = await submitProductionTransaction(prepared.transaction, data!.actor);
    setSyncing({ shipmentId: targetShipmentId, txHash: receipt?.hash, status: 'syncing' });
    let refreshed: OrdersState | undefined;
    try {
      refreshed = await load(true);
    } catch {
      setSyncing({ shipmentId: targetShipmentId, txHash: receipt?.hash, status: 'timeout' });
      throw new WorkflowRefreshPendingError();
    }
    if (expectStatusChange && targetShipmentId && previousStatus !== undefined) {
      const currentRow = refreshed?.logistics?.shipments.find((entry) =>
        same(entry.shipmentId, targetShipmentId),
      );
      if (currentRow && Number(currentRow.status) === Number(previousStatus)) {
        syncController.current?.abort();
        const controller = new AbortController();
        syncController.current = controller;
        void (async () => {
          try {
            const reconciled = await reconcileRecord(
              `shipment:${targetShipmentId}`,
              async () => {
                const next = await getOrders(focusedList ? 'shipment-workspace' : undefined, {
                  refresh: true,
                });
                const row = next.logistics?.shipments.find((entry) =>
                  same(entry.shipmentId, targetShipmentId),
                );
                if (!row || Number(row.status) === Number(previousStatus)) {
                  throw Object.assign(new Error('Shipment still updating'), {
                    status: 409,
                    code: 'SHIPMENT_INDEX_PENDING',
                  });
                }
                return next;
              },
              controller.signal,
              {
                pendingCode: 'SHIPMENT_INDEX_PENDING',
                message:
                  'Confirmed, but records are still updating. Retry loading; do not submit again.',
              },
            );
            if (ownerScope === authRequestScope()) {
              setData(reconciled);
              setSyncing(undefined);
            }
          } catch {
            if (ownerScope === authRequestScope()) {
              setSyncing({
                shipmentId: targetShipmentId,
                txHash: receipt?.hash,
                status: 'timeout',
              });
            }
          }
        })();
        return;
      }
    }
    if (ownerScope === authRequestScope()) setSyncing(undefined);
  };
  const submit = async (values: Record<string, unknown>) => {
    let prepared: Awaited<ReturnType<typeof prepareLogistics>>;
    try {
      prepared = await prepareLogistics({ operationId: crypto.randomUUID(), ...values });
    } catch (cause) {
      if ((cause as { code?: string })?.code === 'SHIPMENT_ALREADY_RECEIVED') {
        setNotice('Physical receipt has already been recorded. Refreshing shipment status.');
        void load(true);
      }
      throw cause;
    }
    try {
      await sign(prepared, values.action !== 'warehouse-decision');
    } catch (cause) {
      if (
        cause instanceof WorkflowRefreshPendingError &&
        values.action === 'warehouse-decision' &&
        values.decision === 1
      )
        setReceiptAccepted(`${data!.actor.toLowerCase()}:${values.shipmentId}`);
      throw cause;
    }
    return prepared;
  };
  const verifyLabel = (value: string) => {
    try {
      const decoded = decodeShipmentQr(value, {
        shipmentId: shipment?.shipmentId,
        kind: shipment?.kind,
        chainId: data!.chainId!,
        ordersAddress: data!.ordersAddress!,
        publicAppUrl: shipmentAppOrigin(),
      });
      if (!shipments.some((entry) => same(entry.shipmentId, decoded.shipmentId)))
        throw new Error('This shipment is unavailable to your company.');
      navigateShipment(decoded.shipmentId);
      setChecked(value);
      // Pre-fill what is expected in the same update; the receiver only corrects differences.
      const arriving = shipments.find((entry) => same(entry.shipmentId, decoded.shipmentId))!;
      setQuantity(
        (current) =>
          current || (BigInt(arriving.quantity) - BigInt(arriving.received ?? '0')).toString(),
      );
      if (arriving.vehicle) setReceiveVehicle((current) => current || String(arriving.vehicle));
      setError('');
      stop.current?.();
      setCameraActive(false);
      return true;
    } catch (cause) {
      setChecked('');
      setError(readableError(cause, 'Invalid shipment label.'));
      return false;
    }
  };
  useEffect(() => {
    setConfirmed(false);
    setChecked('');
    uploadAttempt.current++;
    setQrFileName('');
    setCameraActive(false);
    setActual(localTime());
    setQuantity('');
  }, [selected]);
  useEffect(() => {
    if (
      data &&
      initialQr &&
      !data.orders.some((entry) => same(entry.orderId, initialOrderId) && entry.productDelivery)
    )
      verifyLabel(initialQr);
  }, [data?.actor, initialQr, selected]);
  const openCustody = (data?.orders ?? []).filter(
    (entry) =>
      entry.custodyOrder &&
      same(entry.custodyOrder.distributor, data?.actor) &&
      Number(entry.decision?.status) === 1 &&
      Number(entry.status) === 1 &&
      Number(entry.expiresAt) > Date.now() / 1000 &&
      BigInt(entry.requested) > BigInt(entry.custodyOrder.dispatched),
  );
  const ready = openCustody.filter((entry) => entry.custodyOrder.arranged);
  // Approved but not yet released on chain: shown with its details, with nothing to record.
  const awaitingRelease = openCustody.filter((entry) => !entry.custodyOrder.arranged);
  const reviewDeliveryOrder = openCustody.find((entry) =>
    same(entry.orderId, reviewDeliveryOrderId),
  );
  const directIngredientDeliveries = (data?.orders ?? []).filter(
    (entry) =>
      !entry.custodyOrder &&
      !confirmedOrderShipment(entry, shipments) &&
      entry.delivery &&
      same(entry.delivery.distributor, data?.actor) &&
      Number(entry.delivery.stage) >= 2 &&
      Number(entry.delivery.stage) <= 5,
  );
  const order = ready.find((entry) => same(entry.orderId, orderId));
  const trackedOrder = data?.orders.find(
    (entry) => same(entry.orderId, initialOrderId) && entry.custodyOrder,
  );
  const visibleShipments = [
    ...new Map(shipments.map((entry) => [entry.shipmentId.toLowerCase(), entry])).values(),
  ].filter(
    (entry) =>
      (entry.kind === kind || section === 'intake') &&
      (section !== 'intake' ||
        (entry.kind === 'ingredient'
          ? Number(entry.leg) === 1
          : same(entry.recipient, data?.actor))) &&
      (section !== 'deliveries' ||
        role !== 'distributor' ||
        (entry.kind === 'ingredient'
          ? Number(entry.leg) !== 1
          : !same(entry.recipient, data?.actor))) &&
      (!trackedOrder ||
        same(entry.orderId, trackedOrder.orderId) ||
        (Number(entry.leg) === 1 && same(entry.batchId, trackedOrder.custodyOrder.batchId))),
  );
  const productDeliveryRows = (data?.orders ?? []).filter(
    (entry) =>
      entry.productDelivery &&
      same(entry.productDelivery.distributor, data?.actor) &&
      !confirmedOrderShipment(entry, shipments),
  );
  const pendingProductRows =
    section === 'intake' || kind !== 'product'
      ? []
      : productDeliveryRows.map((entry) => ({
          ...entry,
          shipmentId: entry.orderId,
          workflowOrderId: entry.orderId,
          kind: 'product',
          batchId:
            entry.requestedBatch ??
            data?.catalogue.find((item) => same(item.itemId, entry.itemId))?.batches?.[0],
          itemName: data?.catalogue.find((item) => same(item.itemId, entry.itemId))?.name,
          sender: entry.seller,
          senderName: entry.sellerName,
          recipient: entry.buyer,
          recipientName: entry.buyerName,
          quantity: entry.requested,
          unit: data?.catalogue.find((item) => same(item.itemId, entry.itemId))?.unit,
          fromLocation: entry.productDelivery.fromLocation,
          toLocation: entry.productDelivery.toLocation ?? entry.deliveryReceivingLocation,
          workflowLabel:
            Number(entry.productDelivery.stage) === 2
              ? 'Awaiting carrier acceptance'
              : Number(entry.productDelivery.stage) === 3
                ? 'Awaiting dispatch'
                : Number(entry.productDelivery.stage) === 5
                  ? 'Received by Retailer'
                  : Number(entry.productDelivery.stage) === 6
                    ? 'Cancelled'
                    : Number(entry.productDelivery.stage) === 4
                      ? 'In transit'
                      : 'Delivery arrangement',
        }));
  const distributorIngredientShipments = shipments.filter(
    (entry) =>
      entry.kind === 'ingredient' &&
      Number(entry.leg) !== 1 &&
      (!trackedOrder || same(entry.orderId, trackedOrder.orderId)),
  );
  const stockItems = (data?.catalogue ?? [])
    .flatMap((entry) =>
      entry.batches.map((id: string) => ({
        ...entry,
        batchId: id,
        batch: entry.batchDetails?.find((row: OrderRecord) => same(row.batchId, id)),
      })),
    )
    .filter((entry) => Number(entry.kind) === 1 && same(entry.seller, data?.actor));
  const stock =
    kind === 'ingredient'
      ? stockItems.find((entry) => entry.batchId === batchId)
      : (warehouse?.productStock ?? []).find((entry) => entry.batchId === batchId);
  const distributorWarehouse = (warehouse?.warehouses ?? []).find((entry) =>
    same(entry.distributor, distributor),
  );
  const source =
    role === 'distributor' && kind === 'ingredient' ? (order?.custodyOrder.location ?? '') : from;
  const destination =
    role === 'distributor' && kind === 'ingredient'
      ? (order?.custodyOrder.receivingLocation ?? '')
      : role === 'supplier' && kind === 'ingredient'
        ? (distributorWarehouse?.location ?? '')
        : to;
  const available =
    role === 'distributor' && kind === 'ingredient'
      ? BigInt(order?.requested ?? '0') - BigInt(order?.custodyOrder.dispatched ?? '0')
      : BigInt(
          kind === 'ingredient'
            ? (stock?.batch?.supplierAvailable ?? '0')
            : stock?.tracked
              ? (stock.locations?.find((entry: OrderRecord) => same(entry.location, from))
                  ?.available ?? '0')
              : (stock?.available ?? '0'),
        );
  const unit =
    kind === 'ingredient' && role === 'distributor' ? order?.custodyOrder.unit : stock?.unit;
  // Delivery job: pre-fill what is reserved and the vehicle arranged; the Distributor only
  // corrects a difference.
  useEffect(() => {
    if (role !== 'distributor' || kind !== 'ingredient' || !order) return;
    setQuantity((current) => current || available.toString());
    const arranged = order.custodyOrder?.vehicle;
    if (arranged) setVehicle((current) => current || String(arranged).toUpperCase());
  }, [order?.orderId]);
  const at = Math.floor(Date.parse(actual) / 1000),
    expected = Math.floor(Date.parse(eta) / 1000);
  const vehicleValid =
    role === 'supplier' && kind === 'ingredient'
      ? !vehicle.trim() || (/^[A-Z0-9 -]{2,32}$/.test(vehicle.trim()) && /[A-Z0-9]/.test(vehicle))
      : /^[A-Z0-9 -]{2,32}$/.test(vehicle.trim()) && /[A-Z0-9]/.test(vehicle);
  const valid =
    !!source &&
    !!destination &&
    /^[1-9]\d{0,38}$/.test(quantity) &&
    BigInt(quantity || '0') <= available &&
    vehicleValid &&
    Number.isFinite(at) &&
    at <= Date.now() / 1000 &&
    Number.isFinite(expected) &&
    expected > at &&
    confirmed &&
    (kind === 'ingredient' || !!recipient);
  const recordDispatch = () =>
    void run(async () => {
      const result = await submit({
        action:
          kind === 'product'
            ? 'product-dispatch'
            : role === 'supplier'
              ? 'stock-dispatch'
              : 'order-dispatch',
        ...(kind === 'product'
          ? { batchId, recipient }
          : role === 'supplier'
            ? { batchId }
            : { orderId }),
        quantity,
        fromLocation: source,
        toLocation: destination,
        vehicle: vehicle.trim(),
        occurredAt: at,
        expectedAt: expected,
      });
      const refreshed = await load(true).catch(() => undefined);
      setView('shipments');
      if (
        refreshed?.logistics?.shipments?.some((entry) => same(entry.shipmentId, result.resultId))
      ) {
        navigateShipment(result.resultId);
      } else {
        navigateShipment('');
        setNotice('Dispatch confirmed on-chain.');
      }
    });
  const compose = (type: 'ingredient' | 'product', nextOrderId = '') => {
    setKind(type);
    setView('transfer');
    navigateShipment('');
    setBatchId('');
    setOrderId(nextOrderId);
    setFrom('');
    setDistributor('');
    setRecipient('');
    setVehicle('');
    setQuantity('');
    setConfirmed(false);
    setActual(localTime());
    setEta(localTime(4 * 3600000));
    setReceiveVehicle('');
    setRecordVehicle('');
  };
  const listLanding =
    view === 'shipments' &&
    !selected &&
    !selectedDeliveryOrder &&
    !pickupOfferId &&
    !reviewDeliveryOrderId;
  const pageHeader = listLanding ? (
    <ListPageHeader
      title="Shipments"
      subtitle="Track incoming and outgoing shipments."
      icon={<Truck size={30} />}
      status={
        <ReadModelStatus state={data} refreshing={!!data && refreshing} failed={refreshFailed} />
      }
      refreshDisabled={busy || !data}
      onRefresh={() =>
        void run(async () => {
          await Promise.all([load(true), loadOffers()]);
        })
      }
    />
  ) : (
    <SectionTitle
      compact={view === 'shipments'}
      icon={view === 'shipments' ? <Truck size={21} /> : undefined}
      title={
        view === 'locations'
          ? 'Profile & locations'
          : section === 'intake'
            ? 'Custody intake'
            : role === 'distributor' && section === 'deliveries' && kind === 'ingredient'
              ? 'Ingredient deliveries'
              : view === 'transfer'
                ? 'Create road transfer'
                : role === 'supplier'
                  ? 'Ingredient shipments'
                  : role === 'distributor'
                    ? kind === 'ingredient'
                      ? 'Ingredient deliveries'
                      : 'Product deliveries'
                    : role === 'manufacturer'
                      ? kind === 'product'
                        ? 'Product shipments'
                        : 'Ingredient shipments'
                      : 'Product deliveries'
      }
      sub={
        role === 'supplier'
          ? 'Track stock sent to custody and deliveries arranged from approved orders.'
          : role === 'distributor' && section === 'deliveries' && kind === 'ingredient'
            ? 'Manage ingredient shipments to Manufacturers.'
            : role === 'distributor'
              ? section === 'intake'
                ? 'Review stock arriving at your warehouses.'
                : 'Track deliveries to Retailers.'
              : role === 'manufacturer' && kind === 'product'
                ? 'Track deliveries to warehouses or Retailers.'
                : role === 'manufacturer'
                  ? 'Track deliveries from Suppliers.'
                  : 'Track incoming product deliveries.'
      }
      action={
        <div className="flex flex-wrap items-center gap-3">
          <ReadModelStatus state={data} refreshing={!!data && refreshing} failed={refreshFailed} />
          <Btn
            variant="outline"
            icon={<RefreshCw size={16} />}
            disabled={busy || !data}
            onClick={() =>
              void run(async () => {
                await Promise.all([load(true), loadOffers()]);
              })
            }
          >
            Refresh
          </Btn>
        </div>
      }
    />
  );
  if (!data)
    return (
      <div
        className={
          listLanding ? 'shipment-workspace workspace-page grid min-w-0 gap-[12px]' : undefined
        }
      >
        {listLanding && pageHeader}
        {error ? (
          <LoadFailed
            message={error}
            onRetry={() => {
              setError('');
              void load().catch((cause) => setError(cause.message));
            }}
          />
        ) : listLanding ? (
          <ShipmentListLoading />
        ) : (
          <LoadingIndicator page layout="detail" label="Reading shipment and custody records…" />
        )}
      </div>
    );
  if (!data.warehouseSupported && section !== 'profile')
    return (
      <Alert
        type="warning"
        message="Deploy the warehouse-first registry suite and update the configured addresses to use Shipments and Distributor custody ordering. Existing records are preserved."
      />
    );
  const shipmentOrder = data.orders.find((entry) => same(entry.orderId, shipment?.orderId));
  const distributorIngredientDelivery =
    role === 'distributor' &&
    section === 'deliveries' &&
    shipment?.kind === 'ingredient' &&
    Number(shipment.leg) !== 1;
  const distributorIngredientDispatch =
    view === 'transfer' && role === 'distributor' && kind === 'ingredient' && !!order;
  const deliverySupplierName =
    shipmentOrder?.sellerName ?? shipmentItem?.sellerName ?? 'Registered Supplier';
  const deliveryManufacturerName =
    shipmentOrder?.buyerName ?? shipment?.recipientName ?? short(shipment?.recipient);
  const deliveryTrackingContent = shipment ? (
    <Alert
      type={Number(shipment.status) >= 3 ? 'success' : 'info'}
      message={
        Number(shipment.status) >= 3
          ? `${deliveryManufacturerName} confirmed physical receipt of this ingredient delivery.`
          : Number(shipment.status) === 2 || Number(shipment.expectedAt) <= Date.now() / 1000
            ? `Awaiting physical receipt confirmation from ${deliveryManufacturerName}.`
            : `This delivery is in transit to ${deliveryManufacturerName}. The Manufacturer confirms receipt separately.`
      }
    />
  ) : null;
  const arrivalNeedsReview =
    !!shipment &&
    intake &&
    !linkedCustodyOffer &&
    same(shipment.recipient, data.actor) &&
    Number(shipment.status) === 1 &&
    Number(shipment.custodyDecision ?? 0) === 0;
  const arrivalCanReceive =
    !!shipment &&
    (returning ||
      (same(shipment.recipient, data.actor) &&
        ((shipment.kind === 'ingredient' &&
          [1, 2].includes(Number(shipment.status)) &&
          (!intake ||
            (data.shipmentReviewSupported &&
              (Number(shipment.custodyDecision) === 1 || !!linkedCustodyOffer)))) ||
          (shipment.kind === 'product' && Number(shipment.status) === 1))));
  const arrivalReceiptDisabled =
    !shipment ||
    busy ||
    Boolean(syncing && (!syncing.shipmentId || same(syncing.shipmentId, shipment?.shipmentId))) ||
    !checked ||
    !confirmed ||
    (!returning && intake && proofPending) ||
    (returning && quantity !== String(shipment.quantity)) ||
    !/^[1-9]\d*$/.test(quantity) ||
    BigInt(quantity || '0') >
      BigInt(shipment?.quantity ?? '0') - BigInt(shipment?.received ?? '0') ||
    !Number.isFinite(at) ||
    at > Date.now() / 1000 ||
    at < Number(shipment?.dispatchedAt ?? 0);
  const arrivalReceiptContent = !shipment ? null : arrivalNeedsReview ? (
    <div className="workspace-arrival-receipt">
      <Alert
        type="info"
        message="Accept or reject this custody delivery first. Acceptance does not credit inventory; physical receipt still requires QR verification and a separate confirmation."
      />
      {proofPending && (
        <Alert
          type="warning"
          message="Verify the requested Supplier company proof before accepting custody."
        />
      )}
      <div className="workspace-location-actions action-row">
        <Btn
          variant="outline"
          disabled={busy || !data.shipmentReviewSupported}
          onClick={() =>
            void run(async () => {
              await submit({
                action: 'warehouse-decision',
                shipmentId: shipment.shipmentId,
                decision: 2,
              });
            })
          }
        >
          Reject custody delivery
        </Btn>
        <Btn
          disabled={busy || !data.shipmentReviewSupported || proofPending}
          onClick={() =>
            void run(async () => {
              await submit({
                action: 'warehouse-decision',
                shipmentId: shipment.shipmentId,
                decision: 1,
              });
            })
          }
        >
          Accept custody delivery
        </Btn>
      </div>
    </div>
  ) : arrivalCanReceive ? (
    <div className="workspace-arrival-receipt">
      {linkedCustodyOffer && intake && Number(shipment.custodyDecision ?? 0) === 0 && (
        <Alert
          type="info"
          message="The custody offer was accepted before pickup. Receipt will first record that acceptance on-chain, then confirm the scanned physical receipt."
        />
      )}
      <div className="workspace-arrival-receipt__choices">
        <button
          type="button"
          aria-label="Scan package QR"
          className="workspace-arrival-receipt__choice"
          onClick={() => {
            setQrFileName('');
            stop.current?.();
            const attempt = ++cameraAttempt.current;
            setCameraActive(true);
            void scanner.current
              .startCamera(
                video.current!,
                (value) => {
                  setQrFileName('');
                  verifyLabel(value);
                },
                (cause) => {
                  setCameraActive(false);
                  setError(cameraErrorMessage(cause));
                },
              )
              .then((cleanup) => {
                if (attempt !== cameraAttempt.current) cleanup();
                else stop.current = cleanup;
              })
              .catch((cause) => {
                setCameraActive(false);
                setError(cameraErrorMessage(cause));
              });
          }}
        >
          <Camera size={34} aria-hidden="true" />
          <strong>Scan QR code</strong>
          <small>Use this device’s camera</small>
        </button>
        <label className="workspace-arrival-receipt__choice">
          <Upload size={36} aria-hidden="true" />
          <strong>Upload QR image</strong>
          <small>PNG, JPEG or WebP · up to 5 MB</small>
          <input
            aria-label="Upload QR image"
            type="file"
            accept="image/png,image/jpeg,image/webp"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              const currentUpload = ++uploadAttempt.current;
              setChecked('');
              setConfirmed(false);
              setError('');
              setQrFileName('');
              cameraAttempt.current++;
              stop.current?.();
              setCameraActive(false);
              if (!file) return;
              if (
                file.size > 5 * 1024 * 1024 ||
                !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)
              ) {
                setError('Select a supported image up to 5 MB.');
                return;
              }
              void scanner.current
                .decodeImage(file)
                .then((payload) => {
                  if (currentUpload === uploadAttempt.current && verifyLabel(payload))
                    setQrFileName(file.name);
                })
                .catch((cause) => {
                  if (currentUpload !== uploadAttempt.current) return;
                  setChecked('');
                  setError(qrImageErrorMessage(cause));
                });
            }}
          />
        </label>
      </div>
      <div className="workspace-arrival-camera" hidden={!cameraActive}>
        <video ref={video} playsInline muted />
        <div className="action-row">
          <Btn
            variant="outline"

            onClick={() => {
              cameraAttempt.current++;
              stop.current?.();
              setCameraActive(false);
            }}
          >
            Stop camera
          </Btn>
        </div>
      </div>
      {checked && (
        <div className="workspace-arrival-receipt__verified" role="status">
          <CheckCircle2 size={17} aria-hidden="true" />
          <span>
            {qrFileName
              ? `Shipment QR verified · ${qrFileName}`
              : 'Shipment QR verified successfully.'}
          </span>
        </div>
      )}
      {checked && (
        <div className="workspace-arrival-receipt__form">
          <Input
            label={`Quantity physically received (${shipment.unit})`}
            value={quantity}
            onChange={setQuantity}
            type="number"
            min="1"
            max={(BigInt(shipment.quantity) - BigInt(shipment.received ?? '0')).toString()}
          />
          <Input
            label="Actual receipt date and time"
            type="datetime-local"
            step="1"
            value={actual}
            onChange={setActual}
          />
          {shipment.kind === 'ingredient' && !returning && (
            <Input
              label="Vehicle registration number (optional)"
              value={receiveVehicle}
              onChange={(value) => setReceiveVehicle(value.toUpperCase())}
              placeholder="e.g. VAB 1234"
              maxLength={32}
            />
          )}
          <label className="workspace-custody-detail__confirmation">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            I physically received {returning ? 'the returned goods' : 'these goods'} at{' '}
            {label(returning ? shipment.fromLocation : shipment.toLocation)}.
          </label>
        </div>
      )}
      <div className="action-row">
        <Btn
          aria-label={
            returning ? 'Confirm physical return with MetaMask' : 'Confirm receipt with MetaMask'
          }
          disabled={arrivalReceiptDisabled}
          onClick={() =>
            void run(async () => {
              const accepting =
                !returning &&
                Boolean(intake && linkedCustodyOffer) &&
                Number(shipment.custodyDecision ?? 0) === 0;
              const accepted = `${data.actor.toLowerCase()}:${shipment.shipmentId}`;
              // Acceptance and physical receipt stay two records, each approved in MetaMask.
              const progress = accepting
                ? beginWorkflowProgress(
                    ['Accept custody', 'Confirm receipt'],
                    receiptAccepted === accepted ? 1 : 0,
                  )
                : undefined;
              try {
                if (accepting && receiptAccepted !== accepted) {
                  await submit({
                    action: 'warehouse-decision',
                    shipmentId: shipment.shipmentId,
                    decision: 1,
                  });
                  setReceiptAccepted(accepted);
                  progress?.advance();
                }
                try {
                  await submit({
                    action: returning ? 'shipment-return' : 'shipment-receive',
                    shipmentId: shipment.shipmentId,
                    ...(!returning ? { kind: shipment.kind, quantity } : {}),
                    occurredAt: at,
                    qrPayload: checked,
                    ...(!returning && receiveVehicle.trim()
                      ? { vehicle: receiveVehicle.trim() }
                      : {}),
                  });
                } catch (cause) {
                  // Only a rejected prompt is safe to retry; otherwise the receipt may be sent.
                  if (accepting && (cause as { code?: string }).code === 'REJECTED')
                    setNotice(
                      'Custody accepted. Continue receipt when ready; acceptance will not be repeated.',
                    );
                  throw cause;
                }
              } finally {
                progress?.finish();
              }
              setReceiveVehicle('');
              setConfirmed(false);
              setQuantity('');
              if (!returning && section === 'intake') {
                navigateShipment('');
                setChecked('');
              }
            })
          }
        >
          {returning
            ? 'Confirm Return'
            : receiptAccepted === `${data.actor.toLowerCase()}:${shipment.shipmentId}`
              ? 'Continue receipt'
              : 'Confirm Receipt'}
        </Btn>
      </div>
      <p className="workspace-arrival-receipt__metamask-note">
        MetaMask confirmation is required. Receipt is submitted only after you approve the
        transaction.
      </p>
    </div>
  ) : Number(shipment.status) === 4 && intake ? (
    <Alert
      type="warning"
      message="Custody delivery rejected. No warehouse stock was credited. Supplier stock remains unavailable until physical return is confirmed."
    />
  ) : (
    <Alert
      type="info"
      message={
        (shipment.kind === 'product' ? Number(shipment.status) === 2 : Number(shipment.status) >= 3)
          ? 'Physical receipt has already been recorded.'
          : same(shipment.sender, data.actor) || same(shipment.recipient, data.actor)
            ? 'Receipt confirmation is not currently available for this shipment.'
            : shipmentNextAction(shipment, data.actor)
      }
    />
  );
  return (
    <div className="shipment-workspace workspace-page grid min-w-0 gap-[12px]">
      {!workflowDetail &&
        !distributorIngredientDispatch &&
        !productDeliveryOrder &&
        !reviewDeliveryOrder &&
        pageHeader}
      {!section && (
        <nav className="workspace-task-toolbar" aria-label="Shipment actions">
          <Btn
            variant={view === 'shipments' ? 'primary' : 'outline'}
            aria-pressed={view === 'shipments'}
            onClick={() => {
              setView('shipments');
              navigateShipment('');
            }}
          >
            Shipments
          </Btn>
          {(role === 'supplier' || role === 'manufacturer') && (
            <Btn
              icon={<Plus size={16} />}
              onClick={() => compose(role === 'supplier' ? 'ingredient' : 'product')}
            >
              {role === 'supplier' ? 'Send stock to custody' : 'Transfer products'}
            </Btn>
          )}
          <Btn
            variant="outline"
            onClick={() => {
              setView('locations');
              navigateShipment('');
            }}
          >
            Locations
          </Btn>
        </nav>
      )}
      {error && <Alert type="error" announce={false} message={error} />}{' '}
      {notice && <Alert type="success" message={notice} />}
      {syncing && (
        <TransactionSyncBanner
          status={syncing.status}
          syncingMessage="Confirmed. Updating your shipment…"
          txHash={syncing.txHash}
          busy={busy}
          onRetry={() =>
            void load(true)
              .then(() => {
                setSyncing(undefined);
                setError('');
              })
              .catch(() => undefined)
          }
        />
      )}
      {!data.shipmentReviewSupported && (
        <Alert
          type="warning"
          message="Custody accept/reject and Supplier-arranged delivery require the updated full contract suite. Existing records remain visible."
        />
      )}
      {trackedOrder && (
        <Card>
          <h3>Supplier → Distributor → Manufacturer</h3>
          <p>
            {trackedOrder.sellerName ?? short(trackedOrder.seller)} ·{' '}
            {trackedOrder.custodyOrder.warehouseName} ·{' '}
            {trackedOrder.buyerName ?? short(trackedOrder.buyer)}
          </p>
          <ol
            className="grid grid-cols-1 gap-[12px] pl-[20px] sm:grid-cols-2 lg:grid-cols-4"
            aria-label="Order delivery progress"
          >
            <li>
              Warehouse stock received
              <br />
              Reserved at placement: {trackedOrder.requested} {trackedOrder.custodyOrder.unit}
            </li>
            <li>
              Supplier decision
              <br />
              {Number(trackedOrder.decision?.status) === 1
                ? 'Approved'
                : Number(trackedOrder.decision?.status) === 2
                  ? 'Rejected; remaining reservation released'
                  : 'Awaiting approval'}
            </li>
            <li>
              Distributor dispatch
              <br />
              {trackedOrder.custodyOrder.dispatched} / {trackedOrder.requested}{' '}
              {trackedOrder.custodyOrder.unit}
            </li>
            <li>
              Manufacturer receipt
              <br />
              {trackedOrder.custodyOrder.received} / {trackedOrder.requested}{' '}
              {trackedOrder.custodyOrder.unit}
            </li>
          </ol>
        </Card>
      )}
      {view === 'locations' && (
        <Card>
          <h3>
            {role === 'distributor'
              ? 'Register a warehouse'
              : 'Register a dispatch / receiving location'}
          </h3>
          <Input
            label="Location name"
            value={siteName}
            onChange={setSiteName}
            required
            maxLength={160}
          />
          {!existingSite && (
            <Input
              label="Dispatch / receiving address"
              value={siteAddress}
              onChange={setSiteAddress}
              required
              maxLength={1000}
            />
          )}
          {role === 'distributor' && (
            <SelectField
              label="Use an existing registered location (optional)"
              value={existingSite}
              onChange={setExistingSite}
              options={[
                { value: '', label: 'Create a new location' },
                ...ownLocations
                  .filter(
                    (entry) => !warehouse?.warehouses.some((w) => same(w.location, entry.location)),
                  )
                  .map((entry) => ({
                    value: entry.location,
                    label: formatLocationLabel(entry, short(entry.location)),
                  })),
              ]}
            />
          )}
          <p>
            {role === 'distributor'
              ? 'A new warehouse uses two explicit MetaMask confirmations: register its location, then publish its warehouse name. If interrupted, select the existing location to finish.'
              : 'This location belongs to your connected company wallet.'}
          </p>
          <div className="action-row">
            <Btn
              disabled={busy || !siteName.trim() || (!existingSite && !siteAddress.trim())}
              onClick={() =>
                void run(async () => {
                  let location = existingSite;
                  if (!location) {
                    const prepared = await prepareOrder({
                      action: 'location',
                      operationId: crypto.randomUUID(),
                      label: siteName.trim(),
                      address: siteAddress.trim(),
                    });
                    await sign(prepared, false);
                    location = prepared.resultId;
                    setExistingSite(location);
                  }
                  if (role === 'distributor')
                    await submit({ action: 'warehouse', location, name: siteName.trim() });
                  setNotice('Location registered successfully.');
                })
              }
            >
              Register location
            </Btn>
          </div>
          <ul>
            {ownLocations.map((entry) => (
              <li key={entry.location}>{formatLocationLabel(entry, short(entry.location))}</li>
            ))}
          </ul>
        </Card>
      )}
      {view === 'shipments' && !selected && pickupOffer && (
        <div className="grid min-w-0 gap-[12px]">
          <BackNavigation
            onClick={() => {
              setPickupOfferId('');
              navigateShipment('');
            }}
          >
            Back to shipments
          </BackNavigation>
          {pickupOffer.status === 'SCHEDULED' ? (
            <CustodyPickupPanel
              offer={pickupOffer}
              data={data}
              onChanged={async () => {
                const ownerScope = authRequestScope();
                const [offersResult, stateResult] = await Promise.all([
                  getCustodyOffers(),
                  load(true),
                ]);
                if (ownerScope !== authRequestScope()) return;
                setCustodyOffers(offersResult.offers);
                let target = offersResult.offers.find((entry) =>
                  same(entry.offerId, pickupOffer.offerId),
                );
                let nextState = stateResult;
                if (!target || target.status === 'SCHEDULED' || !target.shipmentId) {
                  syncController.current?.abort();
                  const controller = new AbortController();
                  syncController.current = controller;
                  const reconciled = await reconcileRecord(
                    `custody-handoff:${pickupOffer.offerId}`,
                    async () => {
                      const [nextOffers, nextOrders] = await Promise.all([
                        getCustodyOffers(),
                        getOrders(focusedList ? 'shipment-workspace' : undefined, {
                          refresh: true,
                        }),
                      ]);
                      const updatedOffer = nextOffers.offers.find((entry) =>
                        same(entry.offerId, pickupOffer.offerId),
                      );
                      if (
                        !updatedOffer ||
                        (updatedOffer.status === 'SCHEDULED' && !updatedOffer.shipmentId)
                      ) {
                        throw Object.assign(new Error('Handoff shipment still updating'), {
                          status: 409,
                          code: 'HANDOFF_INDEX_PENDING',
                        });
                      }
                      return { nextOffers, nextOrders, updatedOffer };
                    },
                    controller.signal,
                    {
                      delays: [1500, 3000, 5000],
                      pendingCode: 'HANDOFF_INDEX_PENDING',
                      message:
                        'Confirmed, but records are still updating. Retry loading; do not submit the handoff again.',
                    },
                  );
                  if (ownerScope !== authRequestScope()) return;
                  setCustodyOffers(reconciled.nextOffers.offers);
                  setData(reconciled.nextOrders);
                  target = reconciled.updatedOffer;
                  nextState = reconciled.nextOrders;
                }
                if (target?.shipmentId) {
                  const hasShipment = (nextState?.logistics?.shipments ?? []).some((entry) =>
                    same(entry.shipmentId, target!.shipmentId),
                  );
                  if (hasShipment || target.status !== 'SCHEDULED') {
                    setPickupOfferId('');
                    navigateShipment(target.shipmentId);
                  }
                }
              }}
            />
          ) : (
            <Alert
              type="info"
              message={
                pickupOffer.shipmentId
                  ? 'Handoff confirmed. View the shipment to track delivery.'
                  : 'No pickup is waiting for this offer.'
              }
            />
          )}
          {pickupOffer.shipmentId && (
            <Btn onClick={() => navigateShipment(pickupOffer.shipmentId!)}>View shipment</Btn>
          )}
        </div>
      )}
      {view === 'shipments' &&
        !selected &&
        !pickupOffer &&
        productDeliveryOrder &&
        (() => {
          const catalogueItem = data.catalogue.find((item) =>
            same(item.itemId, productDeliveryOrder.itemId),
          );
          const recorded = confirmedOrderShipment(productDeliveryOrder, shipments);
          const productPanel = productDeliveryOrder.productDelivery && (
            <ProductDeliveryPanel
              embedded
              hideCredentialPanel={same(
                productDeliveryOrder.productDelivery?.distributor,
                data.actor,
              )}
              data={data}
              order={productDeliveryOrder}
              item={data.catalogue.find((item) => same(item.itemId, productDeliveryOrder.itemId))}
              onChanged={async () => {
                await load(true);
              }}
              reconcile={async (ready, signal) => {
                await reconcileRecord(
                  `product-delivery:${productDeliveryOrder.orderId}`,
                  async () => {
                    const next = await getOrders('order-detail', {
                      orderId: productDeliveryOrder.orderId,
                      refresh: true,
                    });
                    const target = next.orders.find((entry) =>
                      same(entry.orderId, productDeliveryOrder.orderId),
                    );
                    if (!target || !ready(target)) {
                      throw Object.assign(new Error('Delivery record still updating'), {
                        status: 409,
                        code: 'DELIVERY_INDEX_PENDING',
                      });
                    }
                    return next;
                  },
                  signal,
                  {
                    delays: [1500, 3000, 5000],
                    pendingCode: 'DELIVERY_INDEX_PENDING',
                    message:
                      'Your transaction is confirmed. The latest details are taking longer to appear.',
                  },
                );
                await load(true);
                return true;
              }}
              initialQr={same(productDeliveryOrder.orderId, initialOrderId) ? initialQr : ''}
            />
          );
          if (same(productDeliveryOrder.productDelivery?.distributor, data.actor))
            return (
              <DistributorProductDeliveryReview
                data={data}
                order={productDeliveryOrder}
                item={catalogueItem}
                originName={label(productDeliveryOrder.productDelivery.fromLocation)}
                destinationName={label(
                  productDeliveryOrder.productDelivery.toLocation ??
                    productDeliveryOrder.deliveryReceivingLocation,
                )}
                nextAction={orderNextAction(productDeliveryOrder, data.actor, catalogueItem)}
                busy={busy}
                onBack={() => navigateShipment('')}
                onRefresh={() => void load(true)}
                onChanged={() => load(true)}
              >
                {productPanel}
              </DistributorProductDeliveryReview>
            );
          return (
            <OrderDetailLayout
              enabled
              data={data}
              order={productDeliveryOrder}
              item={data.catalogue.find((item) => same(item.itemId, productDeliveryOrder.itemId))}
              role={role}
              actionMessage={orderNextAction(
                productDeliveryOrder,
                data.actor,
                data.catalogue.find((item) => same(item.itemId, productDeliveryOrder.itemId)),
              )}
              onBack={() => navigateShipment('')}
              onOpenShipment={
                confirmedOrderShipment(productDeliveryOrder, shipments)
                  ? () =>
                      navigateShipment(
                        confirmedOrderShipment(productDeliveryOrder, shipments)!.shipmentId,
                      )
                  : undefined
              }
              backLabel="Back to shipments"
              onRefresh={() => void load()}
              busy={busy}
            >
              <OrderDetailRegion area="action">
                {productDeliveryOrder.productDelivery ? (
                  productPanel
                ) : (
                  <IngredientDeliveryPanel
                    embedded
                    data={data}
                    order={productDeliveryOrder}
                    item={data.catalogue.find((item) =>
                      same(item.itemId, productDeliveryOrder.itemId),
                    )}
                    onChanged={async () => {
                      await load(true);
                    }}
                  />
                )}
              </OrderDetailRegion>
            </OrderDetailLayout>
          );
        })()}
      {view === 'shipments' &&
        !selected &&
        !pickupOffer &&
        !productDeliveryOrder &&
        reviewDeliveryOrder && (
          <DistributorIngredientDeliveryReview
            data={data}
            order={reviewDeliveryOrder}
            item={item(reviewDeliveryOrder.custodyOrder.batchId)}
            warehouseName={
              reviewDeliveryOrder.custodyOrder.warehouseName ??
              label(reviewDeliveryOrder.custodyOrder.location)
            }
            destinationName={label(reviewDeliveryOrder.custodyOrder.receivingLocation)}
            busy={busy}
            evidenceHref={
              workspacePath(role, 'sent-requests') +
              '?context=delivery&referenceId=' +
              encodeURIComponent(reviewDeliveryOrder.orderId)
            }
            onBack={() => setReviewDeliveryOrderId('')}
            onRefresh={() => void run(load)}
            onChanged={() => load(true)}
            onRecordDispatch={() => compose('ingredient', reviewDeliveryOrder.orderId)}
          />
        )}
      {view === 'shipments' &&
        !selected &&
        !pickupOffer &&
        !productDeliveryOrder &&
        !reviewDeliveryOrder && (
          <>
            {section !== 'intake' &&
              kind === 'ingredient' &&
              directIngredientDeliveries.map((entry) => (
                <Card key={entry.orderId}>
                  <h3>Direct delivery — collect from Supplier</h3>
                  <p>
                    {entry.itemName ??
                      data.catalogue.find((item) => same(item.itemId, entry.itemId))?.name ??
                      'Ingredient'}{' '}
                    - {entry.requested} {entry.unit}
                  </p>
                  <Btn onClick={() => navigateOrder(entry.orderId)}>View details</Btn>
                </Card>
              ))}
            {!section && (
              <div className="flex flex-wrap gap-[8px]" role="tablist" aria-label="Shipment type">
                {role !== 'retailer' && (
                  <>
                    <Btn
                      onClick={() => setKind('ingredient')}
                      variant={kind === 'ingredient' ? 'primary' : 'outline'}
                    >
                      Ingredients
                    </Btn>
                  </>
                )}
                {role !== 'supplier' && (
                  <Btn
                    onClick={() => setKind('product')}
                    variant={kind === 'product' ? 'primary' : 'outline'}
                  >
                    Products
                  </Btn>
                )}
              </div>
            )}
            {role === 'distributor' && section === 'deliveries' && kind === 'ingredient' ? (
              <DistributorIngredientDeliveries
                data={data}
                readyOrders={ready}
                awaitingRelease={awaitingRelease}
                shipments={distributorIngredientShipments}
                hasDirectDeliveries={directIngredientDeliveries.length > 0}
                locationName={label}
                locationDisplayName={cardLocationName}
                onReviewOrder={setReviewDeliveryOrderId}
                onRecordOrder={(deliveryOrderId) => compose('ingredient', deliveryOrderId)}
                onReviewShipment={(shipmentId) => {
                  navigateShipment(shipmentId);
                  setView('shipments');
                }}
              />
            ) : (
              <>
                {section !== 'intake' &&
                  role === 'distributor' &&
                  kind === 'ingredient' &&
                  ready.length > 0 && (
                    <Card>
                      <h3>Supplier-arranged ingredient deliveries</h3>
                      <p>
                        These quantities are already reserved in your warehouse. Open an order to
                        arrange its road shipment.
                      </p>
                      {ready.map((entry) => (
                        <div
                          key={entry.orderId}
                          className="flex flex-wrap items-center justify-between gap-[8px] border-b border-[var(--c-border)] py-[12px]"
                        >
                          <span>
                            {item(entry.custodyOrder.batchId)?.name ?? 'Ingredient'} →{' '}
                            {entry.buyerName ?? short(entry.buyer)} ·{' '}
                            {BigInt(entry.requested) - BigInt(entry.custodyOrder.dispatched)}{' '}
                            {entry.custodyOrder.unit}
                          </span>
                          <Btn onClick={() => compose('ingredient', entry.orderId)}>
                            Record physical dispatch
                          </Btn>
                        </div>
                      ))}
                    </Card>
                  )}
                {(visibleShipments.length > 0 ||
                  pickupRows.length > 0 ||
                  pendingProductRows.length > 0 ||
                  productDeliveryRows.length === 0) && (
                  <ShipmentList
                    shipments={[...pickupRows, ...pendingProductRows, ...visibleShipments]}
                    catalogue={data.catalogue}
                    actor={data.actor}
                    locationName={label}
                    locationDisplayName={cardLocationName}
                    statusLabel={listStatus}
                    onOpen={(shipmentId) => {
                      if (pendingProductRows.some((row) => same(row.workflowOrderId, shipmentId))) {
                        navigateOrder(shipmentId);
                        return;
                      }
                      const pickup = pickupRows.find((entry) => entry.shipmentId === shipmentId);
                      if (pickup) setPickupOfferId(pickup.pickupOfferId);
                      else {
                        navigateShipment(shipmentId);
                        setView('shipments');
                      }
                    }}
                  />
                )}
              </>
            )}
          </>
        )}
      {distributorIngredientDispatch && order && (
        <DistributorIngredientDispatchForm
          refreshStatus={
            <ReadModelStatus state={data} refreshing={refreshing} failed={refreshFailed} />
          }
          data={data}
          order={order}
          item={item(order.custodyOrder.batchId)}
          originName={label(source)}
          destinationName={label(destination)}
          available={available.toString()}
          unit={unit ?? 'registered unit'}
          quantity={quantity}
          onQuantityChange={setQuantity}
          vehicle={vehicle}
          onVehicleChange={setVehicle}
          actual={actual}
          onActualChange={setActual}
          expectedAt={eta}
          onExpectedAtChange={setEta}
          confirmed={confirmed}
          onConfirmedChange={setConfirmed}
          evidenceHref={
            workspacePath(role, 'sent-requests') +
            '?context=delivery&referenceId=' +
            encodeURIComponent(order.orderId)
          }
          busy={busy}
          valid={valid}
          onBack={() => {
            setView('shipments');
            setOrderId('');
          }}
          onRefresh={() => void run(load)}
          onManageLocations={() => setView('locations')}
          missingLocation={!source || !destination}
          onSubmit={recordDispatch}
        />
      )}
      {view === 'transfer' && role !== 'distributor' && (
        <Card className="dispatch-workflow-form">
          <h3>1. Select stock or an approved order</h3>
          <SelectField
            label={kind === 'ingredient' ? 'Ingredient batch' : 'Product batch'}
            loading={refreshing}
            loadingLabel="Loading stock…"
            loadError={refreshFailed ? 'Stock could not be refreshed.' : undefined}
            onRetry={() => void run(load)}
            emptyLabel="No available stock"
            value={batchId}
            onChange={setBatchId}
            required
            options={[
              { value: '', label: 'Select available stock' },
              ...(kind === 'ingredient' ? stockItems : (warehouse?.productStock ?? [])).map(
                (entry) => ({
                  value: entry.batchId,
                  label:
                    (entry.name ?? item(entry.batchId)?.name ?? short(entry.batchId)) +
                    ' · ' +
                    (kind === 'ingredient' ? entry.batch?.supplierAvailable : entry.available) +
                    ' ' +
                    entry.unit,
                }),
              ),
            ]}
          />
          <p>
            Available allocation: {available.toString()} {unit ?? ''}
          </p>
          {kind === 'product' && batchId && (
            <div className="dispatch-stock-summary">
              <CatalogueImage
                path={item(batchId)?.imagePath}
                category={item(batchId)?.category ?? 'Product'}
                alt={`${item(batchId)?.name ?? 'Selected product'} image`}
              />
              <div>
                <strong>{item(batchId)?.name ?? 'Selected product'}</strong>
                <span>{item(batchId)?.batchReference ?? short(batchId)}</span>
                <span>
                  Available allocation: {available.toString()} {unit ?? ''}
                </span>
              </div>
            </div>
          )}
          <h3>2. Confirm the route</h3>
          <>
            <SelectField
              label="Dispatch location"
              value={from}
              onChange={setFrom}
              options={[
                { value: '', label: 'Select your registered dispatch location' },
                ...ownLocations
                  .filter(
                    (entry) =>
                      kind === 'ingredient' ||
                      (!stock?.tracked && same(entry.location, stock?.productionLocation)) ||
                      stock?.locations?.some(
                        (location: OrderRecord) =>
                          same(location.location, entry.location) &&
                          BigInt(location.available) > 0n,
                      ),
                  )
                  .map((entry) => ({
                    value: entry.location,
                    label: formatLocationLabel(entry, short(entry.location)),
                  })),
              ]}
            />
            {role === 'supplier' && kind === 'ingredient' && (
              <SelectField
                label="On-chain Distributor"
                loading={refreshing}
                loadingLabel="Loading Distributors…"
                emptyLabel="No authorized Distributors"
                loadError={refreshFailed ? 'Distributors could not be refreshed.' : undefined}
                onRetry={() => void run(load)}
                value={distributor}
                onChange={(value) => {
                  setDistributor(value);
                }}
                required
                options={[
                  { value: '', label: 'Select an authorized Distributor' },
                  ...(data.distributors ?? []).map((company) => ({
                    value: company.wallet,
                    label: company.companyName,
                  })),
                ]}
              />
            )}
            {kind === 'product' && (
              <SelectField
                label="Receiving company"
                loading={refreshing}
                loadingLabel="Loading companies…"
                emptyLabel="No authorized receiving companies"
                loadError={refreshFailed ? 'Companies could not be refreshed.' : undefined}
                onRetry={() => void run(load)}
                value={recipient}
                onChange={(value) => {
                  setRecipient(value);
                  setTo('');
                }}
                options={[
                  { value: '', label: 'Select an authorized company' },
                  ...(data.companies ?? [])
                    .filter(
                      (company) =>
                        company.role === (role === 'manufacturer' ? 'DISTRIBUTOR' : 'RETAILER'),
                    )
                    .map((company) => ({ value: company.wallet, label: company.companyName })),
                ]}
              />
            )}
            {!(role === 'supplier' && kind === 'ingredient') && (
              <SelectField
                label="Receiving location"
                loading={refreshing}
                loadingLabel="Loading locations…"
                emptyLabel="No registered locations"
                loadError={refreshFailed ? 'Locations could not be refreshed.' : undefined}
                onRetry={() => void run(load)}
                value={to}
                onChange={setTo}
                options={[
                  { value: '', label: 'Select the registered receiving location' },
                  ...(kind === 'ingredient'
                    ? (warehouse?.warehouses ?? [])
                    : data.locations.filter((entry) => same(entry.company, recipient))
                  ).map((entry) => ({
                    value: entry.location,
                    label: entry.name ?? entry.label ?? label(entry.location),
                  })),
                ]}
              />
            )}
            <p>
              {label(source)} →{' '}
              {role === 'supplier' && kind === 'ingredient'
                ? distributorWarehouse
                  ? `${data.companies?.find((c) => same(c.wallet, distributor))?.companyName ?? short(distributor)} (${distributorWarehouse.name})`
                  : distributor
                    ? 'No registered warehouse found for this Distributor'
                    : 'Select an authorized Distributor'
                : label(destination)}
            </p>
            {role === 'supplier' && kind === 'ingredient' && !distributor && (
              <Alert
                type="info"
                message="Select the authorized Distributor who will receive custody of this ingredient at their warehouse."
              />
            )}
            {role === 'supplier' &&
              kind === 'ingredient' &&
              distributor &&
              !distributorWarehouse && (
                <Alert
                  type="error"
                  message="The selected Distributor has not registered a warehouse yet. Please choose a Distributor with a registered warehouse."
                />
              )}
          </>
          {(!source || !destination) && (
            <Btn variant="outline" onClick={() => setView('locations')}>
              Set up missing location
            </Btn>
          )}
          <h3>3. Record actual road dispatch</h3>
          <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2">
            <Input
              label={`Actual quantity dispatched (${unit ?? 'registered unit'})`}
              type="number"
              min="1"
              max={available.toString()}
              step="1"
              value={quantity}
              onChange={setQuantity}
              required
            />
            {!(role === 'supplier' && kind === 'ingredient') && (
              <Input
                label="Vehicle registration number"
                value={vehicle}
                onChange={(value) => setVehicle(value.toUpperCase())}
                required
                maxLength={32}
                placeholder="e.g. VAB 1234"
              />
            )}
            <Input
              label="Actual dispatch date and time"
              type="datetime-local"
              step="1"
              value={actual}
              onChange={setActual}
              required
            />
            <Input
              label="Expected arrival"
              type="datetime-local"
              step="1"
              value={eta}
              onChange={setEta}
              required
            />
          </div>
          <p>
            Confirmed by: {data.actor}. Blockchain recording time is stored separately from your
            actual dispatch time.
          </p>
          <label className="my-[12px] flex items-start gap-[8px]">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            {role === 'supplier' && kind === 'ingredient'
              ? 'I confirm these goods are physically leaving the selected location for Distributor custody.'
              : 'I confirm these goods are physically leaving the selected location in the recorded vehicle.'}
          </label>
          {order && (
            <a
              href={
                workspacePath(role, 'requests') +
                '?context=delivery&referenceId=' +
                encodeURIComponent(order.orderId)
              }
            >
              Manage Supplier credential request in Information requests
            </a>
          )}
          <h3>4. Review and submit</h3>
          <p className="workspace-list-guidance">
            Review the stock, route and dispatch details. Stock changes only after you approve the
            transaction in MetaMask.
          </p>
          <div className="action-row">
            <Btn icon={<Truck size={16} />} disabled={busy || !valid} onClick={recordDispatch}>
              Confirm dispatch with MetaMask
            </Btn>
          </div>
        </Card>
      )}
      {shipment && view === 'shipments' && workflowDetail && (
        <ShipmentWorkflowDetail
          refreshStatus={
            <ReadModelStatus state={data} refreshing={refreshing} failed={refreshFailed} />
          }
          shipment={shipment}
          statusLabel={listStatus(shipment)}
          catalogueItem={shipmentItem}
          senderName={
            distributorIngredientDelivery
              ? deliverySupplierName
              : (shipment.senderName ?? short(shipment.sender))
          }
          recipientName={
            distributorIngredientDelivery
              ? deliveryManufacturerName
              : (shipment.recipientName ?? short(shipment.recipient))
          }
          sourceName={linkedCustodyOffer?.fromLocationName ?? label(shipment.fromLocation)}
          destinationName={linkedCustodyOffer?.toLocationName ?? label(shipment.toLocation)}
          qrVerified={!!checked}
          busy={busy}
          title={
            distributorIngredientDelivery
              ? 'Ingredient Delivery'
              : section === 'intake'
                ? 'Custody Intake'
                : role === 'retailer'
                  ? 'Product Receipt'
                  : role === 'distributor'
                    ? 'Delivery Tracking'
                    : 'Shipment Tracking'
          }
          subtitle={
            distributorIngredientDelivery
              ? 'Track this warehouse-to-Manufacturer delivery and review the next required action.'
              : section === 'intake'
                ? 'Review shipment details and confirm warehouse receipt.'
                : same(shipment.recipient, data.actor)
                  ? 'Review shipment details and confirm the physical receipt.'
                  : 'Follow this shipment from dispatch to verified receipt.'
          }
          actionTitle={
            distributorIngredientDelivery
              ? 'Next action'
              : same(shipment.recipient, data.actor) || returning
                ? 'Receipt confirmation'
                : 'Next action'
          }
          backLabel="Back to shipments"
          onBack={
            embedded
              ? undefined
              : () => {
                  navigateShipment('');
                  setChecked('');
                }
          }
          onRefresh={() => void run(load)}
          receiptContent={
            distributorIngredientDelivery ? deliveryTrackingContent : arrivalReceiptContent
          }
          workflowVariant={distributorIngredientDelivery ? 'ingredient-delivery' : 'shipment'}
          additionalContent={
            (shipment.qrPayload && same(shipment.sender, data.actor)) ||
            shipment.kind === 'ingredient' ||
            shipment.credentialPanel ? (
              <div className="workspace-arrival-detail__extras">
                {shipment.qrPayload && same(shipment.sender, data.actor) && (
                  <ProductQrDisplay
                    batchId={shipment.shipmentId}
                    batchReference={'SHP-' + shipment.shipmentId.slice(2, 10).toUpperCase()}
                    productName={shipment.itemName ?? 'Registered shipment'}
                    encodedPayload={shipment.qrPayload}
                    labelTitle="Shipment receipt QR"
                    instruction="Attach to this shipment. The intended recipient scans this label before confirming physical receipt."
                  />
                )}
                {role === 'distributor' &&
                  shipment.kind === 'ingredient' &&
                  Number(shipment.status) < 3 &&
                  same(shipment.recipient, data.actor) &&
                  Number(shipment.custodyDecision) === 1 && (
                    <section className="workspace-arrival-panel" aria-label="Vehicle record">
                      <h3>
                        <Truck size={20} aria-hidden="true" /> Vehicle record
                      </h3>
                      <p className="m-0 text-[12px] text-ws-text2">
                        Record or update the vehicle registration after accepting this shipment.
                      </p>
                      <div className="workspace-arrival-detail__vehicle-form">
                        <Input
                          label="Vehicle registration number"
                          value={recordVehicle}
                          onChange={(value) => setRecordVehicle(value.toUpperCase())}
                          placeholder={shipment.vehicle || 'e.g. VAB 1234'}
                          maxLength={32}
                        />
                        <div className="action-row">
                          <Btn
                            disabled={busy || !/^[A-Z0-9 -]{2,32}$/.test(recordVehicle.trim())}
                            onClick={() =>
                              void run(async () => {
                                await submit({
                                  action: 'shipment-vehicle',
                                  shipmentId: shipment.shipmentId,
                                  vehicle: recordVehicle.trim(),
                                });
                                setRecordVehicle('');
                                setNotice('Vehicle registration updated successfully.');
                              })
                            }
                          >
                            Save vehicle
                          </Btn>
                        </div>
                      </div>
                    </section>
                  )}
                <CredentialPanelWithModal
                  key={`attach-shipment-${shipment.shipmentId}`}
                  resourceType={shipment.kind === 'product' ? 'CUSTODY_TRANSFER' : 'SHIPMENT'}
                  resourceId={shipment.shipmentId}
                  batchId={shipment.batchId}
                  actor={data.actor}
                  actorRole={role.toUpperCase()}
                  panel={shipment.credentialPanel}
                  fallbackCredentials={shipment.companyCredentials}
                  onChanged={() => load()}
                />
              </div>
            ) : undefined
          }
          technicalFields={[
            { label: 'Shipment ID', value: shipment.shipmentId },
            { label: 'Original batch ID', value: shipment.batchId },
            { label: 'Order ID', value: shipment.orderId ?? 'Not order-bound' },
            { label: 'Sender wallet', value: shipment.sender },
            { label: 'Recipient wallet', value: shipment.recipient },
            {
              label: 'Confirmed by wallet',
              value:
                shipment.confirmedBy && !/^0x0+$/.test(shipment.confirmedBy)
                  ? shipment.confirmedBy
                  : shipment.sender,
            },
            { label: 'Dispatch location ID', value: shipment.fromLocation },
            { label: 'Receiving location ID', value: shipment.toLocation },
            { label: 'Orders contract', value: data.ordersAddress ?? '' },
            {
              label: 'Transaction hash',
              value: String(shipment.transactionHash ?? shipment.txHash ?? ''),
            },
          ]}
        />
      )}
    </div>
  );
}
