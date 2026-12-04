import { useEffect, useState } from 'react';
import {
  COMPANY_EVIDENCE_CLAIMS,
  CURRENT_INGREDIENT_REQUEST_CLAIMS,
  toggleCompanyDisclosure,
} from '@tracechain/shared';
import { getMyCompanyIdentity } from '../auth/auth.api';
import { reportError } from '../../components/ui/feedback';
import { Alert, Btn, Input, Modal } from '../workspaces/shared/ui';
import {
  CredentialAttachmentPanel,
  OptionalCompanyVcSection,
  type CredentialAttachmentItem,
  type CredentialVpStatus,
} from './OptionalCompanyVcSection';
import {
  attachCompanyCredential,
  requestCustodyCredentialVp,
  verifyCustodyCredentialVp,
  type AttachedCompanyCredentialView,
  type CredentialPanelData,
  type CredentialPanelItem,
  type CustodyVpResourceType,
  type CustodyVpStatus,
} from './orders.api';

const MAX_VP_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

function isAllowedVpRequester(requesterRole: string | undefined, holderRole: string): boolean {
  if (!requesterRole) return true;
  if (requesterRole === 'DISTRIBUTOR') return holderRole === 'SUPPLIER';
  if (requesterRole === 'MANUFACTURER') {
    return holderRole === 'SUPPLIER' || holderRole === 'DISTRIBUTOR';
  }
  return false;
}

function defaultExpiryLocal(hours = 24): string {
  const date = new Date(Date.now() + hours * 60 * 60 * 1000);
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
  return date.toISOString().slice(0, 16);
}

function mapVpStatus(status: CustodyVpStatus): CredentialVpStatus {
  if (status === 'NOT_REQUESTED') return 'NOT_DISCLOSED';
  if (status === 'REQUESTED') return 'REQUEST_PENDING';
  return status;
}

