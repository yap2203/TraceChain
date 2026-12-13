import { useListState } from '../../components/ui/ListNavigation';
import { PaginatedRecords, PaginationBar } from '../../components/ui/PaginatedTable';
import { BackNavigation } from '../../components/ui/BackNavigation';
import { ListPageHeader, ListToolbar, ListResultCount } from '../workspaces/shared/ui/ListPage';
import { ReadModelStatus } from './ReadModelStatus';
import { formatLocationLabel } from './location-format';
import { CatalogueImage, CompanyAvatar } from './CatalogueMedia';
import { reportError } from '../../components/ui/feedback';
import { LoadingIndicator } from '../../components/ui/LoadingIndicator';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  CalendarClock,
  CheckCircle2,
  ClipboardCheck,
  Clock3,
  Hourglass,
  Inbox,
  Package,
  PackageCheck,
  Search,
  RefreshCw,
  Send,
  ShieldCheck,
  Truck,
  XCircle,
} from 'lucide-react';
import {
  actCustodyOffer,
  createCustodyOffer,
  deliveryIdentity,
  getCustodyOffer,
  getCustodyOffers,
  getOrders,
  linkCustodyOfferShipment,
  type CustodyOffer,
  type OrderRecord,
  type OrdersState,
  type UnavailableCustodyOffer,
} from './orders.api';
import {
  Alert,
  Badge,
  Btn,
  Card,
  EmptyState,
  EntityPicker,
  type EntityOption,
  Input,
  SectionTitle,
  StatusTimeline,
  Table,
  TD,
  TR,
  StatusTabs,
  TechnicalDetails,
} from '../workspaces/shared/ui';
import type { WorkspaceRole } from '../workspaces/workspace-navigation';
import type { BadgeVariant } from '../workspaces/shared/ui/Badge';
import { workspacePath } from '../workspaces/workspace-paths';
import { proofStatusLabel, proofStatusVariant } from './DeliveryIdentityPanel';
import { custodyRows } from './custody-rows';
import { OptionalCompanyVcSelector } from './OptionalCompanyVcSection';
import { CredentialPanelWithModal } from './CredentialPanelWithModal';
import { TransactionSyncBanner } from './TransactionSyncBanner';
import { submitProductionTransaction } from '../production-flow/production-flow.transaction';
import { reconcileRecord } from '../blockchain/reconcile-record';
import { authRequestScope } from '../auth/auth-request-scope';
import { pendingMinBlock } from '../blockchain/min-block';
import type { PreparedTransaction } from '../blockchain/blockchain.api';
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const local = (offset = 0) => {
  const date = new Date(Date.now() + offset);
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
  return date.toISOString().slice(0, 16);
};
// The custody offer ends once pickup is arranged; handoff and receipt belong to the shipment.
const statusLabel: Record<CustodyOffer['status'], string> = {
  REQUESTED: 'Awaiting acceptance',
  ACCEPTED: 'Pickup time needed',
  SCHEDULED: 'Pickup arranged',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
  DISPATCHED: 'In shipment',
  RECEIVED: 'Received',
  EXPIRED: 'Expired',
};
const statusVariant: Record<CustodyOffer['status'], BadgeVariant> = {
  REQUESTED: 'pending',
  ACCEPTED: 'pending',
  SCHEDULED: 'accepted',
  DISPATCHED: 'moving',
  RECEIVED: 'verified',
  REJECTED: 'rejected',
  CANCELLED: 'expired',
  EXPIRED: 'rejected',
};
const inShipment = (offer: CustodyOffer) =>
  ['SCHEDULED', 'DISPATCHED', 'RECEIVED'].includes(offer.status);
type ServerPage = NonNullable<Awaited<ReturnType<typeof getCustodyOffers>>['pagination']>;
const isHistoryOffer = (offer: CustodyOffer) =>
  ['RECEIVED', 'REJECTED', 'CANCELLED', 'EXPIRED'].includes(offer.status);
// Whose move it is on this page: only the Distributor, until pickup is arranged.
const isMyTurn = (offer: CustodyOffer, receiver: boolean) =>
  receiver && ['REQUESTED', 'ACCEPTED'].includes(offer.status);
/** Shipments page for an offer: by recorded shipment once handed off, else by offer. */
export const custodyShipmentPath = (role: WorkspaceRole, offer: CustodyOffer) =>
  // The Distributor receives custody stock under warehouse arrivals; senders track it under shipments.
  workspacePath(
    role,
    role === 'distributor' ? 'arrivals' : offer.kind === 2 ? 'product-shipments' : 'shipments',
  ) +
  (offer.shipmentId
    ? '?shipmentId=' + encodeURIComponent(offer.shipmentId)
    : '?offerId=' + encodeURIComponent(offer.offerId));
/** The custody offer's company evidence request in Evidence exchange. */
const custodyEvidencePath = (role: WorkspaceRole, offerId: string, receiver: boolean) =>
  workspacePath(role, receiver ? 'sent-requests' : 'requests') +
  '?context=custody&referenceId=' +
  encodeURIComponent(offerId);

/**
 * Whether the Distributor may decide on an offer, given its company evidence request.
 * Pending evidence blocks both decisions; an expired, unverified request no longer blocks.
 */
export function custodyProofGate(status?: string, expiresAt = 0) {
  if (!status) return undefined;
  const verified = status === 'VERIFIED';
  const expired =
    !verified && (status === 'EXPIRED' || (expiresAt > 0 && expiresAt <= Date.now() / 1000));
  const open = status === 'NOT_REQUESTED' || verified || expired;
  return {
    status,
    expired,
    canAccept: open,
    // A declined or failed request can never verify, so rejecting stays possible.
    canReject: open || ['DECLINED', 'REJECTED'].includes(status),
  };
}

