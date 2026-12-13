import { useEffect, useState } from 'react';
import {
  BATCH_EVIDENCE_CLAIMS,
  COMPANY_EVIDENCE_CLAIMS,
  CURRENT_INGREDIENT_REQUEST_CLAIMS,
  toggleCompanyDisclosure,
} from '@tracechain/shared';
import { getMyCompanyIdentity } from '../auth/auth.api';
import { workspacePath } from '../workspaces/workspace-paths';
import { reportError } from '../../components/ui/feedback';
import { Alert, Btn, Input, Modal } from '../workspaces/shared/ui';
import {
  CredentialAttachmentPanel,
  OptionalCompanyVcSection,
  type CredentialAttachmentItem,
  type CredentialVpStatus as CredentialVpStatusType,
} from './OptionalCompanyVcSection';
import {
  attachCompanyCredential,
  getCustodyPositionCredentialPanel,
  attachTransferCompanyCredential,
  getCustodyCredentialVpRequest,
  getUnavailableVpClaims,
  rejectCustodyCredentialVp,
  requestCustodyCredentialVp,
  verifyCustodyCredentialVp,
  type AttachedCompanyCredentialView,
  type CredentialPanelData,
  type CredentialPanelItem,
  type CredentialVpKind,
  type CredentialVpResourceType,
  type CredentialVpStatus,
} from './orders.api';
import { authRequestScope } from '../auth/auth-request-scope';
import { readChangedVpRequest } from './vp-record';
import { reconcileRecord } from '../blockchain/reconcile-record';

const MAX_VP_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

const ALLOWED_VP_MATRIX: Record<string, Record<string, readonly CredentialVpKind[]>> = {
  DISTRIBUTOR: {
    SUPPLIER: ['COMPANY_ROLE', 'INGREDIENT_BATCH'],
    MANUFACTURER: ['COMPANY_ROLE', 'PRODUCT_BATCH'],
    RETAILER: ['COMPANY_ROLE'],
  },
  MANUFACTURER: {
    SUPPLIER: ['COMPANY_ROLE', 'INGREDIENT_BATCH'],
    DISTRIBUTOR: ['COMPANY_ROLE'],
    RETAILER: ['COMPANY_ROLE'],
  },
  SUPPLIER: {
    MANUFACTURER: ['COMPANY_ROLE'],
    DISTRIBUTOR: ['COMPANY_ROLE'],
  },
  RETAILER: {
    MANUFACTURER: ['COMPANY_ROLE', 'PRODUCT_BATCH'],
    DISTRIBUTOR: ['COMPANY_ROLE'],
  },
};

function isAllowedVpRequester(
  requesterRole: string | undefined,
  holderRole: string,
  credentialKind?: CredentialVpKind,
): boolean {
  if (!requesterRole) return true;
  const allowedKinds = ALLOWED_VP_MATRIX[requesterRole.toUpperCase()]?.[holderRole.toUpperCase()];
  if (!allowedKinds) return false;
  if (!credentialKind) return allowedKinds.length > 0;
  return allowedKinds.includes(credentialKind);
}

function defaultExpiryLocal(hours = 24): string {
  const date = new Date(Date.now() + hours * 60 * 60 * 1000);
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
  return date.toISOString().slice(0, 16);
}

function mapVpStatus(status: CredentialVpStatus): CredentialVpStatusType {
  if (status === 'NOT_REQUESTED') return 'NOT_DISCLOSED';
  if (status === 'REQUESTED') return 'REQUEST_PENDING';
  return status;
}

export function claimOptionsFor(
  kind: CredentialPanelItem['credentialKind'],
): Array<{ id: string; label: string }> {
  if (kind === 'INGREDIENT_BATCH') {
    return CURRENT_INGREDIENT_REQUEST_CLAIMS.map(([id, label]) => ({ id, label }));
  }
  if (kind === 'PRODUCT_BATCH') {
    // Ingredient evidence is requested per ingredient from the product page, not here.
    return BATCH_EVIDENCE_CLAIMS.filter((claim) => claim.id !== 'ingredientLinks').map((claim) => ({
      id: claim.id,
      label: claim.label,
    }));
  }
  return COMPANY_EVIDENCE_CLAIMS.map((claim) => ({ id: claim.id, label: claim.label }));
}