function claimOptionsFor(kind: CredentialPanelItem['credentialKind']): Array<{ id: string; label: string }> {
  if (kind === 'INGREDIENT_BATCH') {
    return CURRENT_INGREDIENT_REQUEST_CLAIMS.map(([id, label]) => ({ id, label }));
  }
  return COMPANY_EVIDENCE_CLAIMS.map((claim) => ({ id: claim.id, label: claim.label }));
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
  resourceType: CustodyVpResourceType;
  resourceId: string;
  batchId?: string;
  actor: string;
  onRequested?: () => Promise<unknown> | void;
}) {
  const [purpose, setPurpose] = useState('');
  const [expiry, setExpiry] = useState(() => defaultExpiryLocal(24));
  const [selectedClaims, setSelectedClaims] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open || !item) return;
    setPurpose(
      item.credentialKind === 'INGREDIENT_BATCH'
        ? 'Verify ingredient batch provenance and compliance claims.'
        : 'Verify company identity and role claims.',
    );
    setExpiry(defaultExpiryLocal(24));
    setSelectedClaims(
      item.credentialKind === 'INGREDIENT_BATCH'
        ? ['countryOfOrigin', 'productionDate', 'expiryDate']
        : ['companyName', 'companyRegistrationNumber', 'registrationCountry', 'role'],
    );
    setError('');
  }, [open, item]);

  if (!open || !item) return null;

  const claims = claimOptionsFor(item.credentialKind);
  const toggleClaim = (id: string) => {
    if (item.credentialKind === 'COMPANY_ROLE') {
      setSelectedClaims((current) =>
        toggleCompanyDisclosure(current, id, !current.includes(id)),
      );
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
      await requestCustodyCredentialVp(
        {
          resourceType,
          resourceId,
          holderWallet: item.holderWallet,
          credentialKind: item.credentialKind,
          ...(item.credentialKind === 'INGREDIENT_BATCH' && batchId ? { batchId } : {}),
          purpose: purpose.trim(),
          requestedClaims: selectedClaims,
          expiresAt,
        },
        actor,
      );
      onClose();
      await onRequested?.();
    } catch (cause) {
      setError(reportError(cause, 'Could not request verifiable presentation.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`Request VP · ${item.label}`}
      onClose={onClose}
      width={560}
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
            {busy ? 'Requesting…' : 'Send VP request'}
          </Btn>
        </div>
      }
    >
      <div style={{ display: 'grid', gap: '0.85rem' }}>
        {error && <Alert type="error" message={error} />}
        <Input
          label="Purpose"
          value={purpose}
          onChange={setPurpose}
          required
          hint="Explains to the credential holder why these claims are requested."
        />
        <Input
          label="Request expiry"
          type="datetime-local"
          value={expiry}
          onChange={setExpiry}
          required
          error={expiryError}
        />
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
          <legend style={{ padding: '0 0.35rem', fontSize: '0.8125rem', fontWeight: 600, color: 'var(--c-text)' }}>
            Requested claims (selective disclosure)
          </legend>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
              gap: '0.45rem 0.75rem',
            }}
          >
            {claims.map((claim) => (
              <label
                key={claim.id}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.45rem',
                  fontSize: '0.84rem',
                  color: 'var(--c-text)',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={selectedClaims.includes(claim.id)}
                  onChange={() => toggleClaim(claim.id)}
                />
                <span>{claim.label}</span>
              </label>
            ))}
          </div>
        </fieldset>
      </div>
    </Modal>
  );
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
}: {
  resourceType: CustodyVpResourceType;
  resourceId: string;
  batchId?: string;
  actor: string;
  actorRole?: string;
  panel?: CredentialPanelData;
  fallbackCredentials?: AttachedCompanyCredentialView[];
  onChanged?: () => Promise<unknown> | void;
}) {
  const [requestItem, setRequestItem] = useState<CredentialPanelItem | null>(null);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [attachingId, setAttachingId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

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

  const panelById = new Map(panel.items.map((entry) => [entry.id, entry]));
  const resolvedActorRole = (
    actorRole ??
    panel.items.find((entry) => entry.holderWallet.toLowerCase() === actor.toLowerCase())?.holderRole
  )?.toUpperCase();

  const items: CredentialAttachmentItem[] = panel.items.map((item) => ({
    id: item.id,
    credentialType: item.credentialKind,
    required: item.mandatory,
    roleLabel: item.label,
    wallet: item.holderWallet,
    credentialId: item.credentialId,
    attached: item.attached,
    credentialStatus: item.attachmentStatus,
    vpStatus: mapVpStatus(item.vpStatus),
    canRequestVp:
      item.canRequestVp !== false &&
      isAllowedVpRequester(resolvedActorRole, item.holderRole),
    canAttach:
      !item.attached &&
      item.credentialKind === 'COMPANY_ROLE' &&
      resourceType !== 'CUSTODY_OFFER' &&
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

  const handleVerifyVp = async (item: CredentialAttachmentItem) => {
    const raw = panelById.get(item.id);
    if (!raw?.vpRequestId) return;
    setVerifyingId(item.id);
    setError('');
    setNotice('');
    try {
      const result = await verifyCustodyCredentialVp(raw.vpRequestId, actor);
      if (result.status === 'VERIFIED') {
        setNotice('Verifiable presentation verified.');
      } else {
        setError(result.reason ?? `Verification ended with status: ${result.status}`);
      }
      await onChanged?.();
    } catch (cause) {
      setError(reportError(cause, 'Could not verify presentation.'));
    } finally {
      setVerifyingId(null);
    }
  };

  const handleAttachCompanyRole = async (item: CredentialAttachmentItem) => {
    if (resourceType === 'CUSTODY_OFFER') return;
    setAttachingId(item.id);
    setError('');
    setNotice('');
    try {
      const { identity } = await getMyCompanyIdentity();
      if (
        identity.lifecycleStatus !== 'ACTIVE' ||
        /^0x0{64}$/i.test(identity.registryCredentialId)
      ) {
        throw new Error('No active Company Role VC is available for this wallet.');
      }
      const target = resourceType === 'ORDER' ? 0 : resourceType === 'SHIPMENT' ? 1 : 2;
      await attachCompanyCredential({
        target,
        resourceId,
        credentialId: identity.registryCredentialId,
        actor,
      });
      setNotice('Company Role VC reference attached on-chain.');
      await onChanged?.();
    } catch (cause) {
      setError(reportError(cause, 'Could not attach Company Role VC.'));
    } finally {
      setAttachingId(null);
    }
  };

  return (
    <div style={{ display: 'grid', gap: '0.6rem' }}>
      {notice && <Alert type="success" message={notice} />}
      {error && <Alert type="error" message={error} />}
      <CredentialAttachmentPanel
        actor={actor}
        items={items}
        attachingItemId={attachingId}
        onAttachCompanyRole={
          resourceType !== 'CUSTODY_OFFER' ? handleAttachCompanyRole : undefined
        }
        verifyingItemId={verifyingId}
        onVerifyVp={handleVerifyVp}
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
    </div>
  );
}