function CustodyRequestDetail({
  offer,
  role,
  actor,
  receiver,
  busy,
  pickup,
  setPickup,
  run,
  setNotice,
  locationLabel,
  onChanged,
  syncing,
  confirmAndReconcile,
}: {
  offer: CustodyOffer;
  role: WorkspaceRole;
  actor: string;
  receiver: boolean;
  busy: string;
  pickup: string;
  setPickup: (value: string) => void;
  run: (key: string, action: () => Promise<void | 'skip-reload'>) => Promise<void>;
  setNotice: (value: string) => void;
  locationLabel: (location: string) => string;
  onChanged?: () => Promise<unknown> | void;
  syncing: boolean;
  confirmAndReconcile: (
    offerId: string,
    transaction: PreparedTransaction | undefined,
    ready: (nextOffers: CustodyOffer[]) => boolean,
  ) => Promise<'synced' | 'timeout' | 'skipped'>;
}) {
  const navigate = useNavigate();
  const [attachCompanyVc, setAttachCompanyVc] = useState(false);
  const [distributorCredentialId, setDistributorCredentialId] = useState<string | null>(null);
  const [proof, setProof] = useState<{ status: string; expiresAt?: number }>(),
    [proofError, setProofError] = useState('');
  const loadProof = useCallback(async () => {
    setProofError('');
    try {
      setProof(await deliveryIdentity(offer.offerId, { action: 'status' }));
    } catch (cause) {
      if (/not found|not requested|request company identity first/i.test((cause as Error).message))
        setProof({ status: 'NOT_REQUESTED' });
      else setProofError(reportError(cause, 'Company evidence status is unavailable.'));
    }
  }, [offer.offerId]);
  useEffect(() => {
    void loadProof();
  }, [loadProof, offer.status]);
  const gate = custodyProofGate(proof?.status, Number(proof?.expiresAt ?? 0));
  const deciding = receiver && ['REQUESTED', 'ACCEPTED'].includes(offer.status);
  // Until the handoff, the Distributor can still change the arrangement (e.g. a late pickup).
  const rearranging = receiver && offer.status === 'SCHEDULED' && !offer.shipmentId;
  // Re-check time rules while the form is open, so a pickup time that passes shows its message.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!deciding && !rearranging) return;
    const timer = setInterval(() => setTick((value) => value + 1), 30_000);
    return () => clearInterval(timer);
  }, [deciding, rearranging]);
  const atLocal = (seconds?: number) => (seconds ? local(seconds * 1000 - Date.now()) : '');
  const [vehicle, setVehicle] = useState(offer.vehicle ?? ''),
    [eta, setEta] = useState(atLocal(offer.expectedAt));
  useEffect(() => {
    setAttachCompanyVc(false);
    setDistributorCredentialId(null);
    setVehicle(offer.vehicle ?? '');
    setEta(atLocal(offer.expectedAt));
  }, [offer.offerId]);
  useEffect(() => {
    if (offer.pickupAt) setPickup(atLocal(offer.pickupAt));
  }, [offer.offerId, offer.pickupAt]);
  const terminal =
    offer.status === 'REJECTED' || offer.status === 'CANCELLED' || offer.status === 'EXPIRED';
  const done = inShipment(offer);
  const steps = [
    { actor: offer.senderName, icon: <Send size={30} />, label: 'Offer sent' },
    {
      actor: offer.distributorName,
      icon: <ClipboardCheck size={30} />,
      label: 'Accepted · pickup arranged',
    },
  ].map((step, index) => ({
    ...step,
    state:
      index === 0 || done
        ? ('complete' as const)
        : !terminal
          ? ('current' as const)
          : ('pending' as const),
  }));
  // Same rules as the server; each is explained under the field instead of a silent grey button.
  const pickupError = !pickup
    ? undefined
    : !(Date.parse(pickup) > Date.now())
      ? 'This time has passed. Choose a pickup time in the future.'
      : Date.parse(pickup) >= offer.expiresAt * 1000
        ? `Choose a pickup before the offer expires on ${new Date(offer.expiresAt * 1000).toLocaleString()}.`
        : undefined;
  const pickupValid = !!pickup && !pickupError;
  const vehicleError =
    vehicle && !/^(?=.*[A-Z0-9])[A-Z0-9 -]{2,32}$/.test(vehicle)
      ? 'Use 2–32 letters, numbers, spaces or hyphens.'
      : undefined;
  const etaError =
    eta && pickup && !(Date.parse(eta) > Date.parse(pickup))
      ? 'Choose a time after the pickup.'
      : undefined;
  const arrangementValid = pickupValid && !!vehicle && !!eta && !vehicleError && !etaError;
  const evidenceHref = custodyEvidencePath(role, offer.offerId, receiver);
  const requested = !!gate && gate.status !== 'NOT_REQUESTED';
  // Speak to the viewer: an instruction on their turn, a waiting message otherwise.
  const nextAction = done
    ? `Custody offer complete. ${
        offer.status === 'SCHEDULED'
          ? receiver
            ? `Pickup and handoff continue in Shipments; ${offer.senderName} confirms the handoff.`
            : 'Print the label and confirm the handoff in Shipments.'
          : offer.status === 'DISPATCHED'
            ? receiver
              ? 'Confirm warehouse receipt in Shipments.'
              : `In transit. ${offer.distributorName} confirms receipt in Shipments.`
            : 'Warehouse receipt is recorded in Shipments.'
      }`
    : offer.status === 'REQUESTED'
      ? receiver
        ? !gate
          ? 'Checking company evidence…'
          : gate.canAccept
            ? 'Choose the pickup time, then accept, or reject the offer.'
            : gate.canReject
              ? 'The company evidence was declined or failed verification. You can reject this offer.'
              : 'Accept and reject become available after the requested company evidence is verified.'
        : `Waiting for ${offer.distributorName} to accept with a pickup time, or reject.`
      : offer.status === 'ACCEPTED'
        ? receiver
          ? 'Choose the pickup time for this stock.'
          : `Waiting for ${offer.distributorName} to arrange the pickup time.`
        : offer.status === 'REJECTED'
          ? 'This custody offer was rejected. No stock moved.'
          : 'This custody offer expired before pickup was arranged. No stock moved.';
  const NextIcon = done
    ? CheckCircle2
    : offer.status === 'REQUESTED'
      ? Hourglass
      : offer.status === 'ACCEPTED'
        ? CalendarClock
        : offer.status === 'REJECTED'
          ? XCircle
          : Clock3;

  return (
    <div className="workspace-custody-detail">
      {terminal && <Alert type="info" message="No stock moved for this custody offer." />}
      <Card>
        <div className="workspace-custody-detail__item">
          <Package size={30} aria-hidden="true" />
          <h3>{offer.itemName}</h3>
          <Badge label={statusLabel[offer.status]} variant={statusVariant[offer.status]} />
        </div>
        <StatusTimeline label="Custody offer progress" steps={steps} variant="custody" />
        <div className="workspace-custody-detail__panels">
          <section
            className="workspace-custody-detail__panel workspace-custody-detail__panel--transfer"
            aria-labelledby="custody-transfer-details-title"
          >
            <h3 id="custody-transfer-details-title">
              <Truck size={20} aria-hidden="true" /> Transfer details
            </h3>
            <div className="distributor-delivery-review__companies">
              <div>
                <span>Sender</span>
                <strong>
                  <CompanyAvatar name={offer.senderName} size="md" />
                  {offer.senderName}
                </strong>
              </div>
              <div>
                <span>Distributor</span>
                <strong>
                  <CompanyAvatar name={offer.distributorName} size="md" />
                  {offer.distributorName}
                </strong>
              </div>
            </div>
            <dl className="workspace-arrival-delivery-list">
              <div>
                <dt>Quantity</dt>
                <dd>
                  {offer.quantity} {offer.unit}
                </dd>
              </div>
              <div>
                <dt>Request expiry</dt>
                <dd>{new Date(offer.expiresAt * 1000).toLocaleString()}</dd>
              </div>
              {offer.pickupAt && (
                <div>
                  <dt>Planned pickup</dt>
                  <dd>{new Date(offer.pickupAt * 1000).toLocaleString()}</dd>
                </div>
              )}
              {offer.pickupAt && (
                <div>
                  <dt>Pickup vehicle</dt>
                  <dd>{offer.vehicle ?? 'Not arranged yet'}</dd>
                </div>
              )}
              {offer.pickupAt && (
                <div>
                  <dt>Expected warehouse arrival</dt>
                  <dd>
                    {offer.expectedAt
                      ? new Date(offer.expectedAt * 1000).toLocaleString()
                      : 'Not arranged yet'}
                  </dd>
                </div>
              )}
            </dl>
            <div className="workspace-custody-detail__route" aria-label="Custody route">
              <span>
                {offer.fromLocationName ?? locationLabel(offer.fromLocation)}
                {offer.fromLocationAddress && (
                  <small style={{ display: 'block', whiteSpace: 'pre-line' }}>
                    {offer.fromLocationAddress}
                  </small>
                )}
              </span>
              <span aria-hidden="true">→</span>
              <span>
                {offer.toLocationName ?? locationLabel(offer.toLocation)}
                {offer.toLocationAddress && (
                  <small style={{ display: 'block', whiteSpace: 'pre-line' }}>
                    {offer.toLocationAddress}
                  </small>
                )}
              </span>
            </div>
          </section>
          <section
            className="workspace-custody-detail__panel workspace-custody-detail__panel--action"
            aria-labelledby="custody-next-action-title"
          >
            <h3 id="custody-next-action-title">
              <PackageCheck size={20} aria-hidden="true" /> Next action
            </h3>
            <div className="workspace-custody-detail__next-copy workspace-custody-detail__next-copy--card">
              <span aria-hidden="true">
                <NextIcon size={20} />
              </span>
              <p>{nextAction}</p>
            </div>
            {(proofError || (gate && requested)) && (
              <section className="workspace-pickup-plan" aria-label="Company evidence">
                <h4>
                  <ShieldCheck size={18} />
                  Company evidence
                  {gate && (
                    <Badge
                      label={gate.expired ? 'Expired' : proofStatusLabel(gate.status)}
                      variant={gate.expired ? 'rejected' : proofStatusVariant(gate.status)}
                    />
                  )}
                </h4>
                {proofError ? (
                  <Alert type="error" message={proofError} />
                ) : gate?.expired ? (
                  <Alert
                    type="warning"
                    message={
                      receiver
                        ? 'The company identity request has expired. Request it again, or accept or reject without it.'
                        : 'The company identity request has expired.'
                    }
                  />
                ) : null}
                {gate && requested && (
                  <Link className="workspace-custody-detail__evidence-link" to={evidenceHref}>
                    {deciding && gate.expired
                      ? 'Request company evidence again'
                      : 'View in Evidence exchange'}
                  </Link>
                )}
              </section>
            )}
            {(deciding || rearranging) && (
              <section className="workspace-pickup-plan" aria-label="Pickup arrangement">
                <h4>
                  <CalendarClock size={18} />
                  {offer.status === 'REQUESTED'
                    ? 'Accept with pickup arrangement'
                    : offer.status === 'ACCEPTED'
                      ? 'Arrange pickup'
                      : 'Update pickup arrangement'}
                </h4>
                <Input
                  label="Planned custody pickup"
                  type="datetime-local"
                  value={pickup}
                  onChange={setPickup}
                  required
                  disabled={!gate?.canAccept}
                  min={local()}
                  max={local(offer.expiresAt * 1000 - Date.now())}
                  error={pickupError}
                />
                <Input
                  label="Pickup vehicle registration"
                  value={vehicle}
                  onChange={(value) => setVehicle(value.toUpperCase())}
                  maxLength={32}
                  required
                  disabled={!gate?.canAccept}
                  error={vehicleError}
                />
                <Input
                  label="Expected warehouse arrival"
                  type="datetime-local"
                  value={eta}
                  onChange={setEta}
                  required
                  disabled={!gate?.canAccept}
                  min={pickup || local()}
                  error={etaError}
                />
                {offer.status === 'REQUESTED' && (
                  <OptionalCompanyVcSelector
                    attach={attachCompanyVc}
                    onChange={(attach, credentialId) => {
                      setAttachCompanyVc(attach);
                      setDistributorCredentialId(attach ? credentialId : null);
                    }}
                  />
                )}
                <div className="workspace-decision-actions">
                  {offer.status === 'REQUESTED' && (
                    <Btn
                      variant="danger"
                      loading={busy === 'reject'}
                      disabled={!!busy || !gate?.canReject}
                      onClick={() =>
                        void run('reject', async () => {
                          const res = await actCustodyOffer(offer.offerId, { action: 'reject' });
                          const synced = await confirmAndReconcile(
                            offer.offerId,
                            res.transaction,
                            (next) =>
                              next.find((entry) => same(entry.offerId, offer.offerId))?.status ===
                              'REJECTED',
                          );
                          if (synced !== 'timeout') {
                            setNotice('Custody offer rejected. No stock moved.');
                          }
                          if (synced !== 'skipped') return 'skip-reload';
                        })
                      }
                    >
                      {busy === 'reject' ? 'Rejecting…' : 'Reject offer'}
                    </Btn>
                  )}
                  <Btn
                    loading={busy === 'accept'}
                    disabled={!!busy || !!syncing || !gate?.canAccept || !arrangementValid}
                    onClick={() =>
                      void run('accept', async () => {
                        const expectedPickup = Math.floor(Date.parse(pickup) / 1000);
                        const res = await actCustodyOffer(offer.offerId, {
                          action: offer.status === 'REQUESTED' ? 'accept' : 'schedule',
                          pickupAt: expectedPickup,
                          vehicle: vehicle.trim(),
                          expectedAt: Math.floor(Date.parse(eta) / 1000),
                          ...(offer.status === 'REQUESTED' && distributorCredentialId
                            ? { distributorCredentialId }
                            : {}),
                        });
                        const synced = await confirmAndReconcile(
                          offer.offerId,
                          res.transaction,
                          (next) => {
                            const updated = next.find((entry) =>
                              same(entry.offerId, offer.offerId),
                            );
                            return (
                              !!updated &&
                              updated.status === 'SCHEDULED' &&
                              updated.pickupAt === expectedPickup
                            );
                          },
                        );
                        if (synced !== 'timeout') {
                          setNotice(
                            rearranging
                              ? 'Pickup arrangement updated and shared with the sender.'
                              : 'Pickup arranged. The custody offer is complete; handoff and receipt continue in Shipments.',
                          );
                        }
                        if (synced !== 'skipped') return 'skip-reload';
                      })
                    }
                  >
                    {busy === 'accept'
                      ? 'Saving…'
                      : offer.status === 'REQUESTED'
                        ? 'Accept with pickup arrangement'
                        : offer.status === 'ACCEPTED'
                          ? 'Confirm pickup'
                          : 'Update pickup arrangement'}
                  </Btn>
                </div>
              </section>
            )}
            {(done ||
              (!receiver &&
                ['REQUESTED', 'ACCEPTED', 'SCHEDULED'].includes(offer.status) &&
                !offer.shipmentId)) && (
              <div className="workspace-custody-detail__action-footer">
                {done && offer.needsShipmentLink && offer.shipmentId && (
                  <Alert
                    type="warning"
                    message="Physical handoff was recorded, but this shipment is not yet linked on the custody offer contract."
                  />
                )}
                <div className="action-row">
                  {!receiver &&
                    ['REQUESTED', 'ACCEPTED', 'SCHEDULED'].includes(offer.status) &&
                    !offer.shipmentId && (
                      <Btn
                        variant="danger"
                        loading={busy === 'cancel'}
                        disabled={!!busy || !!syncing}
                        onClick={() =>
                          void run('cancel', async () => {
                            const res = await actCustodyOffer(offer.offerId, { action: 'cancel' });
                            const synced = await confirmAndReconcile(
                              offer.offerId,
                              res.transaction,
                              (next) =>
                                next.find((entry) => same(entry.offerId, offer.offerId))?.status ===
                                'CANCELLED',
                            );
                            if (synced !== 'timeout') {
                              setNotice('Custody offer cancelled. No stock moved.');
                            }
                            if (synced !== 'skipped') return 'skip-reload';
                          })
                        }
                      >
                        {busy === 'cancel' ? 'Cancelling…' : 'Cancel offer'}
                      </Btn>
                    )}
                  {done && (
                    <Btn
                      icon={<Truck size={16} />}
                      onClick={() => navigate(custodyShipmentPath(role, offer))}
                    >
                      Open shipment
                    </Btn>
                  )}
                  {done && offer.needsShipmentLink && offer.shipmentId && (
                    <Btn
                      variant="secondary"
                      loading={busy === 'link'}
                      disabled={!!busy || !!syncing}
                      onClick={() =>
                        void run('link', async () => {
                          const res = await linkCustodyOfferShipment(
                            offer.offerId,
                            offer.shipmentId,
                          );
                          const synced = await confirmAndReconcile(
                            offer.offerId,
                            res.transaction,
                            (next) =>
                              !next.find((entry) => same(entry.offerId, offer.offerId))
                                ?.needsShipmentLink,
                          );
                          if (synced !== 'timeout') {
                            setNotice('Shipment linked to custody offer.');
                          }
                          if (synced !== 'skipped') return 'skip-reload';
                        })
                      }
                    >
                      {busy === 'link' ? 'Linking…' : 'Link shipment to offer'}
                    </Btn>
                  )}
                </div>
              </div>
            )}
          </section>
        </div>
        <CredentialPanelWithModal
          resourceType="CUSTODY_OFFER"
          resourceId={offer.offerId}
          batchId={offer.batchId}
          actor={actor}
          actorRole={role.toUpperCase()}
          panel={offer.credentialPanel}
          onChanged={onChanged}
        />
        <div className="workspace-custody-detail__technical">
          <TechnicalDetails
            fields={[
              { label: 'Custody offer', value: offer.offerId },
              { label: 'Batch', value: offer.batchId },
              { label: 'Source location', value: offer.fromLocation },
              { label: 'Warehouse location', value: offer.toLocation },
              ...(offer.shipmentId ? [{ label: 'Shipment', value: offer.shipmentId }] : []),
            ]}
          />
        </div>
      </Card>
    </div>
  );
}