/** Requested-claims switches shared by every "request details" dialog. */
export function ClaimToggleGrid({
  claims,
  selected,
  unavailable = [],
  onToggle,
}: {
  claims: Array<{ id: string; label: string }>;
  selected: string[];
  unavailable?: string[];
  onToggle: (id: string) => void;
}) {
  return (
    <fieldset
      style={{
        border: '1px solid var(--c-border)',
        borderRadius: '8px',
        background: 'var(--c-surface2)',
        padding: '0.75rem 0.9rem',
        margin: 0,
        display: 'grid',
        gap: '0.5rem',
      }}
    >
      <legend
        style={{
          padding: '0 0.35rem',
          fontSize: '0.875rem',
          fontWeight: 600,
          color: 'var(--c-text)',
        }}
      >
        Requested claims (selective disclosure) · {selected.length} selected
      </legend>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
          gap: '0.6rem',
        }}
      >
        {claims.map((claim) => {
          const checked = selected.includes(claim.id);
          const missing = unavailable.includes(claim.id);
          return (
            <div
              key={claim.id}
              className={`cred-claim-toggle${checked ? ' is-selected' : ''}`}
              style={missing ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
              onClick={() => !missing && onToggle(claim.id)}
            >
              <span className="cred-claim-toggle__label">
                {claim.label}
                {missing && <small style={{ display: 'block' }}>Not in this credential</small>}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={checked}
                aria-label={claim.label}
                disabled={missing}
                onClick={(event) => {
                  event.stopPropagation();
                  onToggle(claim.id);
                }}
                className="cred-switch"
              >
                <span aria-hidden="true" className="cred-switch__thumb" />
              </button>
            </div>
          );
        })}
      </div>
    </fieldset>
  );
}

function isTemporaryVerificationError(message: string): boolean {
  return /temporarily unavailable|could not be retrieved|timeout|network|503|unavailable/i.test(
    message,
  );
}

