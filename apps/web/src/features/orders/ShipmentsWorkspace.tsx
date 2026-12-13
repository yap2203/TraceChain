import { OrderDetailLayout, OrderDetailRegion } from './OrderDetailLayout';
import { nextAction as orderNextAction } from './RequestsOverview';
import { useRecordId } from '../../components/ui/ListNavigation';
import { beginWorkflowProgress } from '../blockchain/transaction-progress';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { confirmedOrderShipment, shipmentNextAction } from './delivery-state';
import { shipmentStatusVariant } from '../workspaces/shared/shipment-status';
import { BackNavigation } from '../../components/ui/BackNavigation';
import { formatLocationLabel } from './location-format';
import { reconcileLocation, type PendingLocation } from './location-reconciliation';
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
  invalidateLocationCaches,
  getCustodyOffer,
  getCustodyOffers,
  type CustodyOffer,
  prepareLogistics,
  prepareOrder,
  attachCompanyCredential,
  type CredentialPanelItem,
  type OrderRecord,
  type OrdersState,
} from './orders.api';
import {
  submitProductionTransaction,
  WorkflowRefreshPendingError,
} from '../production-flow/production-flow.transaction';
import { reconcileRecord } from '../blockchain/reconcile-record';
import { pendingMinBlock } from '../blockchain/min-block';
import { TransactionSyncBanner } from './TransactionSyncBanner';
import { authRequestScope } from '../auth/auth-request-scope';
import { ProductQrDisplay } from '../product-traceability/ProductQrDisplay';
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
  StatusTabs,
  StatusTimeline,
  TechnicalDetails,
} from '../workspaces/shared/ui';
import { workspacePageTitle, type WorkspaceRole } from '../workspaces/workspace-navigation';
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
      : (['Unknown', 'Sent to manufacturer', 'Partially received', 'Received'][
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
    [receiveVehicle, setReceiveVehicle] = useState('');
  const uploadAttempt = useRef(0);
  const lock = useRef(false),
    video = useRef<HTMLVideoElement>(null),
    stop = useRef<() => void>(undefined),
    cameraAttempt = useRef(0),
    scanner = useRef(new ZxingTransferQrReader());
  const focusedList =
    view === 'shipments' && !selected && !selectedDeliveryOrder && !reviewDeliveryOrderId;
  const loadGeneration = useRef(0);
  // Bumped when one record is patched in, so a list read started earlier cannot put the old one back.
  const rowVersion = useRef(0);
  const load = useCallback(
    async (refresh = false) => {
      const generation = ++loadGeneration.current;
      const rows = rowVersion.current;
      setRefreshing(true);
      setRefreshFailed(false);
      try {
        const result = await getOrders(focusedList ? 'shipment-workspace' : undefined, { refresh });
        if (generation === loadGeneration.current && rows === rowVersion.current) setData(result);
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
  // The confirmed order is already on screen, so the list follows without blocking. It is applied only
  // once a read has proven it includes the write, and never over a newer load().
  const loadBehind = () => {
    const seen = loadGeneration.current;
    const rows = rowVersion.current;
    void getOrders(focusedList ? 'shipment-workspace' : undefined, { refresh: 'sync' })
      .then((result) => {
        if (
          seen === loadGeneration.current &&
          rows === rowVersion.current &&
          pendingMinBlock() === undefined
        )
          setData(result);
      })
      .catch(() => undefined);
  };
  /** One shipment, served at the receipt block, so it does not wait for the event index. */
  const readShipment = async (shipmentId: string) =>
    (await getOrders('shipment-detail', { shipmentId, refresh: 'sync' })).logistics?.shipments.find(
      (entry) => same(entry.shipmentId, shipmentId),
    );
  const showShipment = (row: OrderRecord) => {
    rowVersion.current += 1;
    setData((current) => {
      if (!current?.logistics) return current;
      const rows = current.logistics.shipments;
      return {
        ...current,
        logistics: {
          ...current.logistics,
          shipments: rows.some((entry) => same(entry.shipmentId, row.shipmentId))
            ? rows.map((entry) => (same(entry.shipmentId, row.shipmentId) ? row : entry))
            : [...rows, row],
        },
      };
    });
  };
  const showOrder = (row: OrderRecord) => {
    rowVersion.current += 1;
    setData(
      (current) =>
        current && {
          ...current,
          orders: current.orders.map((entry) => (same(entry.orderId, row.orderId) ? row : entry)),
        },
    );
  };
  /** After a credential action on an order: re-read only that order. */
  const refreshOrder = async (orderId: string) => {
    const ownerScope = authRequestScope();
    const row = (await getOrders('order-detail', { orderId, refresh: 'sync' })).orders.find(
      (entry) => same(entry.orderId, orderId),
    );
    if (ownerScope !== authRequestScope()) return;
    if (row) showOrder(row);
    loadBehind();
  };
  /** After a credential action: re-read only this shipment. */
  const refreshShipment = async (shipmentId: string) => {
    const ownerScope = authRequestScope();
    const row = await readShipment(shipmentId);
    if (ownerScope !== authRequestScope()) return;
    if (row) showShipment(row);
    loadBehind();
  };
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
    createdShipmentId?: string,
  ) => {
    // A new shipment has no earlier status: it is done as soon as it can be read.
    const previousStatus = createdShipmentId ? undefined : shipment?.status;
    const targetShipmentId = createdShipmentId ?? shipment?.shipmentId;
    const ownerScope = authRequestScope();
    const receipt = await submitProductionTransaction(prepared.transaction, data!.actor);
    setSyncing({ shipmentId: targetShipmentId, txHash: receipt?.hash, status: 'syncing' });
    if (targetShipmentId) {
      const unchanged = (row?: OrderRecord) =>
        !row ||
        (expectStatusChange &&
          previousStatus !== undefined &&
          Number(row.status) === Number(previousStatus));
      const apply = (row: OrderRecord) => {
        showShipment(row);
        setSyncing(undefined);
        loadBehind();
      };
      const timedOut = () =>
        setSyncing({ shipmentId: targetShipmentId, txHash: receipt?.hash, status: 'timeout' });
      let first: OrderRecord | undefined;
      try {
        first = await readShipment(targetShipmentId);
      } catch {
        timedOut();
        throw new WorkflowRefreshPendingError();
      }
      if (ownerScope !== authRequestScope()) return;
      if (!unchanged(first)) return apply(first!);
      // Keep checking in the background; the action itself is already confirmed.
      syncController.current?.abort();
      const controller = new AbortController();
      syncController.current = controller;
      void reconcileRecord(
        `shipment:${targetShipmentId}`,
        async () => {
          const next = await readShipment(targetShipmentId);
          if (unchanged(next))
            throw Object.assign(new Error('Shipment still updating'), {
              status: 409,
              code: 'SHIPMENT_INDEX_PENDING',
            });
          return next!;
        },
        controller.signal,
        {
          pendingCode: 'SHIPMENT_INDEX_PENDING',
          message:
            'Your action is confirmed on the blockchain. Your records are still updating, so check again in a moment. You do not need to do it again.',
        },
      ).then(
        (row) => {
          if (ownerScope === authRequestScope()) apply(row);
        },
        () => {
          if (ownerScope === authRequestScope()) timedOut();
        },
      );
      return;
    }
    try {
      await load(true);
    } catch {
      setSyncing({ shipmentId: targetShipmentId, txHash: receipt?.hash, status: 'timeout' });
      throw new WorkflowRefreshPendingError();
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
      const creates = ['product-dispatch', 'stock-dispatch', 'order-dispatch'].includes(
        String(values.action),
      );
      await sign(
        prepared,
        values.action !== 'warehouse-decision',
        creates ? prepared.resultId : undefined,
      );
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
  /** Reads only the confirmed location and puts it in place; the list follows behind. */
  const showLocation = async (pending: PendingLocation, warehouseName: string) => {
    const ownerScope = authRequestScope();
    invalidateLocationCaches();
    const result = await reconcileLocation(pending, new AbortController().signal).catch(() => {
      loadBehind();
      throw new WorkflowRefreshPendingError();
    });
    if (ownerScope !== authRequestScope()) return;
    // A list read that started before this answer must not drop the new row.
    invalidateLocationCaches();
    rowVersion.current += 1;
    const added = { ...result.location, company: result.wallet };
    const others = <T extends OrderRecord>(rows: T[]) =>
      rows.filter((entry) => !same(entry.location, added.location));
    setData(
      (current) =>
        current && {
          ...current,
          locations: [...others(current.locations), added],
          logistics:
            current.logistics && added.warehouse
              ? {
                  ...current.logistics,
                  warehouses: [
                    ...others(current.logistics.warehouses),
                    {
                      location: added.location,
                      name: warehouseName,
                      distributor: result.wallet,
                      address: added.address,
                    },
                  ],
                }
              : current.logistics,
        },
    );
    loadBehind();
  };
  const registerSite = async () => {
    const actor = data!.actor;
    const name = siteName.trim();
    let location = existingSite;
    let pending: PendingLocation | undefined;
    if (!location) {
      const prepared = await prepareOrder({
        action: 'location',
        operationId: crypto.randomUUID(),
        label: name,
        address: siteAddress.trim(),
      });
      const receipt = await submitProductionTransaction(prepared.transaction, actor);
      location = prepared.resultId;
      setExistingSite(location);
      pending = {
        location,
        wallet: actor,
        chainId: prepared.transaction.chainId,
        contractAddress: prepared.transaction.to,
        transactionHash: receipt?.hash,
        confirmed: true,
      };
    }
    let failure: unknown;
    if (role === 'distributor') {
      // The server checks the location with a contract read, so no list reload is needed first.
      try {
        const prepared = await prepareLogistics({
          action: 'warehouse',
          operationId: crypto.randomUUID(),
          location,
          name,
        });
        const receipt = await submitProductionTransaction(prepared.transaction, actor);
        const base =
          pending ??
          (data!.chainId && data!.ordersAddress
            ? {
                location,
                wallet: actor,
                chainId: data!.chainId,
                contractAddress: data!.ordersAddress,
                confirmed: true,
              }
            : undefined);
        if (base) pending = { ...base, warehouseTransaction: receipt?.hash };
      } catch (cause) {
        failure = cause;
      }
    }
    // A confirmed location is shown even when the warehouse step did not finish.
    if (pending?.transactionHash || pending?.warehouseTransaction)
      await showLocation(pending, name).catch((cause) => {
        failure ??= cause;
      });
    else if (!failure) loadBehind();
    if (failure) throw failure;
    setNotice('Location registered successfully.');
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
  const [dispatchVc, setDispatchVc] = useState<{ attach: boolean; credentialId: string | null }>({
    attach: false,
    credentialId: null,
  });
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
      if (
        kind !== 'product' &&
        role === 'distributor' &&
        dispatchVc.attach &&
        dispatchVc.credentialId
      ) {
        try {
          // The order contract accepts only buyer and seller, so a Distributor attaches on the
          // record the panel names (its custody position).
          const target = order?.credentialPanel?.items.find(
            (entry: CredentialPanelItem) =>
              entry.credentialKind === 'COMPANY_ROLE' &&
              same(entry.holderWallet, data!.actor) &&
              entry.attachTarget,
          )?.attachTarget;
          if (!target) throw new Error('No attach target');
          await attachCompanyCredential({
            target:
              target.resourceType === 'ORDER' ? 0 : target.resourceType === 'SHIPMENT' ? 1 : 2,
            resourceId: target.resourceId,
            credentialId: dispatchVc.credentialId,
            actor: data!.actor,
          });
        } catch {
          setNotice('Dispatch confirmed. Your company credential was not attached.');
        }
        setDispatchVc({ attach: false, credentialId: null });
      }
      const row = await readShipment(result.resultId).catch(() => undefined);
      if (row) showShipment(row);
      loadBehind();
      // Leave the review: the dispatch is recorded, so it must not offer to record it again.
      setReviewDeliveryOrderId('');
      setView('shipments');
      if (row) {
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
  };
  // The review page records the dispatch in place, so load that order's dispatch state.
  useEffect(() => {
    if (role !== 'distributor' || !reviewDeliveryOrderId) return;
    setKind('ingredient');
    setOrderId(reviewDeliveryOrderId);
    setVehicle('');
    setQuantity('');
    setConfirmed(false);
    setActual(localTime());
    setEta(localTime(4 * 3600000));
    setDispatchVc({ attach: false, credentialId: null });
  }, [role, reviewDeliveryOrderId]);
  const listLanding =
    view === 'shipments' &&
    !selected &&
    !selectedDeliveryOrder &&
    !pickupOfferId &&
    !reviewDeliveryOrderId;
  const pageHeader = listLanding ? (
    <ListPageHeader
      title={workspacePageTitle(
        role,
        section === 'intake'
          ? 'arrivals'
          : kind === 'product' && role !== 'retailer'
            ? 'product-shipments'
            : 'shipments',
      )}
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
      action={
        <div className="flex flex-wrap items-center gap-3">
          <ReadModelStatus state={data} refreshing={!!data && refreshing} failed={refreshFailed} />
          <Btn
            variant="outline"
            size="sm"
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
      <Alert type="info" message="Accept or reject this custody delivery first." />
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
        <>
          <StatusTabs
            variant="tabs"
            label="Shipment sections"
            value={view === 'locations' ? 'locations' : 'shipments'}
            onChange={(next) => {
              setView(next);
              navigateShipment('');
            }}
            tabs={[
              { value: 'shipments', label: 'Shipments' },
              { value: 'locations', label: 'Locations' },
            ]}
          />
          {(role === 'supplier' || role === 'manufacturer') && (
            <div className="workspace-task-toolbar">
              <Btn
                icon={<Plus size={16} />}
                onClick={() => compose(role === 'supplier' ? 'ingredient' : 'product')}
              >
                {role === 'supplier' ? 'Send stock to custody' : 'Transfer products'}
              </Btn>
            </div>
          )}
        </>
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
          {role === 'distributor' && (
            <p>
              A new warehouse uses two explicit MetaMask confirmations: register its location, then
              publish its warehouse name. If interrupted, select the existing location to finish.
            </p>
          )}
          <div className="action-row">
            <Btn
              disabled={busy || !siteName.trim() || (!existingSite && !siteAddress.trim())}
              onClick={() => void run(registerSite)}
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
                syncController.current?.abort();
                const controller = new AbortController();
                syncController.current = controller;
                const stillUpdating = () =>
                  Object.assign(new Error('Handoff shipment still updating'), {
                    status: 409,
                    code: 'HANDOFF_INDEX_PENDING',
                  });
                // Only this offer and its shipment are read; the lists follow behind.
                const { offer, row } = await reconcileRecord(
                  `custody-handoff:${pickupOffer.offerId}`,
                  async () => {
                    const { offer } = await getCustodyOffer(pickupOffer.offerId, {
                      refresh: true,
                    }).catch((cause) => {
                      throw (cause as { status?: number }).status === 404 ? stillUpdating() : cause;
                    });
                    if (offer.status === 'SCHEDULED' && !offer.shipmentId) throw stillUpdating();
                    const row = offer.shipmentId ? await readShipment(offer.shipmentId) : undefined;
                    return { offer, row };
                  },
                  controller.signal,
                  {
                    pendingCode: 'HANDOFF_INDEX_PENDING',
                    message:
                      'Your action is confirmed on the blockchain. Your records are still updating, so check again in a moment. You do not need to do it again.',
                  },
                );
                if (ownerScope !== authRequestScope()) return;
                setCustodyOffers((current) =>
                  current.map((entry) => (same(entry.offerId, offer.offerId) ? offer : entry)),
                );
                if (row) showShipment(row);
                if (offer.shipmentId && (row || offer.status !== 'SCHEDULED')) {
                  setPickupOfferId('');
                  navigateShipment(offer.shipmentId);
                }
                loadBehind();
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
                const ownerScope = authRequestScope();
                const confirmed = await reconcileRecord(
                  `product-delivery:${productDeliveryOrder.orderId}`,
                  async () => {
                    const next = await getOrders('order-detail', {
                      orderId: productDeliveryOrder.orderId,
                      refresh: 'sync',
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
                    pendingCode: 'DELIVERY_INDEX_PENDING',
                    message:
                      'Your transaction is confirmed. The latest details are taking longer to appear.',
                  },
                );
                if (ownerScope !== authRequestScope()) return true;
                const updated = confirmed.orders.find((entry) =>
                  same(entry.orderId, productDeliveryOrder.orderId),
                )!;
                showOrder(updated);
                loadBehind();
                return true;
              }}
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
                onChanged={() => refreshOrder(productDeliveryOrder.orderId)}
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
              <OrderDetailRegion area="action">{productPanel}</OrderDetailRegion>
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
            onBack={() => setReviewDeliveryOrderId('')}
            onRefresh={() => void run(load)}
            onChanged={() => refreshOrder(reviewDeliveryOrder.orderId)}
            onRecordDispatch={recordDispatch}
            dispatch={{
              available: available.toString(),
              unit: unit ?? 'registered unit',
              quantity,
              onQuantityChange: setQuantity,
              vehicle,
              onVehicleChange: setVehicle,
              actual,
              onActualChange: setActual,
              expectedAt: eta,
              onExpectedAtChange: setEta,
              confirmed,
              onConfirmedChange: setConfirmed,
              valid,
            }}
            vc={dispatchVc}
            onVcChange={setDispatchVc}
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
            {!section && role !== 'retailer' && role !== 'supplier' && (
              <StatusTabs
                variant="tabs"
                label="Shipment type"
                value={kind}
                onChange={setKind}
                tabs={[
                  { value: 'ingredient', label: 'Ingredients' },
                  { value: 'product', label: 'Products' },
                ]}
              />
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
          <p>Confirmed by: {data.actor}</p>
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
              ? 'Ingredient delivery'
              : section === 'intake'
                ? 'Custody intake'
                : role === 'retailer'
                  ? 'Shipment receipt'
                  : role === 'distributor'
                    ? 'Delivery tracking'
                    : 'Shipment tracking'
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
                    instruction="Attach to this shipment."
                  />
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
                  onChanged={() => refreshShipment(shipment.shipmentId)}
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