export function CustodyOffersWorkspace({
  role,
  receiver = false,
}: {
  role: WorkspaceRole;
  receiver?: boolean;
}) {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [data, setData] = useState<OrdersState>(),
    [offers, setOffers] = useState<CustodyOffer[]>([]),
    // Sender view: the server returns one tab and page at a time (search falls back to the full list).
    [serverPage, setServerPage] = useState<ServerPage>(),
    [pageNo, setPageNo] = useState(1),
    [pageSize, setPageSize] = useState(10),
    [linkedOffer, setLinkedOffer] = useState<CustodyOffer>(),
    [unavailableOffers, setUnavailableOffers] = useState<UnavailableCustodyOffer[]>([]),
    [loading, setLoading] = useState(true),
    [busy, setBusy] = useState(''),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const [search, setSearch] = useListState('CustodyOffersWorkspace.search', '');
  const [tab, setTab] = useListState<'current' | 'history'>(
    'CustodyOffersWorkspace.tab',
    'current',
  );
  const [batch, setBatch] = useState(''),
    [from, setFrom] = useState(''),
    [warehouse, setWarehouse] = useState(''),
    [quantity, setQuantity] = useState(''),
    [deadline, setDeadline] = useState(''),
    [pickup, setPickup] = useState('');
  const [attachCompanyVc, setAttachCompanyVc] = useState(false);
  const [supplierCredentialId, setSupplierCredentialId] = useState<string | null>(null);
  const [syncing, setSyncing] = useState<{
    status: 'syncing' | 'timeout';
    txHash?: string;
    offerId?: string;
  }>();
  const syncController = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => syncController.current?.abort(), []);
  const linkedId = params.get('offerId') ?? '';
  const loadGeneration = useRef(0);
  // Offers read one at a time after a write; a list read started earlier cannot put the old one back.
  const rowVersion = useRef(0);
  const confirmedOffers = useRef(new Map<string, { at: number; offer: CustodyOffer }>());
  const withConfirmed = (rows: CustodyOffer[], since: number) => {
    const newer = new Map([...confirmedOffers.current].filter(([, entry]) => entry.at > since));
    const merged = rows.map((row) => newer.get(row.offerId.toLowerCase())?.offer ?? row);
    const listed = new Set(rows.map((row) => row.offerId.toLowerCase()));
    return [
      ...[...newer].filter(([key]) => !listed.has(key)).map(([, entry]) => entry.offer),
      ...merged,
    ];
  };
  const showOffer = (offer: CustodyOffer) => {
    const at = ++rowVersion.current;
    confirmedOffers.current.set(offer.offerId.toLowerCase(), { at, offer });
    setOffers((current) =>
      current.some((entry) => same(entry.offerId, offer.offerId))
        ? current.map((entry) => (same(entry.offerId, offer.offerId) ? offer : entry))
        : [offer, ...current],
    );
    // The open offer stays on screen even when the next list page no longer holds it.
    if (same(offer.offerId, linkedId)) setLinkedOffer(offer);
  };
  const confirmAndReconcile = async (
    offerId: string,
    transaction: PreparedTransaction | undefined,
    ready: (nextOffers: CustodyOffer[]) => boolean,
  ): Promise<'synced' | 'timeout' | 'skipped'> => {
    if (!transaction || !data?.actor) return 'skipped';
    const ownerScope = authRequestScope();
    const receipt = await submitProductionTransaction(transaction, data.actor);
    if (ownerScope !== authRequestScope()) return 'skipped';
    setSyncing({ status: 'syncing', txHash: receipt?.hash, offerId });
    syncController.current?.abort();
    const controller = new AbortController();
    syncController.current = controller;
    try {
      const updatedOffer = await reconcileRecord(
        `custody-offer:${offerId}`,
        async () => {
          // Only the affected offer is read; an offer not visible yet is pending, not an error.
          const found = await getCustodyOffer(offerId, { refresh: true }).catch((cause) => {
            if ((cause as { status?: number }).status === 404) return undefined;
            throw cause;
          });
          if (!found || !ready([found.offer])) {
            throw Object.assign(new Error('Custody offer still updating'), {
              status: 409,
              code: 'CUSTODY_OFFER_INDEX_PENDING',
            });
          }
          return found.offer;
        },
        controller.signal,
        {
          pendingCode: 'CUSTODY_OFFER_INDEX_PENDING',
          message: 'Your transaction is confirmed. The latest details are taking longer to appear.',
        },
      );
      if (ownerScope === authRequestScope()) {
        showOffer(updatedOffer);
        setSyncing(undefined);
      }
      return 'synced';
    } catch {
      if (ownerScope === authRequestScope()) {
        setSyncing({ status: 'timeout', txHash: receipt?.hash, offerId });
      }
      return 'timeout';
    }
  };
  // A credential action changes only this offer, so re-read it instead of the whole list.
  const refreshOffer = async (offerId: string) => {
    const ownerScope = authRequestScope();
    const { offer } = await getCustodyOffer(offerId, { refresh: true });
    if (ownerScope !== authRequestScope()) return;
    showOffer(offer);
    setLinkedOffer((current) => (same(current?.offerId, offer.offerId) ? offer : current));
  };
  const requestedBatchId = params.get('batchId') ?? '';
  const preselectedBatch = useRef('');
  useEffect(() => {
    if (!requestedBatchId || receiver || !data || same(preselectedBatch.current, requestedBatchId))
      return;
    const match = (data.catalogue ?? []).find((item) =>
      (item.batches ?? []).some((id: string) => same(id, requestedBatchId)),
    );
    const exactId = match?.batches?.find((id: string) => same(id, requestedBatchId));
    if (exactId) {
      preselectedBatch.current = requestedBatchId;
      setBatch(exactId);
      setQuantity('');
    }
  }, [requestedBatchId, receiver, data]);
  const serverPaged = !receiver && !search.trim();
  // `behind` follows a write without blocking it, and is applied only once a read has proven it.
  const load = useCallback(
    async (refresh = false, behind = false) => {
      const ownerScope = authRequestScope();
      const generation = behind ? loadGeneration.current : ++loadGeneration.current;
      const since = rowVersion.current;
      const [result, state] = await Promise.all([
        getCustodyOffers({
          ...(serverPaged ? { tab, page: pageNo, pageSize } : {}),
          ...(refresh ? { refresh } : {}),
        }),
        // Offer actions write only CustodyOfferRegistry, which moves and reserves no stock.
        behind ? undefined : getOrders(receiver ? 'shipment-workspace' : 'browse'),
      ]);
      if (
        ownerScope !== authRequestScope() ||
        generation !== loadGeneration.current ||
        (behind && pendingMinBlock() !== undefined)
      )
        return;
      setServerPage(serverPaged ? result.pagination : undefined);
      if (serverPaged && result.pagination && result.pagination.page !== pageNo)
        setPageNo(result.pagination.page);
      setOffers(withConfirmed(result.offers, since));
      setUnavailableOffers(result.unavailableOffers ?? []);
      if (state) setData(state);
    },
    [receiver, serverPaged, tab, pageNo, pageSize],
  );
  // The page or tab may change while an action is signing, so it reloads what is shown now.
  const loadLatest = useRef(load);
  loadLatest.current = load;
  useEffect(() => {
    let active = true;
    void load()
      .catch((cause) => {
        if (active) setError(cause.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [load]);
  // The key names the running action, so only its button shows the spinner.
  const run = async (key: string, action: () => Promise<void | 'skip-reload'>) => {
    if (busy) return;
    setBusy(key);
    setError('');
    setNotice('');
    try {
      const outcome = await action();
      // A confirmed offer is already on screen, so the lists follow without blocking the action.
      if (outcome === 'skip-reload') void loadLatest.current(true, true).catch(() => undefined);
      else await loadLatest.current(true);
    } catch (cause) {
      setError(reportError(cause, 'The custody offer could not be updated.'));
    } finally {
      setBusy('');
    }
  };
  const inList = offers.find((offer) => same(offer.offerId, linkedId));
  // A link to an offer outside the loaded page is fetched on its own.
  useEffect(() => {
    if (!linkedId || inList || same(linkedOffer?.offerId, linkedId)) return;
    let active = true;
    getCustodyOffer(linkedId)
      .then((result) => active && setLinkedOffer(result.offer))
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [linkedId, inList, linkedOffer?.offerId]);
  const selected = inList ?? (same(linkedOffer?.offerId, linkedId) ? linkedOffer : undefined);
  const kind = role === 'supplier' ? 1 : 2;
  const stock: OrderRecord[] = (data?.catalogue ?? [])
    .filter(
      (item) =>
        Number(item.kind) === kind &&
        item.active &&
        !item.archived &&
        same(item.seller, data?.actor),
    )
    .flatMap((item) => item.batches.map((batchId: string) => ({ ...item, batchId })));
  const sites = (data?.locations ?? []).filter((site) => same(site.company, data?.actor));
  const warehouses = data?.logistics?.warehouses ?? [];
  const chosenWarehouse = warehouses.find((site) => same(site.location, warehouse));
  const selectedItem = stock.find((item) => same(item.batchId, batch));
  const batchExpiresAt = Number(
    selectedItem?.batchDetails?.find((entry: { batchId?: string }) => same(entry.batchId, batch))
      ?.expiresAt ?? 0,
  );
  const selectedProductStock =
    kind === 2
      ? data?.logistics?.productStock?.find((item) => same(item.batchId, batch))
      : undefined;
  const availableAtPickup =
    selectedProductStock && from
      ? selectedProductStock.tracked
        ? ((selectedProductStock.locations ?? []).find((item: OrderRecord) =>
            same(item.location, from),
          )?.available ?? '0')
        : same(selectedProductStock.productionLocation, from)
          ? selectedProductStock.available
          : '0'
      : undefined;
  const visible = offers
    .filter((offer) => data && same(receiver ? offer.distributor : offer.sender, data.actor))
    .filter((offer) =>
      [offer.itemName, offer.senderName, offer.distributorName, offer.offerId]
        .join(' ')
        .toLocaleLowerCase()
        .includes(search.trim().toLocaleLowerCase()),
    )
    // Newest first; offers without a creation time fall back to their expiry.
    .sort(
      (a, b) =>
        (Date.parse(b.createdAt ?? '') || b.expiresAt * 1000) -
        (Date.parse(a.createdAt ?? '') || a.expiresAt * 1000),
    );
  // The receiving Distributor also sees every handover recorded on chain, saved offer or not.
  const needle = search.trim().toLocaleLowerCase();
  const received = receiver && data ? custodyRows(data, offers) : [];
  const matching = received.filter((row) =>
    [row.itemName, row.company, row.companyRole, row.offer?.offerId]
      .join(' ')
      .toLocaleLowerCase()
      .includes(needle),
  );
  const shownRows = matching.filter((row) => row.history === (tab === 'history'));
  const shownOffers = visible.filter((offer) => isHistoryOffer(offer) === (tab === 'history'));
  const resultCount = receiver ? shownRows.length : (serverPage?.total ?? shownOffers.length);
  const stockOptions: EntityOption[] = stock.map((item) => {
    const detail = item.batchDetails?.find((entry: { batchId?: string }) =>
      same(entry.batchId, item.batchId),
    );
    const summary = item.batchSummaries?.[item.batchId];
    const available =
      kind === 2
        ? data?.logistics?.productStock?.find((entry) => same(entry.batchId, item.batchId))
            ?.available
        : (detail?.supplierAvailable ?? summary?.supplierAvailable);
    const expiresAt = Number(detail?.expiresAt ?? 0);
    return {
      id: item.batchId,
      title: item.name,
      media: (
        <CatalogueImage
          path={item.imagePath}
          category={item.category}
          alt={`Supplier-provided image of ${item.name}`}
        />
      ),
      subtitle: `Batch ${summary?.batchReference ?? item.batchReference ?? shortId(item.batchId)}`,
      group: item.category,
      keywords: `${item.batchId} ${item.category ?? ''}`,
      facts: [
        ...(available !== undefined
          ? [{ label: 'Available', value: amount(available, item.unit) }]
          : []),
        ...(expiresAt
          ? [{ label: 'Expires', value: new Date(expiresAt * 1000).toLocaleDateString() }]
          : []),
      ],
      disabledReason:
        expiresAt && expiresAt * 1000 <= Date.now()
          ? 'This batch has expired.'
          : available !== undefined && String(available) === '0'
            ? 'No stock available to send.'
            : undefined,
    };
  });
  const siteAvailable = (location: string) =>
    selectedProductStock
      ? selectedProductStock.tracked
        ? ((selectedProductStock.locations ?? []).find((item: OrderRecord) =>
            same(item.location, location),
          )?.available ?? '0')
        : same(selectedProductStock.productionLocation, location)
          ? selectedProductStock.available
          : '0'
      : undefined;
  const siteOptions: EntityOption[] = sites.map((site) => {
    const available = siteAvailable(site.location);
    return {
      id: site.location,
      title: site.label ?? site.name ?? 'Registered location',
      subtitle: site.address,
      keywords: site.location,
      facts:
        available !== undefined && selectedItem
          ? [{ label: 'Available here', value: amount(available, selectedItem.unit) }]
          : [],
    };
  });
  const warehouseOptions: EntityOption[] = warehouses.map((site) => {
    const address =
      site.address ?? data?.locations.find((entry) => same(entry.location, site.location))?.address;
    const shortWallet = site.distributor
      ? `${site.distributor.slice(0, 6)}...${site.distributor.slice(-4)}`
      : '';
    const companyLabel = site.distributorName ?? 'Authorized Distributor';
    const subtitle = address
      ? companyLabel !== site.name
        ? `${companyLabel} · ${address}`
        : address
      : companyLabel !== site.name
        ? companyLabel
        : shortWallet
          ? `${companyLabel} (${shortWallet})`
          : companyLabel;
    const facts: Array<{ label: string; value: string }> = [];
    if (address) facts.push({ label: 'Address', value: address });
    if (shortWallet) facts.push({ label: 'Wallet', value: shortWallet });
    return {
      id: site.location,
      title: site.name,
      subtitle,
      group: site.distributorName,
      keywords: `${site.distributor} ${address ?? ''}`,
      facts,
    };
  });
  const label = (location: string) =>
    formatLocationLabel(
      data?.locations.find((site) => same(site.location, location)),
      warehouses.find((site) => same(site.location, location))?.name ??
        'Registered company location',
    );
  const renderOffers = (page: readonly CustodyOffer[]) => (
    <>
      {!shownOffers.length ? (
        <EmptyState
          icon={receiver ? <Inbox size={38} /> : <Package size={38} />}
          title={tab === 'history' ? 'No custody history' : 'No current custody offers'}
          sub={
            tab === 'history'
              ? 'Completed, rejected, or expired custody offers will appear here.'
              : 'Active custody offers and their pickup stages will appear here.'
          }
        />
      ) : (
        <Table paginate={false} headers={['Stock', 'Company', 'Quantity', 'Stage', '']}>
          {page.map((offer) => (
            <TR
              key={offer.offerId}
              onClick={() => {
                setParams({ offerId: offer.offerId });
                setPickup('');
              }}
            >
              <TD bold>{offer.itemName}</TD>
              <TD>{receiver ? offer.senderName : offer.distributorName}</TD>
              <TD>
                {offer.quantity} {offer.unit}
              </TD>
              <TD>
                <Badge label={statusLabel[offer.status]} variant={statusVariant[offer.status]} />
              </TD>
              <TD>
                <Btn
                  variant={isMyTurn(offer, receiver) ? 'primary' : 'outline'}
                  size="sm"
                  onClick={(event) => {
                    event?.stopPropagation();
                    if (inShipment(offer)) navigate(custodyShipmentPath(role, offer));
                    else {
                      setParams({ offerId: offer.offerId });
                      setPickup('');
                    }
                  }}
                >
                  {isMyTurn(offer, receiver)
                    ? 'Take action'
                    : inShipment(offer)
                      ? 'Open shipment'
                      : 'View offer'}
                </Btn>
              </TD>
            </TR>
          ))}
        </Table>
      )}
    </>
  );
  return (
    <section
      className="workspace-flow-page workspace-page"
      aria-label={receiver ? 'Custody offers' : 'Send stock into custody'}
    >
      {params.get('offerId') ? (
        <header className="workspace-custody-detail-header">
          <BackNavigation to={workspacePath(role, receiver ? 'intake' : 'transfers')}>
            Back to custody offers
          </BackNavigation>
          <div className="workspace-custody-detail-header__title-row">
            <h2>Custody offer</h2>
            <Btn
              variant="outline"
              size="sm"
              icon={<RefreshCw size={16} />}
              loading={busy === 'refresh'}
              disabled={loading || !!busy}
              onClick={() => void run('refresh', async () => {})}
            >
              Refresh
            </Btn>
          </div>
        </header>
      ) : (
        <ListPageHeader
          title={receiver ? 'Custody offers' : 'Send to custody'}
          icon={<Inbox size={30} />}
          status={
            <ReadModelStatus
              state={data}
              refreshing={loading || busy === 'refresh'}
              failed={!!error}
            />
          }
          refreshDisabled={loading || !!busy}
          onRefresh={() => void run('refresh', async () => {})}
        />
      )}
      {error && <Alert type="error" message={error} />}
      {syncing && (
        <TransactionSyncBanner
          status={syncing.status}
          syncingMessage="Confirmed. Updating your custody offers…"
          txHash={syncing.txHash}
          busy={!!busy}
          onRetry={() =>
            void run('refresh', async () => {
              setSyncing(undefined);
            })
          }
        />
      )}
      {notice && <Alert type="success" message={notice} />}
      {!params.get('offerId') && (
        <>
          <ListToolbar
            label="Custody offer filters"
            search={
              <Input
                label="Search custody offers"
                type="search"
                icon={<Search size={17} />}
                placeholder="Search custody offers…"
                value={search}
                onChange={(next) => {
                  setSearch(next);
                  setPageNo(1);
                }}
              />
            }
            clear={!!search}
            onClear={() => {
              setSearch('');
              setPageNo(1);
            }}
          />
          {(!error || data) && (
            <ListResultCount
              count={data ? resultCount : undefined}
              singular={receiver ? 'record' : 'offer'}
              plural={receiver ? 'records' : 'offers'}
            />
          )}
        </>
      )}
      {loading ? (
        <LoadingIndicator page label="Loading custody offers…" />
      ) : error && !data ? null : selected && data ? (
        <CustodyRequestDetail
          offer={selected}
          role={role}
          actor={data.actor}
          receiver={receiver}
          busy={busy}
          pickup={pickup}
          setPickup={setPickup}
          run={run}
          setNotice={setNotice}
          locationLabel={label}
          onChanged={() => refreshOffer(selected.offerId)}
          syncing={!!syncing}
          confirmAndReconcile={confirmAndReconcile}
        />
      ) : (
        <>
          {!receiver && data && (
            <Card>
              <SectionTitle title="New custody offer" />
              <div className="workspace-offer-form">
                <EntityPicker
                  label="Your stock"
                  loading={loading || busy === 'refresh'}
                  loadingLabel="Loading stock…"
                  required
                  value={batch}
                  onChange={(id) => {
                    setBatch(id);
                    // The quantity belongs to the previous batch's unit and availability.
                    setQuantity('');
                  }}
                  options={stockOptions}
                  dialogTitle="Choose stock to send"
                  chooseLabel="Choose stock"
                  confirmLabel="Use this stock"
                  searchPlaceholder="Search name, batch reference or ID"
                  filterLabel="Categories"
                  sorts={[
                    {
                      value: 'name',
                      label: 'Name A–Z',
                      compare: (a, b) => a.title.localeCompare(b.title),
                    },
                    {
                      value: 'available',
                      label: 'Most available',
                      compare: (a, b) => factNumber(b, 'Available') - factNumber(a, 'Available'),
                    },
                    {
                      value: 'expiry',
                      label: 'Expiring soonest',
                      compare: (a, b) => factDate(a, 'Expires') - factDate(b, 'Expires'),
                    },
                  ]}
                  emptyText="You have no active stock to send. Register a batch first."
                />
                <div className="workspace-offer-field">
                  <EntityPicker
                    label="Pickup location"
                    required
                    value={from}
                    onChange={setFrom}
                    options={siteOptions}
                    dialogTitle="Choose a pickup location"
                    chooseLabel="Choose pickup location"
                    confirmLabel="Use this location"
                    searchPlaceholder="Search location or address"
                    sorts={[
                      {
                        value: 'name',
                        label: 'Name A–Z',
                        compare: (x, y) => x.title.localeCompare(y.title),
                      },
                    ]}
                    emptyText="Register a pickup location in Profile first."
                  />
                  {availableAtPickup !== undefined && selectedItem && (
                    <p role="status" className="workspace-offer-availability">
                      Available at this pickup location: <strong>{availableAtPickup}</strong>{' '}
                      {selectedItem.unit}
                    </p>
                  )}
                </div>
                <EntityPicker
                  label="Distributor warehouse"
                  loading={loading || busy === 'refresh'}
                  loadingLabel="Loading warehouses…"
                  required
                  value={warehouse}
                  onChange={setWarehouse}
                  options={warehouseOptions}
                  dialogTitle="Choose a Distributor warehouse"
                  chooseLabel="Choose warehouse"
                  confirmLabel="Use this warehouse"
                  searchPlaceholder="Search warehouse, Distributor or address"
                  filterLabel="Distributors"
                  sorts={[
                    {
                      value: 'name',
                      label: 'Name A–Z',
                      compare: (a, b) => a.title.localeCompare(b.title),
                    },
                    {
                      value: 'company',
                      label: 'Distributor A–Z',
                      compare: (a, b) => (a.subtitle ?? '').localeCompare(b.subtitle ?? ''),
                    },
                  ]}
                  emptyText="No authorized Distributor warehouses are registered yet."
                />
                <Input
                  label={`Quantity (${selectedItem?.unit ?? 'batch unit'})`}
                  value={quantity}
                  onChange={setQuantity}
                  inputMode="numeric"
                  pattern="[1-9][0-9]*"
                  required
                  disabled={!batch}
                  hint={
                    batch
                      ? stockOptions.find((option) => option.id === batch)?.facts?.[0]?.label ===
                        'Available'
                        ? `Available: ${stockOptions.find((option) => option.id === batch)!.facts![0]!.value}`
                        : undefined
                      : 'Choose stock first.'
                  }
                />
                <Input
                  label="Offer expiry"
                  type="datetime-local"
                  value={deadline}
                  onChange={setDeadline}
                  required
                  min={local()}
                  max={batchExpiresAt ? local(batchExpiresAt * 1000 - Date.now()) : undefined}
                  // Our reason replaces the browser's bare "must be … or earlier" message.
                  error={
                    !deadline
                      ? undefined
                      : !(Date.parse(deadline) > Date.now())
                        ? 'Choose a time in the future.'
                        : batchExpiresAt && Date.parse(deadline) >= batchExpiresAt * 1000
                          ? `The offer must end before this batch expires on ${new Date(batchExpiresAt * 1000).toLocaleString()}. Choose an earlier date.`
                          : undefined
                  }
                  hint={
                    batchExpiresAt
                      ? 'Must be before the batch expires on ' +
                        new Date(batchExpiresAt * 1000).toLocaleString() +
                        '.'
                      : undefined
                  }
                />
              </div>
              <div style={{ display: 'grid', gap: '0.65rem', marginTop: '0.75rem' }}>
                <OptionalCompanyVcSelector
                  attach={attachCompanyVc}
                  onChange={(attach, credentialId) => {
                    setAttachCompanyVc(attach);
                    setSupplierCredentialId(attach ? credentialId : null);
                  }}
                />
              </div>
              <div className="action-row" style={{ marginTop: '1rem' }}>
                <Btn
                  icon={<Send size={16} />}
                  loading={busy === 'create'}
                  disabled={
                    !!busy ||
                    !batch ||
                    !from ||
                    !chosenWarehouse ||
                    !/^[1-9]\d*$/.test(quantity) ||
                    !(Date.parse(deadline) > Date.now()) ||
                    (!!batchExpiresAt && Date.parse(deadline) >= batchExpiresAt * 1000)
                  }
                  onClick={() =>
                    void run('create', async () => {
                      const result = await createCustodyOffer({
                        operationId: crypto.randomUUID(),
                        kind,
                        batchId: batch,
                        quantity,
                        fromLocation: from,
                        toLocation: warehouse,
                        distributor: chosenWarehouse!.distributor,
                        expiresAt: Math.floor(Date.parse(deadline) / 1000),
                        ...(supplierCredentialId ? { supplierCredentialId } : {}),
                      });
                      const synced = await confirmAndReconcile(
                        result.offer.offerId,
                        result.transaction,
                        (next) => next.some((entry) => same(entry.offerId, result.offer.offerId)),
                      );
                      setParams({ offerId: result.offer.offerId });
                      if (synced !== 'timeout') {
                        setNotice(
                          'Offer sent. No stock moves until physical handoff is confirmed.',
                        );
                      }
                      if (synced !== 'skipped') return 'skip-reload';
                    })
                  }
                >
                  {busy === 'create' ? 'Sending…' : 'Send custody offer'}
                </Btn>
              </div>
              {!sites.length && (
                <Link to={workspacePath(role, 'profile')}>
                  Register a pickup location in Profile
                </Link>
              )}
            </Card>
          )}
          {unavailableOffers.length > 0 && (
            <Alert
              type="warning"
              message={`${unavailableOffers.length} custody ${
                unavailableOffers.length === 1 ? 'offer is' : 'offers are'
              } temporarily unavailable: ${unavailableOffers
                .map((item) => `${item.offerId} (${item.reason})`)
                .join('; ')}`}
            />
          )}
          <StatusTabs
            label={receiver ? 'Custody records' : 'Custody offers'}
            value={tab}
            onChange={(next) => {
              setTab(next);
              setPageNo(1);
            }}
            tabs={[
              {
                value: 'current',
                label: 'Current',
                count: receiver
                  ? matching.filter((row) => !row.history).length
                  : (serverPage?.counts?.current ??
                    visible.filter((offer) => !isHistoryOffer(offer)).length),
              },
              {
                value: 'history',
                label: 'History',
                count: receiver
                  ? matching.filter((row) => row.history).length
                  : (serverPage?.counts?.history ??
                    visible.filter((offer) => isHistoryOffer(offer)).length),
              },
            ]}
          />
          <Card padding="0">
            {receiver ? (
              <PaginatedRecords
                records={shownRows}
                resetKey={`${tab}:${search}`}
                label="Custody record pages"
              >
                {(page) =>
                  !shownRows.length ? (
                    <EmptyState
                      icon={<Inbox size={38} />}
                      title={
                        tab === 'history' ? 'No custody history' : 'No current custody records'
                      }
                      sub={
                        tab === 'history'
                          ? 'Stock received from Suppliers and Manufacturers will appear here.'
                          : 'Offers from Suppliers and Manufacturers will appear here.'
                      }
                    />
                  ) : (
                    <Table
                      paginate={false}
                      headers={['Stock', 'From', 'Quantity', 'Stage', 'Date', '']}
                    >
                      {page.map((row) => {
                        const offer = row.offer;
                        const handedOver = !!row.stage || (!!offer && inShipment(offer));
                        const open = () => {
                          if (offer) {
                            setParams({ offerId: offer.offerId });
                            setPickup('');
                          } else
                            navigate(
                              workspacePath(role, 'arrivals') +
                                '?shipmentId=' +
                                encodeURIComponent(row.shipmentId!),
                            );
                        };
                        return (
                          <TR key={row.key} onClick={open}>
                            <TD bold>{row.itemName}</TD>
                            <TD>
                              {row.company}
                              <br />
                              <small>{row.companyRole}</small>
                            </TD>
                            <TD>
                              {row.quantity} {row.unit}
                            </TD>
                            <TD>
                              <Badge
                                label={row.stage?.label ?? statusLabel[offer!.status]}
                                variant={row.stage?.variant ?? statusVariant[offer!.status]}
                              />
                            </TD>
                            <TD>
                              {row.date
                                ? new Date(row.date * 1000).toLocaleDateString()
                                : 'Not recorded'}
                            </TD>
                            <TD>
                              <Btn
                                variant={offer && isMyTurn(offer, true) ? 'primary' : 'outline'}
                                size="sm"
                                onClick={(event) => {
                                  event?.stopPropagation();
                                  if (offer && inShipment(offer))
                                    navigate(custodyShipmentPath(role, offer));
                                  else open();
                                }}
                              >
                                {offer && isMyTurn(offer, true)
                                  ? 'Take action'
                                  : handedOver
                                    ? 'Open shipment'
                                    : 'View offer'}
                              </Btn>
                            </TD>
                          </TR>
                        );
                      })}
                    </Table>
                  )
                }
              </PaginatedRecords>
            ) : serverPage ? (
              <>
                {renderOffers(shownOffers)}
                <PaginationBar
                  label="Custody offer pages"
                  pagination={{
                    page: serverPage.page,
                    pageSize: serverPage.pageSize,
                    total: serverPage.total,
                    setPage: setPageNo,
                    setPageSize: (size) => {
                      setPageSize(size);
                      setPageNo(1);
                    },
                  }}
                />
              </>
            ) : (
              <PaginatedRecords
                records={shownOffers}
                resetKey={`${tab}:${search}`}
                label="Custody offer pages"
              >
                {renderOffers}
              </PaginatedRecords>
            )}
          </Card>
        </>
      )}
    </section>
  );
}

function amount(value: string | number, unit: string) {
  try {
    return `${BigInt(value).toLocaleString()} ${unit}`;
  } catch {
    return `${value} ${unit}`;
  }
}
const shortId = (value: string) => `${value.slice(0, 8)}…${value.slice(-6)}`;
const factNumber = (option: EntityOption, label: string) =>
  Number(option.facts?.find((fact) => fact.label === label)?.value.replace(/[^\d.]/g, '') ?? 0);
const factDate = (option: EntityOption, label: string) =>
  Date.parse(option.facts?.find((fact) => fact.label === label)?.value ?? '') || Infinity;
