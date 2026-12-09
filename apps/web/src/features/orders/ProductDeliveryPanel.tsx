import { notify, reportError } from '../../components/ui/feedback';
import { useEffect, useRef, useState } from 'react';
import { Factory, PackageCheck, ShieldCheck, Store, Truck, XCircle } from 'lucide-react';
import { Alert, Btn, Input, StatusTimeline, WorkflowHelp } from '../workspaces/shared/ui';
import {
  attachTransferCompanyCredential,
  prepareLogistics,
  type OrdersState,
  type OrderRecord,
} from './orders.api';
import { OptionalCompanyVcSelector } from './OptionalCompanyVcSection';
import { TransactionSyncBanner } from './TransactionSyncBanner';
import { submitProductionTransaction } from '../production-flow/production-flow.transaction';
import { workspacePath } from '../workspaces/workspace-paths';
import { CredentialPanelWithModal } from './CredentialPanelWithModal';
/** Link that looks like the page's outline buttons. */
const linkButton =
  'workspace-button inline-flex w-full min-h-[38px] items-center justify-center gap-[6px] rounded-[8px] border border-solid border-ws-border2 bg-transparent px-[18px] py-[9px] text-[length:var(--text-body,14px)] font-semibold text-ws-text2 no-underline';
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const localTime = (offset = 0) => {
  const d = new Date(Date.now() + offset);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 19);
};
export function ProductDeliveryPanel({
  data,
  order,
  item,
  onChanged,
  reconcile,
  embedded = false,
  hideShipmentLink = false,
  hideCredentialPanel = false,
}: {
  data: OrdersState;
  order: OrderRecord;
  item?: OrderRecord;
  onChanged: () => Promise<void>;
  reconcile?: (ready: (order: OrderRecord) => boolean, signal: AbortSignal) => Promise<boolean>;
  embedded?: boolean;
  /** The page already offers a "View shipment & receipt" button. */
  hideShipmentLink?: boolean;
  /** Set where the surrounding page already shows this order's credential panel. */
  hideCredentialPanel?: boolean;
  credentialReady?: boolean;
}) {
  const r = order.productDelivery;
  const manufacturer = same(order.seller, data.actor),
    retailer = same(order.buyer, data.actor),
    carrier = same(r?.distributor, data.actor);
  const approvalDeadline =
    Number(order.decision?.recordedAt) > 0
      ? Math.min(Number(order.expiresAt), Number(order.decision.recordedAt) + 48 * 3600)
      : Number(order.expiresAt);
  const stage = Number(
    (Number(r?.stage) > 0 ? r.stage : undefined) ??
      (Number(order.status) >= 3 || approvalDeadline <= Date.now() / 1000
        ? 6
        : Number(order.decision?.status) === 1
          ? 1
          : 0),
  );
  const [vehicle, setVehicle] = useState(''),
    [actual, setActual] = useState(localTime()),
    [eta, setEta] = useState(localTime(4 * 3600000));
  const [confirmed, setConfirmed] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const [refreshRequired, setRefreshRequired] = useState(false);
  const [confirmedAtStage, setConfirmedAtStage] = useState<number>();
  const [syncing, setSyncing] = useState<{ txHash?: string; status: 'syncing' | 'timeout' }>();
  const [credentialRequired, setCredentialRequired] = useState('');
  const [vc, setVc] = useState<{ attach: boolean; credentialId: string | null }>({
    attach: false,
    credentialId: null,
  });
  const stageLocked = refreshRequired || !!syncing || confirmedAtStage === stage;
  const syncController = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    setRefreshRequired(false);
    setConfirmedAtStage(undefined);
    setSyncing(undefined);
  }, [stage]);
  const lock = useRef(false);
  useEffect(() => () => syncController.current?.abort(), []);
  useEffect(() => {
    setConfirmed(false);
    setActual(localTime());
    setEta(localTime(4 * 3600000));
  }, [order.orderId, stage, data.actor]);
  useEffect(() => {
    setRefreshRequired(false);
    setConfirmedAtStage(undefined);
    setSyncing(undefined);
    syncController.current?.abort();
  }, [order.orderId, data.actor]);
  const run = async (input: Record<string, unknown>) => {
    if (lock.current || stageLocked) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    setCredentialRequired('');
    let mined = false;
    let minedHash: string | undefined;
    try {
      const p = await prepareLogistics({
        ...input,
        orderId: order.orderId,
        operationId: crypto.randomUUID(),
      });
      const receipt = await submitProductionTransaction(p.transaction, data.actor);
      mined = true;
      minedHash = receipt?.hash;
      // The dispatch is already final; a skipped or failed VC attachment never undoes it.
      if (input.action === 'product-order-dispatch' && vc.attach && vc.credentialId) {
        try {
          await attachTransferCompanyCredential({
            transferId: p.resultId,
            credentialId: vc.credentialId,
            actor: data.actor,
          });
        } catch {
          notify(
            'Dispatch recorded. You can attach your company credential from the shipment.',
            'info',
          );
        }
      }
      setConfirmedAtStage(stage);
      setSyncing({ txHash: minedHash, status: 'syncing' });
      if (reconcile) {
        syncController.current?.abort();
        const controller = new AbortController();
        syncController.current = controller;
        const action = String(input.action ?? '');
        const ready = (nextOrder: OrderRecord) => {
          const nextStage = Number(nextOrder.productDelivery?.stage ?? 0);
          if (action === 'product-order-dispatch') return nextStage >= 4;
          if (action === 'product-order-close')
            return nextStage === 6 || Number(nextOrder.status) === 3;
          return true;
        };
        await reconcile(ready, controller.signal);
      }
      await onChanged();
      setSyncing(undefined);
      if (reconcile) setNotice('Product delivery action confirmed on-chain.');
    } catch (cause) {
      if (mined) {
        setSyncing({ txHash: minedHash, status: 'timeout' });
        setRefreshRequired(true);
      }
      if ((cause as { code?: string }).code === 'PRODUCT_CREDENTIAL_REQUIRED') {
        setCredentialRequired((cause as Error).message);
        return;
      }
      if (!mined) setError(reportError(cause, 'Product delivery failed.'));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  const batchId = order.requestedBatch ?? item?.batches?.[0];
  const role = manufacturer ? 'manufacturer' : retailer ? 'retailer' : 'distributor';
  const actualAt = Math.floor(Date.parse(actual) / 1000),
    expectedAt = Math.floor(Date.parse(eta) / 1000);
  const validTransport =
    /^(?=.*[A-Z0-9])[A-Z0-9 -]{2,32}$/.test(vehicle.trim().toUpperCase()) &&
    actualAt > 0 &&
    actualAt <= Date.now() / 1000 &&
    expectedAt > Date.now() / 1000;
  const proofBlocked =
    !!r?.identityChallenge &&
    !/^0x0+$/.test(r.identityChallenge) &&
    (!r.identityCredentialHash ||
      /^0x0+$/.test(r.identityCredentialHash) ||
      Number(r.identityValidUntil) <= Date.now() / 1000);
  const ownVcAttached = [
    ...(order.credentialPanel?.items ?? []),
    ...(order.companyCredentials ?? []),
  ].some(
    (entry: OrderRecord) =>
      same(entry.holderWallet ?? entry.wallet, data.actor) &&
      (entry.credentialKind ?? 'COMPANY_ROLE') === 'COMPANY_ROLE' &&
      entry.attached,
  );
  const dispatching = carrier && stage === 3 && Number(r?.mode) === 2;
  const canAttachOwn = dispatching && !ownVcAttached;
  if (stage === 0) return null;
  return (
    <section
      aria-label="Product delivery tracking"
      className={
        embedded
          ? 'grid min-w-0 gap-3'
          : 'delivery-panel grid min-w-0 gap-[16px] rounded-xl border border-[var(--c-border)] p-[16px]'
      }
    >
      {!embedded && (
        <>
          <h3 className="m-0">Manufacturer → Distributor → Retailer</h3>
          <StatusTimeline
            label="Product delivery progress"
            variant="arrival"
            steps={[
              {
                label: 'Manufacturer approves',
                actor: order.sellerName ?? 'Manufacturer',
                icon: <Factory size={22} />,
                state:
                  Number(order.decision?.status) === 1
                    ? ('complete' as const)
                    : ('pending' as const),
              },
              {
                label: 'Distributor delivers',
                actor: r?.distributorName ?? 'Delivery company',
                icon: <Truck size={22} />,
                state:
                  stage === 5
                    ? ('complete' as const)
                    : stage >= 1 && stage <= 4
                      ? ('current' as const)
                      : ('pending' as const),
              },
              {
                label: 'Retailer receives',
                actor: order.buyerName ?? 'Retailer',
                icon: <Store size={22} />,
                state: stage === 5 ? ('complete' as const) : ('pending' as const),
              },
            ]}
          />
          <strong role="status">
            {
              [
                'Awaiting approval',
                'Updating delivery assignment',
                'Updating delivery assignment',
                'Ready for physical dispatch',
                'In transit to Retailer',
                'Received by Retailer',
                'Cancelled / expired',
              ][stage]
            }
          </strong>
          <p>
            {item?.name ?? 'Registered product'} · {order.requested} {item?.unit} · From received
            Distributor custody
          </p>
        </>
      )}
      {error && <Alert type="error" announce={false} message={error} />}
      {syncing && (
        <TransactionSyncBanner
          announce={false}
          status={syncing.status}
          syncingMessage="Confirmed. Updating your order…"
          txHash={syncing.txHash}
          busy={busy}
          onRetry={() =>
            void onChanged()
              .then(() => {
                setSyncing(undefined);
                setRefreshRequired(false);
                setError('');
              })
              .catch(() => undefined)
          }
        />
      )}
      {refreshRequired && !syncing && (
        <Alert
          type="info"
          message="Your transaction is confirmed. The latest details are taking longer to appear."
        />
      )}
      {notice && <Alert type="success" message={notice} />}
      {!data.productDeliverySupported && (
        <Alert
          type="warning"
          message="Product order delivery needs the updated complete contract suite. Existing stock and records remain intact."
        />
      )}
      {manufacturer && stage === 1 && (
        <Alert
          type="info"
          message="Approval authorizes delivery. Refresh to load the confirmed Distributor assignment; do not approve again."
        />
      )}
      {r && stage >= 2 && stage <= 3 && manufacturer && !carrier && (
        <a
          className={linkButton}
          href={`/manufacturer/information-requests?context=delivery&referenceId=${encodeURIComponent(order.orderId)}`}
        >
          <ShieldCheck size={16} aria-hidden="true" />
          Manage requested company evidence
        </a>
      )}
      {carrier && stage === 3 && Number(r?.mode) === 2 && (
        <div className="delivery-action-section grid gap-[12px]">
          <h4>Record physical dispatch</h4>
          {canAttachOwn && (
            <OptionalCompanyVcSelector
              attach={vc.attach}
              onChange={(attach, credentialId) => setVc({ attach, credentialId })}
            />
          )}
          {proofBlocked && (
            <Alert
              type="warning"
              message="Verify the requested Manufacturer company proof before pickup or dispatch."
            />
          )}
          <Input
            label="Vehicle registration"
            value={vehicle}
            onChange={setVehicle}
            maxLength={32}
            required
          />
          <Input
            label="Actual product pickup / dispatch time"
            type="datetime-local"
            value={actual}
            onChange={setActual}
            required
          />
          <Input
            label="Expected product arrival"
            type="datetime-local"
            value={eta}
            onChange={setEta}
            required
          />
          <label className="flex items-start gap-[8px]">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
            />
            I confirm the full requested quantity is physically collected or dispatched on this
            route.
          </label>
          {credentialRequired && <Alert type="warning" message={credentialRequired} />}
          <div className="action-row">
            <Btn
              icon={<Truck size={16} />}
              disabled={busy || stageLocked || !confirmed || !validTransport || proofBlocked}
              onClick={() =>
                void run({
                  action: 'product-order-dispatch',
                  vehicle: vehicle.trim().toUpperCase(),
                  occurredAt: actualAt,
                  expectedAt,
                })
              }
            >
              Confirm product pickup & dispatch
            </Btn>
          </div>
        </div>
      )}
      {stage >= 4 && stage <= 5 && !hideShipmentLink && (
        <a
          className={linkButton}
          href={
            workspacePath(role, role === 'retailer' ? 'shipments' : 'product-shipments') +
            '?shipmentId=' +
            encodeURIComponent(r.transferId)
          }
        >
          <PackageCheck size={16} aria-hidden="true" />
          Open product shipment & scanned Retailer receipt
        </a>
      )}
      {((manufacturer && stage >= 2 && stage < 4) || (stage === 6 && r?.reservationActive)) && (
        <Btn
          variant="outline"
          full
          icon={<XCircle size={16} />}
          disabled={busy || stageLocked}
          onClick={() => void run({ action: 'product-order-close' })}
        >
          {stage === 6
            ? 'Release expired product reservation'
            : 'Cancel product delivery arrangement'}
        </Btn>
      )}
      {!hideCredentialPanel && (
        <CredentialPanelWithModal
          resourceType="ORDER"
          resourceId={order.orderId}
          actor={data.actor}
          actorRole={data.role}
          batchId={order.requestedBatch ?? order.proposedBatch ?? item?.batches?.[0]}
          panel={order.credentialPanel}
          fallbackCredentials={order.companyCredentials}
          statusOnly={canAttachOwn}
          onChanged={onChanged}
          title={carrier ? 'Shared product details' : undefined}
          description={
            carrier
              ? 'Request and verify specific product credential fields from the Manufacturer. Attachment alone does not disclose private claims.'
              : undefined
          }
        />
      )}
      <WorkflowHelp title="When does stock become available?">
        Approval and evidence verification do not credit stock. Retailer usable stock changes only
        after the intended Retailer confirms physical receipt.
      </WorkflowHelp>
    </section>
  );
}