export function CredentialVpRequestModal({
  open,
  onClose,
  item,
  resourceType,
  resourceId,
  batchId,
  actor,
  onRequested,
}: {
  open: boolean;
  onClose: () => void;
  item: CredentialPanelItem | null;
  resourceType: CredentialVpResourceType;
  resourceId: string;
  batchId?: string;
  actor: string;
  onRequested?: () => Promise<unknown> | void;
}) {
  const [purpose, setPurpose] = useState('');
  const [expiry, setExpiry] = useState(() => defaultExpiryLocal(24));
  const [selectedClaims, setSelectedClaims] = useState<string[]>([]);
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open || !item) return;
    setPurpose(
      item.credentialKind === 'INGREDIENT_BATCH'
        ? 'Verify ingredient batch provenance and compliance claims.'
        : item.credentialKind === 'PRODUCT_BATCH'
          ? 'Verify product batch provenance, quality, and compliance claims.'
          : 'Verify company identity and role claims.',
    );
    setExpiry(defaultExpiryLocal(24));
    setSelectedClaims(
      item.credentialKind === 'INGREDIENT_BATCH'
        ? ['countryOfOrigin', 'productionDate', 'expiryDate']
        : item.credentialKind === 'PRODUCT_BATCH'
          ? ['name', 'batchReference', 'producedAt', 'expiresAt', 'quality']
          : ['companyName', 'companyRegistrationNumber', 'registrationCountry', 'role'],
    );
    setError('');
    setUnavailable([]);
    let active = true;
    void getUnavailableVpClaims({
      resourceType,
      resourceId,
      holderWallet: item.holderWallet,
      credentialKind: item.credentialKind,
      batchId: item.credentialKind !== 'COMPANY_ROLE' ? batchId : undefined,
    })
      .then((missing) => {
        if (!active) return;
        setUnavailable(missing);
        setSelectedClaims((current) => current.filter((claim) => !missing.includes(claim)));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [open, item, resourceType, resourceId, batchId]);

  if (!open || !item) return null;

  const claims = claimOptionsFor(item.credentialKind);
  const toggleClaim = (id: string) => {
    if (unavailable.includes(id)) return;
    if (item.credentialKind === 'COMPANY_ROLE') {
      setSelectedClaims((current) => toggleCompanyDisclosure(current, id, !current.includes(id)));
      return;
    }
    setSelectedClaims((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
    );
  };

  const expiryMs = Date.parse(expiry);
  const nowMs = Date.now();
  const expiresAt = Math.floor(expiryMs / 1000);
  const expiryInFuture = Number.isFinite(expiryMs) && expiryMs > nowMs;
  const expiryWithinMax = Number.isFinite(expiryMs) && expiryMs <= nowMs + MAX_VP_EXPIRY_MS;
  const validExpiry = expiryInFuture && expiryWithinMax;
  const expiryError = !expiry
    ? undefined
    : !expiryInFuture
      ? 'Choose a future date and time.'
      : !expiryWithinMax
        ? 'Request expiry can be at most 7 days ahead.'
        : undefined;

  const handleSubmit = async () => {
    if (!purpose.trim() || !validExpiry) return;
    setBusy(true);
    setError('');
    try {
      const requested = await requestCustodyCredentialVp(
        {
          resourceType,
          resourceId,
          holderWallet: item.holderWallet,
          credentialKind: item.credentialKind,
          ...(item.credentialKind !== 'COMPANY_ROLE' && batchId ? { batchId } : {}),
          purpose: purpose.trim(),
          requestedClaims: selectedClaims,
          expiresAt,
        },
        actor,
      );
      onClose();
      if (requested) showRequested(resourceType, resourceId, item, requested.requestId);
      // The new status is already on screen, so the surrounding page follows without blocking.
      void Promise.resolve(onRequested?.()).catch(() => undefined);
    } catch (cause) {
      setError(reportError(cause, 'Could not request verifiable presentation.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`Request details · ${item.label}`}
      onClose={onClose}
      width={720}
      footer={
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', width: '100%' }}>
          <Btn variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Btn>
          <Btn
            loading={busy}
            disabled={busy || !purpose.trim() || !validExpiry}
            onClick={() => void handleSubmit()}
          >
            {busy ? 'Requesting…' : 'Send request'}
          </Btn>
        </div>
      }
    >
      <div style={{ display: 'grid', gap: '0.85rem' }}>
        {error && <Alert type="error" message={error} />}
        <Input label="Purpose" value={purpose} onChange={setPurpose} required />
        <Input
          label="Request expiry"
          type="datetime-local"
          value={expiry}
          onChange={setExpiry}
          required
          error={expiryError}
        />
        <ClaimToggleGrid
          claims={claims}
          selected={selectedClaims}
          unavailable={unavailable}
          onToggle={toggleClaim}
        />
      </div>
    </Modal>
  );
}

type VpChange = { status: CredentialVpStatus; disclosedClaims?: Record<string, unknown> };
/**
 * Confirmed by receipt. Module level, so reopening a dialog fed by older data keeps it. Applied only
 * while the panel passed in still has the earlier status, so newer data wins.
 */
const confirmedVp = new Map<string, VpChange & { from: CredentialVpStatus }>();
const vpKey = (requestId: string) => `${authRequestScope()}:${requestId}`;

/**
 * A request this session just sent. A panel read before it still shows the previous request (or none),
 * so it is replaced only while that holds; any other request ID is newer data and wins.
 */
const requestedVp = new Map<
  string,
  { previous?: string; requestId: string; status: CredentialVpStatus }
>();
const requestedKey = (resourceType: string, resourceId: string, itemId: string) =>
  `${authRequestScope()}:${resourceType}:${resourceId}:${itemId}`;
const requestListeners = new Set<() => void>();
function showRequested(
  resourceType: string,
  resourceId: string,
  item: CredentialPanelItem,
  requestId: string,
) {
  const key = requestedKey(resourceType, resourceId, item.id);
  const apply = (status: CredentialVpStatus) => {
    requestedVp.set(key, { previous: item.vpRequestId, requestId, status });
    requestListeners.forEach((listener) => listener());
  };
  apply('REQUESTED');
  void reconcileRecord(
    `credential-vp:${requestId}:new`,
    (signal) =>
      getCustodyCredentialVpRequest(requestId, signal).catch((cause) => {
        if ((cause as { status?: number }).status !== 404) throw cause;
        throw Object.assign(new Error('Request still updating'), {
          status: 409,
          code: 'CREDENTIAL_VP_PENDING',
        });
      }),
    new AbortController().signal,
    { pendingCode: 'CREDENTIAL_VP_PENDING', message: 'The request is still updating.' },
  )
    .then((next) => {
      if (key === requestedKey(resourceType, resourceId, item.id)) apply(next.status);
    })
    // The request is already confirmed, so the status shown stays.
    .catch(() => undefined);
}

function withConfirmed(item: CredentialPanelItem): CredentialPanelItem {
  const confirmed = item.vpRequestId ? confirmedVp.get(vpKey(item.vpRequestId)) : undefined;
  return confirmed && item.vpStatus === confirmed.from
    ? { ...item, vpStatus: confirmed.status, disclosedClaims: confirmed.disclosedClaims }
    : item;
}

function holdsCredential(item: CredentialPanelItem) {
  return item.attached && !['REVOKED', 'EXPIRED'].includes(item.attachmentStatus ?? '');
}

export function CredentialPanelWithModal({
  resourceType,
  resourceId,
  batchId,
  actor,
  actorRole,
  panel,
  fallbackCredentials,
  onChanged,
  title,
  statusOnly = false,
}: {
  resourceType: CredentialVpResourceType;
  resourceId: string;
  batchId?: string;
  actor: string;
  actorRole?: string;
  panel?: CredentialPanelData;
  fallbackCredentials?: AttachedCompanyCredentialView[];
  onChanged?: () => Promise<unknown> | void;
  title?: string;
  /** Show attachment status only; attaching happens elsewhere (e.g. in the Approve dialog). */
  statusOnly?: boolean;
}) {
  const [requestItem, setRequestItem] = useState<CredentialPanelItem | null>(null);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [retryVerifyItem, setRetryVerifyItem] = useState<CredentialAttachmentItem | null>(null);
  const [rejectItem, setRejectItem] = useState<CredentialAttachmentItem | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [attachingId, setAttachingId] = useState<string | null>(null);
  // Confirmed on-chain by the receipt, so shown at once while the slower order reload catches up.
  const [justAttached, setJustAttached] = useState<ReadonlySet<string>>(new Set());
  // The stock record read after an attach, used while the page's copy still lacks the attachment.
  const [readBack, setReadBack] = useState<{
    resourceId: string;
    itemId: string;
    items: CredentialPanelItem[];
  }>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [, setConfirmedRevision] = useState(0);
  useEffect(() => {
    const listener = () => setConfirmedRevision((revision) => revision + 1);
    requestListeners.add(listener);
    return () => void requestListeners.delete(listener);
  }, []);

  if (!panel) {
    if (resourceType === 'CUSTODY_OFFER') return null;
    return (
      <OptionalCompanyVcSection
        resourceType={resourceType}
        resourceId={resourceId}
        actor={actor}
        credentials={fallbackCredentials}
        onAttached={onChanged}
      />
    );
  }

  const fresher =
    readBack?.resourceId === resourceId &&
    panel.items.some((entry) => entry.id === readBack.itemId && !holdsCredential(entry))
      ? readBack.items
      : [];
  const panelItems = panel.items.map((listed) => {
    const item = fresher.find((entry) => entry.id === listed.id) ?? listed;
    const sent = requestedVp.get(requestedKey(resourceType, resourceId, item.id));
    return withConfirmed(
      sent && item.vpRequestId === sent.previous
        ? { ...item, vpRequestId: sent.requestId, vpStatus: sent.status }
        : item,
    );
  });
  const panelById = new Map(panelItems.map((entry) => [entry.id, entry]));
  const resolvedActorRole = (
    actorRole ??
    panel.items.find((entry) => entry.holderWallet.toLowerCase() === actor.toLowerCase())
      ?.holderRole
  )?.toUpperCase();

  const workspaceRole =
    resolvedActorRole === 'SUPPLIER' ||
    resolvedActorRole === 'DISTRIBUTOR' ||
    resolvedActorRole === 'MANUFACTURER' ||
    resolvedActorRole === 'RETAILER'
      ? (resolvedActorRole.toLowerCase() as
          'supplier' | 'distributor' | 'manufacturer' | 'retailer')
      : undefined;

  const items: CredentialAttachmentItem[] = panelItems.map((item) => ({
    id: item.id,
    credentialType: item.credentialKind,
    required: item.mandatory,
    roleLabel: item.label,
    wallet: item.holderWallet,
    credentialId: item.credentialId,
    attached: item.attached || justAttached.has(item.id),
    credentialStatus: item.attachmentStatus,
    vpStatus: mapVpStatus(item.vpStatus),
    vpRequestId: item.vpRequestId,
    respondVpHref:
      workspaceRole &&
      item.vpRequestId &&
      item.vpStatus === 'REQUESTED' &&
      item.holderWallet.toLowerCase() === actor.toLowerCase()
        ? `${workspacePath(workspaceRole, 'requests')}?context=custody-vp&referenceId=${encodeURIComponent(item.vpRequestId)}&direction=received`
        : undefined,
    canRequestVp:
      item.canRequestVp !== false &&
      isAllowedVpRequester(resolvedActorRole, item.holderRole, item.credentialKind),
    canAttach:
      !justAttached.has(item.id) &&
      (!item.attached ||
        item.attachmentStatus === 'REVOKED' ||
        item.attachmentStatus === 'EXPIRED') &&
      item.credentialKind === 'COMPANY_ROLE' &&
      !!item.attachTarget &&
      item.holderWallet.toLowerCase() === actor.toLowerCase(),
    verifiedDocument:
      item.vpStatus === 'VERIFIED' && item.disclosedClaims
        ? {
            credentialType: item.credentialKind,
            credentialId: item.credentialId,
            status: item.attachmentStatus ?? 'VERIFIED',
            wallet: item.holderWallet,
            disclosedClaims: item.disclosedClaims,
          }
        : undefined,
  }));

  /** Shows the confirmed status at once, then lets the server's copy of this record replace it. */
  const confirmVp = (requestId: string, from: CredentialVpStatus, change: VpChange) => {
    const key = vpKey(requestId);
    const apply = (next: VpChange) => {
      confirmedVp.set(key, { from, status: next.status, disclosedClaims: next.disclosedClaims });
      setConfirmedRevision((revision) => revision + 1);
    };
    apply(change);
    void readChangedVpRequest(requestId, from, new AbortController().signal)
      .then((next) => {
        if (key === vpKey(requestId))
          apply({ ...next, disclosedClaims: next.disclosedClaims ?? change.disclosedClaims });
      })
      // The action is already confirmed, so the status shown stays.
      .catch(() => undefined);
  };

  const handleVerifyVp = async (item: CredentialAttachmentItem) => {
    const raw = panelById.get(item.id);
    if (!raw?.vpRequestId || verifyingId !== null) return;
    setVerifyingId(item.id);
    setRetryVerifyItem(null);
    setError('');
    setNotice('');
    try {
      const result = await verifyCustodyCredentialVp(raw.vpRequestId, actor);
      if (result.status === 'VERIFIED') {
        confirmVp(raw.vpRequestId, raw.vpStatus, {
          status: result.status,
          disclosedClaims: result.disclosedClaims,
        });
        setNotice('Details verified on-chain. Updating records…');
      } else {
        const message = result.reason ?? `Verification ended with status: ${result.status}`;
        if (isTemporaryVerificationError(message)) {
          setRetryVerifyItem(item);
        } else {
          setError(message);
        }
      }
      // The status shown is already confirmed; the lists reload in the background.
      void Promise.resolve(onChanged?.()).catch(() => undefined);
    } catch (cause) {
      const message = reportError(cause, 'Could not verify presentation.');
      if (isTemporaryVerificationError(message)) {
        setRetryVerifyItem(item);
      } else {
        setError(message);
      }
    } finally {
      setVerifyingId(null);
    }
  };

  const handleRejectVp = async () => {
    if (!rejectItem?.vpRequestId || rejectingId !== null) return;
    setRejectingId(rejectItem.id);
    setError('');
    setNotice('');
    try {
      await rejectCustodyCredentialVp(
        rejectItem.vpRequestId,
        actor,
        rejectReason.trim() || undefined,
      );
      const from = panelById.get(rejectItem.id)?.vpStatus;
      if (from) confirmVp(rejectItem.vpRequestId, from, { status: 'REJECTED' });
      setRejectItem(null);
      setRejectReason('');
      setNotice('Submission rejected on-chain. Updating records…');
      // The status shown is already confirmed; the lists reload in the background.
      void Promise.resolve(onChanged?.()).catch(() => undefined);
    } catch (cause) {
      setError(reportError(cause, 'Could not reject submission.'));
    } finally {
      setRejectingId(null);
    }
  };

  const handleAttachCompanyRole = async (item: CredentialAttachmentItem) => {
    const target = panelById.get(item.id)?.attachTarget;
    if (!target) return;
    setAttachingId(item.id);
    setError('');
    setNotice('');
    const ownerScope = authRequestScope();
    try {
      const { identity } = await getMyCompanyIdentity();
      if (
        identity.lifecycleStatus !== 'ACTIVE' ||
        /^0x0{64}$/i.test(identity.registryCredentialId)
      ) {
        throw new Error('No active company credential is available for this wallet.');
      }
      if (target.resourceType === 'CUSTODY_TRANSFER') {
        await attachTransferCompanyCredential({
          transferId: target.resourceId,
          credentialId: identity.registryCredentialId,
          actor,
        });
      } else {
        await attachCompanyCredential({
          target: target.resourceType === 'ORDER' ? 0 : target.resourceType === 'SHIPMENT' ? 1 : 2,
          resourceId: target.resourceId,
          credentialId: identity.registryCredentialId,
          actor,
        });
      }
      setJustAttached((current) => new Set(current).add(item.id));
      setNotice('Company credential attached.');
      // Read this one stock record; the button never waits for it.
      if (resourceType === 'CUSTODY_POSITION' && /^0x[\da-f]{64}$/i.test(resourceId))
        void getCustodyPositionCredentialPanel(resourceId)
          .then(({ credentialPanel }) => {
            const attached = credentialPanel.items.find((entry) => entry.id === item.id);
            if (ownerScope === authRequestScope() && attached && holdsCredential(attached))
              setReadBack({ resourceId, itemId: item.id, items: credentialPanel.items });
          })
          // The receipt already confirmed the attachment, which stays shown.
          .catch(() => undefined);
      // Refresh in the background; the attached state above is already confirmed.
      void Promise.resolve(onChanged?.()).catch(() => undefined);
    } catch (cause) {
      setError(reportError(cause, 'Could not attach your company credential.'));
    } finally {
      setAttachingId(null);
    }
  };

  return (
    <div style={{ display: 'grid', gap: '0.6rem' }}>
      {notice && <Alert type="success" message={notice} />}
      {error && <Alert type="error" message={error} />}
      {retryVerifyItem && (
        <div style={{ display: 'grid', gap: '0.5rem' }}>
          <Alert
            type="warning"
            message="Verification is temporarily unavailable. Retry in a moment — this does not mean the credential is invalid."
          />
          <div>
            <Btn
              size="sm"
              variant="secondary"
              loading={verifyingId === retryVerifyItem.id}
              disabled={verifyingId !== null}
              onClick={() => void handleVerifyVp(retryVerifyItem)}
            >
              Retry verification
            </Btn>
          </div>
        </div>
      )}
      <CredentialAttachmentPanel
        title={title}
        actor={actor}
        items={items}
        attachingItemId={attachingId}
        onAttachCompanyRole={
          resourceType !== 'CUSTODY_OFFER' && !statusOnly ? handleAttachCompanyRole : undefined
        }
        verifyingItemId={verifyingId}
        onVerifyVp={handleVerifyVp}
        rejectingItemId={rejectingId}
        onRejectVp={(item) => {
          setRejectReason('');
          setRejectItem(item);
        }}
        onRequestVp={(item) => {
          const raw = panelById.get(item.id);
          if (raw) setRequestItem(raw);
        }}
      />
      <CredentialVpRequestModal
        open={requestItem !== null}
        onClose={() => setRequestItem(null)}
        item={requestItem}
        resourceType={resourceType}
        resourceId={resourceId}
        batchId={batchId}
        actor={actor}
        onRequested={onChanged}
      />
      {rejectItem && (
        <Modal
          title="Reject submitted details"
          onClose={() => {
            if (rejectingId === null) setRejectItem(null);
          }}
          width={520}
          footer={
            <div
              style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', width: '100%' }}
            >
              <Btn
                variant="outline"
                onClick={() => setRejectItem(null)}
                disabled={rejectingId !== null}
              >
                Cancel
              </Btn>
              <Btn
                loading={rejectingId !== null}
                disabled={rejectingId !== null}
                onClick={() => void handleRejectVp()}
              >
                {rejectingId !== null ? 'Rejecting…' : 'Confirm rejection'}
              </Btn>
            </div>
          }
        >
          <div style={{ display: 'grid', gap: '0.85rem' }}>
            <Alert
              type="warning"
              message="Your wallet will ask you to confirm this rejection. Only reject if the submitted details cannot be accepted."
            />
            <Input
              label="Reason (optional)"
              value={rejectReason}
              onChange={setRejectReason}
              placeholder="Explain why the submitted details cannot be accepted"
            />
          </div>
        </Modal>
      )}
    </div>
  );
}
