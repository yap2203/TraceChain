import { useEffect, useState } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import { Building2, Eye, FileCheck2, PackageCheck, ShieldCheck } from 'lucide-react';
import { getMyCompanyIdentity, type CompanyIdentityResponse } from '../auth/auth.api';
import { reportError } from '../../components/ui/feedback';
import { Alert, Badge, Btn, Card, SectionTitle } from '../workspaces/shared/ui';
import type { BadgeVariant } from '../workspaces/shared/ui/Badge';
import {
  CredentialDocumentModal,
  friendlyCredentialStatus,
  type CredentialDocumentType,
  type CredentialPreviewDocument,
} from './CredentialDocumentModal';
import {
  attachCompanyCredential,
  attachTransferCompanyCredential,
  type AttachedCompanyCredentialView,
} from './orders.api';
import './credential-ui.css';

export type CredentialVpStatus =
  | 'NOT_DISCLOSED'
  | 'REQUEST_PENDING'
  | 'REJECTED'
  | 'SUBMITTED'
  | 'VERIFIED'
  | 'VERIFICATION_FAILED'
  | 'EXPIRED'
  | 'REVOKED';

export interface CredentialAttachmentItem {
  id: string;
  credentialType: CredentialDocumentType;
  required?: boolean;
  roleLabel?: string;
  wallet?: string;
  holderName?: string;
  issuer?: string;
  credentialId?: string | null;
  attached: boolean;
  credentialStatus?: AttachedCompanyCredentialView['status'];
  vpStatus?: CredentialVpStatus | null;
  canAttach?: boolean;
  canRequestVp?: boolean;
  vpRequestId?: string;
  respondVpHref?: string;
  verifiedDocument?: Omit<CredentialPreviewDocument, 'credentialType'> & {
    credentialType?: CredentialDocumentType;
  };
}

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

function shortWallet(value?: string) {
  return value ? `${value.slice(0, 8)}…${value.slice(-6)}` : 'Unavailable';
}

function formatDate(value?: string) {
  if (!value) return 'Unavailable';
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return value;
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(parsed));
}

export function lifecycleStatusBadge(
  status: AttachedCompanyCredentialView['status'] | string | null | undefined,
): { label: string; variant: BadgeVariant } {
  const normalized = status?.trim().toUpperCase();
  if (normalized === 'ACTIVE') return { label: 'Active', variant: 'verified' };
  if (normalized === 'VERIFIED') return { label: 'Verified', variant: 'verified' };
  if (normalized === 'SUSPENDED') return { label: 'Suspended', variant: 'pending' };
  if (normalized === 'REVOKED') return { label: 'Revoked', variant: 'revoked' };
  if (normalized === 'EXPIRED') return { label: 'Expired', variant: 'expired' };
  if (normalized === 'REJECTED') return { label: 'Rejected', variant: 'rejected' };
  if (normalized === 'INVALID' || normalized === 'VERIFICATION_FAILED') {
    return {
      label: friendlyCredentialStatus(status) ?? 'Invalid',
      variant: 'invalid',
    };
  }
  return {
    label: friendlyCredentialStatus(status) ?? status ?? 'Unavailable',
    variant: 'default',
  };
}

const VP_STATUS_BADGE: Record<CredentialVpStatus, { label: string; variant: BadgeVariant }> = {
  NOT_DISCLOSED: { label: 'Not disclosed', variant: 'default' },
  REQUEST_PENDING: { label: 'Request pending', variant: 'pending' },
  REJECTED: { label: 'Rejected', variant: 'rejected' },
  SUBMITTED: { label: 'Submitted', variant: 'shared' },
  VERIFIED: { label: 'Verified', variant: 'verified' },
  VERIFICATION_FAILED: { label: 'Verification failed', variant: 'invalid' },
  EXPIRED: { label: 'Expired', variant: 'rejected' },
  REVOKED: { label: 'Revoked', variant: 'revoked' },
};

export function vpStatusBadge(status: CredentialVpStatus): {
  label: string;
  variant: BadgeVariant;
} {
  return VP_STATUS_BADGE[status] ?? { label: status, variant: 'default' };
}

function resolveVpStatus(item: CredentialAttachmentItem): CredentialVpStatus | null {
  if (item.vpStatus) return item.vpStatus;
  if (!item.attached) return null;
  if (item.credentialStatus === 'EXPIRED') return 'EXPIRED';
  if (item.credentialStatus === 'REVOKED') return 'REVOKED';
  return 'NOT_DISCLOSED';
}

function CompanyIdentityCard({
  title,
  status,
  companyName,
  registrationNumber,
  companyRole,
  issuer,
  issuedAt,
  expiresAt,
  wallet,
  did,
}: {
  title: string;
  status: string;
  companyName?: string;
  registrationNumber?: string;
  companyRole?: string;
  issuer?: string;
  issuedAt?: string;
  expiresAt?: string;
  wallet: string;
  did?: string;
}) {
  const badge = lifecycleStatusBadge(status);

  return (
    <div className="cred-card">
      <div className="cred-panel__header">
        <strong className="cred-card__title-row">
          <Building2 size={16} aria-hidden="true" className="cred-icon" />
          <span>{title}</span>
        </strong>
        <Badge variant={badge.variant} label={badge.label} />
      </div>
      <dl className="cred-card__dl">
        <div>
          <dt className="cred-card__dl-label">Company name</dt>
          <dd className="cred-card__dl-value">{companyName ?? 'Unavailable'}</dd>
        </div>
        <div>
          <dt className="cred-card__dl-label">Registration no.</dt>
          <dd className="cred-card__dl-value">{registrationNumber ?? 'Unavailable'}</dd>
        </div>
        <div>
          <dt className="cred-card__dl-label">Company role</dt>
          <dd className="cred-card__dl-value">{companyRole ?? 'Unavailable'}</dd>
        </div>
        <div>
          <dt className="cred-card__dl-label">Issuer</dt>
          <dd className="cred-card__dl-value">{issuer ?? 'Unavailable'}</dd>
        </div>
        <div>
          <dt className="cred-card__dl-label">Issue date</dt>
          <dd className="cred-card__dl-value">{formatDate(issuedAt)}</dd>
        </div>
        <div>
          <dt className="cred-card__dl-label">Expiry date</dt>
          <dd className="cred-card__dl-value">{formatDate(expiresAt)}</dd>
        </div>
        <div>
          <dt className="cred-card__dl-label">Wallet</dt>
          <dd className="cred-card__dl-value" title={wallet}>
            {shortWallet(wallet)}
          </dd>
        </div>
        {did && (
          <div>
            <dt className="cred-card__dl-label">DID</dt>
            <dd className="cred-card__dl-value" title={did}>
              {did.length > 26 ? `${did.slice(0, 18)}…${did.slice(-6)}` : did}
            </dd>
          </div>
        )}
      </dl>
    </div>
  );
}

function CredentialAttachSwitch({
  checked,
  disabled,
  label = 'Attach (optional)',
  ariaLabel = 'Attach my Company Role VC (optional)',
  hint,
  onToggle,
}: {
  checked: boolean;
  disabled?: boolean;
  label?: string;
  ariaLabel?: string;
  hint?: string;
  onToggle: () => void;
}) {
  return (
    <div className="cred-toggle__control">
      {hint && (
        <span className="cred-toggle__hint" style={{ marginRight: '0.35rem' }}>
          {hint}
        </span>
      )}
      <span className="cred-toggle__label">{label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={onToggle}
        className="cred-switch"
      >
        <span aria-hidden="true" className="cred-switch__thumb" />
      </button>
    </div>
  );
}

export function CredentialAttachmentPanel({
  title = 'Credential attachments',
  description = 'Attaching a credential links it to this record; private details are only shared after you request and verify them.',
  actor,
  items,
  onAttachCompanyRole,
  attachingItemId,
  onRequestVp,
  requestingItemId,
  onVerifyVp,
  verifyingItemId,
  onRejectVp,
  rejectingItemId,
  emptyMessage = 'No credentials configured for this workflow.',
}: {
  title?: string;
  description?: string;
  actor?: string;
  items: CredentialAttachmentItem[];
  onAttachCompanyRole?: (item: CredentialAttachmentItem) => Promise<unknown> | void;
  attachingItemId?: string | null;
  onRequestVp?: (item: CredentialAttachmentItem) => Promise<unknown> | void;
  requestingItemId?: string | null;
  onVerifyVp?: (item: CredentialAttachmentItem) => Promise<unknown> | void;
  verifyingItemId?: string | null;
  onRejectVp?: (item: CredentialAttachmentItem) => Promise<unknown> | void;
  rejectingItemId?: string | null;
  emptyMessage?: string;
}) {
  const inRouter = useInRouterContext();
  const [previewDoc, setPreviewDoc] = useState<CredentialPreviewDocument | null>(null);

  const attachedCount = items.filter((item) => item.attached).length;
  const pendingVpCount = items.filter((item) => {
    const vp = resolveVpStatus(item);
    return vp === 'REQUEST_PENDING' || vp === 'SUBMITTED';
  }).length;
  const verifiedCount = items.filter((item) => resolveVpStatus(item) === 'VERIFIED').length;

  const batchItems = items.filter(
    (item) => item.credentialType === 'INGREDIENT_BATCH' || item.credentialType === 'PRODUCT_BATCH',
  );
  const companyItems = items.filter((item) => item.credentialType === 'COMPANY_ROLE');

  const renderItem = (item: CredentialAttachmentItem) => {
    const isCompanyRole = item.credentialType === 'COMPANY_ROLE';
    const isProductBatch = item.credentialType === 'PRODUCT_BATCH';
    const TypeIcon = isCompanyRole ? Building2 : isProductBatch ? PackageCheck : FileCheck2;
    const kindLabel = isCompanyRole
      ? 'Company Role VC'
      : isProductBatch
        ? 'Product Batch VC'
        : 'Ingredient Batch VC';
    const typeLabel = kindLabel;
    const vpStatus = resolveVpStatus(item);
    const vpBadge = vpStatus ? vpStatusBadge(vpStatus) : null;
    const isActorSlot = !!actor && !!item.wallet && same(item.wallet, actor);
    // A revoked or expired reference (often carried in) can be replaced on this record.
    const replaceable = item.credentialStatus === 'REVOKED' || item.credentialStatus === 'EXPIRED';
    const canAttach =
      (!item.attached || replaceable) &&
      isCompanyRole &&
      !!onAttachCompanyRole &&
      (item.canAttach ?? isActorSlot);
    const canRequestVp =
      !!onRequestVp &&
      item.canRequestVp !== false &&
      item.attached &&
      !isActorSlot &&
      vpStatus !== 'VERIFIED' &&
      vpStatus !== 'REQUEST_PENDING' &&
      vpStatus !== 'SUBMITTED';
    const canVerifyVp = !!onVerifyVp && !isActorSlot && vpStatus === 'SUBMITTED';
    const canRejectVp = !!onRejectVp && !isActorSlot && vpStatus === 'SUBMITTED';
    const canRespondVp = isActorSlot && vpStatus === 'REQUEST_PENDING' && !!item.respondVpHref;
    const canPreview = vpStatus === 'VERIFIED';

    return (
      <div key={item.id} className={`cred-card${item.attached ? '' : ' cred-card--unattached'}`}>
        <div className="cred-card__row">
          <div className="cred-card__meta">
            <div className="cred-card__title-row">
              <TypeIcon size={15} aria-hidden="true" className="cred-icon" />
              <span className="cred-card__role">
                {item.roleLabel ?? item.holderName ?? kindLabel}
              </span>
            </div>
            <div className="cred-card__holder">
              {item.holderName ? <strong>{item.holderName}</strong> : null}
              {item.wallet ? (
                <span className="cred-card__sub">
                  {item.holderName ? ' · ' : ''}Wallet address: {shortWallet(item.wallet)}
                </span>
              ) : !item.holderName ? (
                <span className="cred-card__sub">Unassigned holder</span>
              ) : null}
              {item.issuer && <span className="cred-card__sub"> · Issuer: {item.issuer}</span>}
            </div>
          </div>

          <div className="cred-card__badges">
            <Badge variant={item.required ? 'pending' : 'default'} label={typeLabel} size="xs" />
            <Badge
              variant={item.attached ? 'shared' : 'default'}
              label={item.attached ? 'Attached' : 'Not attached'}
              size="xs"
            />
            {vpBadge && <Badge variant={vpBadge.variant} label={vpBadge.label} size="xs" />}
          </div>
        </div>

        {(canAttach ||
          canRequestVp ||
          canVerifyVp ||
          canRejectVp ||
          canRespondVp ||
          canPreview) && (
          <div className="cred-card__actions">
            {canRespondVp &&
              item.respondVpHref &&
              (inRouter ? (
                <Link
                  to={item.respondVpHref}
                  className="workspace-button inline-flex flex-row flex-nowrap items-center justify-center gap-[6px] font-semibold font-ui min-w-0 max-w-full border border-solid transition-all duration-150 ease-[ease] bg-ws-teal text-ws-on-accent border-ws-teal min-h-[32px] px-[14px] py-[6px] text-[length:var(--text-label,13px)] rounded-[7px] no-underline"
                >
                  Review &amp; respond in Evidence Exchange
                </Link>
              ) : (
                <a
                  href={item.respondVpHref}
                  className="workspace-button inline-flex flex-row flex-nowrap items-center justify-center gap-[6px] font-semibold font-ui min-w-0 max-w-full border border-solid transition-all duration-150 ease-[ease] bg-ws-teal text-ws-on-accent border-ws-teal min-h-[32px] px-[14px] py-[6px] text-[length:var(--text-label,13px)] rounded-[7px] no-underline"
                >
                  Review &amp; respond in Evidence Exchange
                </a>
              ))}
            {canAttach && (
              <CredentialAttachSwitch
                checked={attachingItemId === item.id}
                disabled={attachingItemId === item.id}
                label={attachingItemId === item.id ? 'Attaching…' : 'Attach (optional)'}
                hint="Optional — requires wallet confirmation; does not share private fields"
                ariaLabel="Attach my Company Role VC (optional)"
                onToggle={() => void onAttachCompanyRole?.(item)}
              />
            )}
            {canRequestVp && (
              <Btn
                size="sm"
                variant="secondary"
                loading={requestingItemId === item.id}
                onClick={() => void onRequestVp?.(item)}
              >
                Request details
              </Btn>
            )}
            {canVerifyVp && (
              <Btn
                size="sm"
                variant="primary"
                loading={verifyingItemId === item.id}
                disabled={rejectingItemId === item.id}
                onClick={() => void onVerifyVp?.(item)}
              >
                Verify details
              </Btn>
            )}
            {canRejectVp && (
              <Btn
                size="sm"
                variant="outline"
                loading={rejectingItemId === item.id}
                disabled={verifyingItemId === item.id || rejectingItemId === item.id}
                onClick={() => void onRejectVp?.(item)}
              >
                Reject submission
              </Btn>
            )}
            {canPreview && (
              <Btn
                size="sm"
                variant="secondary"
                icon={<Eye size={14} aria-hidden="true" />}
                onClick={() =>
                  setPreviewDoc({
                    credentialType: item.credentialType,
                    issuer: item.issuer,
                    credentialId: item.credentialId,
                    wallet: item.wallet,
                    companyName: isCompanyRole ? item.holderName : undefined,
                    ...item.verifiedDocument,
                  })
                }
              >
                View details
              </Btn>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <Card>
      <div className="cred-panel">
        <SectionTitle
          compact
          icon={<ShieldCheck size={16} aria-hidden="true" />}
          title={title}
          sub={description}
          action={
            <div className="cred-panel__counts">
              <Badge
                variant={attachedCount > 0 ? 'shared' : 'default'}
                label={`${attachedCount} attached`}
              />
              <Badge
                variant={pendingVpCount > 0 ? 'pending' : 'default'}
                label={`${pendingVpCount} pending VP`}
              />
              <Badge
                variant={verifiedCount > 0 ? 'verified' : 'default'}
                label={`${verifiedCount} verified`}
              />
            </div>
          }
        />

        {items.length === 0 ? (
          <p className="cred-panel__description">{emptyMessage}</p>
        ) : (
          <div className="cred-panel__groups">
            {batchItems.length > 0 && (
              <div className="cred-category">
                <div className="cred-category__header">
                  <FileCheck2 size={15} aria-hidden="true" className="cred-icon" />
                  <span className="cred-category__title">Batch Evidence</span>
                  <Badge variant="default" label="Mandatory" size="xs" />
                </div>
                <div className="cred-category__list">{batchItems.map(renderItem)}</div>
              </div>
            )}
            {companyItems.length > 0 && (
              <div className="cred-category">
                <div className="cred-category__header">
                  <Building2 size={15} aria-hidden="true" className="cred-icon" />
                  <span className="cred-category__title">Company Identity</span>
                  <Badge variant="default" label="Optional" size="xs" />
                </div>
                <div className="cred-category__list">{companyItems.map(renderItem)}</div>
              </div>
            )}
          </div>
        )}
      </div>

      <CredentialDocumentModal
        open={previewDoc !== null}
        onClose={() => setPreviewDoc(null)}
        document={previewDoc}
      />
    </Card>
  );
}

export function OptionalCompanyVcSelector({
  attach,
  onChange,
}: {
  attach: boolean;
  onChange: (attach: boolean, credentialId: string | null) => void;
}) {
  const [identity, setIdentity] = useState<CompanyIdentityResponse['identity'] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    setLoading(true);
    getMyCompanyIdentity()
      .then((res) => {
        if (!active) return;
        setIdentity(res.identity);
        if (attach && res.identity.lifecycleStatus === 'ACTIVE') {
          onChange(true, res.identity.registryCredentialId);
        }
      })
      .catch(() => {
        if (active) setError('No active Company Role VC is available for this wallet.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const eligible =
    !!identity &&
    identity.lifecycleStatus === 'ACTIVE' &&
    !/^0x0{64}$/i.test(identity.registryCredentialId);

  const isOn = attach && eligible;
  const statusBadge = identity ? lifecycleStatusBadge(identity.lifecycleStatus) : null;

  return (
    <Card>
      {loading && <p className="cred-panel__description">Checking Company Role VC…</p>}
      {!loading && error && <p className="cred-panel__description">{error}</p>}
      {!loading && identity && statusBadge && (
        <div className="cred-toggle">
          <div className="cred-toggle__info">
            <div className="cred-toggle__title">
              <ShieldCheck size={16} aria-hidden="true" className="cred-icon" />
              <strong>Company Role VC</strong>
              <span className="cred-card__holder">
                {identity.companyName} ({identity.role})
              </span>
              <Badge variant={statusBadge.variant} label={statusBadge.label} size="xs" />
            </div>
            <p className="cred-toggle__hint">Optional. Attach to share identity; skip anytime.</p>
          </div>
          <CredentialAttachSwitch
            checked={isOn}
            disabled={!eligible}
            label="Attach (optional)"
            ariaLabel="Attach Company Role VC"
            onToggle={() => onChange(!isOn, !isOn ? identity.registryCredentialId : null)}
          />
        </div>
      )}
    </Card>
  );
}

export function OptionalCompanyVcSection({
  resourceType,
  resourceId,
  actor,
  credentials = [],
  onAttached,
  onRequestVp,
}: {
  resourceType: 'ORDER' | 'SHIPMENT' | 'CUSTODY_POSITION' | 'CUSTODY_TRANSFER';
  resourceId: string;
  actor: string;
  credentials?: AttachedCompanyCredentialView[];
  onAttached?: () => Promise<unknown> | void;
  onRequestVp?: (wallet: string) => void;
}) {
  const [identity, setIdentity] = useState<CompanyIdentityResponse['identity'] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const actorEntry = credentials.find((entry) => same(entry.wallet, actor));
  const canAttach = !!actorEntry && !actorEntry.attached;

  useEffect(() => {
    if (!canAttach) return;
    let active = true;
    getMyCompanyIdentity()
      .then((res) => {
        if (active) setIdentity(res.identity);
      })
      .catch(() => {
        if (active) setIdentity(null);
      });
    return () => {
      active = false;
    };
  }, [canAttach, actor]);

  const eligible =
    !!identity &&
    identity.lifecycleStatus === 'ACTIVE' &&
    !/^0x0{64}$/i.test(identity.registryCredentialId);

  const handleAttach = async () => {
    if (!identity || !eligible) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (resourceType === 'CUSTODY_TRANSFER') {
        await attachTransferCompanyCredential({
          transferId: resourceId,
          credentialId: identity.registryCredentialId,
          actor,
        });
      } else {
        const target = resourceType === 'ORDER' ? 0 : resourceType === 'SHIPMENT' ? 1 : 2;
        await attachCompanyCredential({
          target,
          resourceId,
          credentialId: identity.registryCredentialId,
          actor,
        });
      }
      setNotice('Company Role VC reference attached on-chain.');
      await onAttached?.();
    } catch (cause) {
      setError(reportError(cause, 'Could not attach Company Role VC.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <div className="cred-panel">
        <SectionTitle
          compact
          icon={<ShieldCheck size={16} aria-hidden="true" />}
          title="Company Role VC Attachments"
          sub="Optional company identity attachments; use VP requests to verify claims."
          action={<Badge variant="default" label="Optional" />}
        />
        {notice && <Alert type="success" message={notice} />}
        {error && <Alert type="warning" message={error} />}
        <div className="cred-category__header">
          <Building2 size={15} aria-hidden="true" className="cred-icon" />
          <span className="cred-category__title">Company Identity</span>
          <Badge variant="default" label="Optional" size="xs" />
        </div>
        {credentials.length === 0 ? (
          <p className="cred-panel__description">No credential attached</p>
        ) : (
          <div className="cred-category__list">
            {credentials.map((cred) =>
              cred.attached ? (
                <div key={`${cred.roleLabel}-${cred.wallet}`} className="cred-category">
                  <CompanyIdentityCard
                    title={`${cred.roleLabel}${cred.companyName ? ` · ${cred.companyName}` : ''}`}
                    status={cred.status ?? 'UNAVAILABLE'}
                    companyName={cred.companyName}
                    registrationNumber={cred.registrationNumber}
                    companyRole={cred.companyRole ?? cred.roleLabel}
                    issuer={cred.issuer}
                    issuedAt={cred.issuedAt}
                    expiresAt={cred.expiresAt}
                    wallet={cred.wallet}
                    did={cred.did}
                  />
                  {onRequestVp && !same(cred.wallet, actor) && (
                    <div className="cred-card__actions">
                      <Btn variant="secondary" onClick={() => onRequestVp(cred.wallet)}>
                        Request details
                      </Btn>
                    </div>
                  )}
                </div>
              ) : (
                <div
                  key={`${cred.roleLabel}-${cred.wallet}`}
                  className="cred-card cred-card--unattached cred-card--compact"
                >
                  <div>
                    <strong>{cred.roleLabel}</strong>{' '}
                    <span className="cred-card__sub">({shortWallet(cred.wallet)})</span>
                  </div>
                  <Badge variant="default" label="No credential attached" />
                </div>
              ),
            )}
          </div>
        )}
        {canAttach && eligible && identity && (
          <div className="cred-category">
            <CompanyIdentityCard
              title={`Your Company Role VC · ${identity.companyName}`}
              status={identity.lifecycleStatus}
              companyName={identity.companyName}
              registrationNumber={identity.companyRegistrationNumber}
              companyRole={identity.role}
              issuer={`${identity.issuerName} (${identity.issuerDid})`}
              issuedAt={identity.issuedAt}
              expiresAt={identity.expiresAt}
              wallet={identity.associatedWallet}
              did={identity.subjectDid}
            />
            <div className="cred-card__actions">
              <CredentialAttachSwitch
                checked={busy}
                disabled={busy}
                label={busy ? 'Attaching…' : 'Attach (optional)'}
                hint="Optional — not required to continue"
                ariaLabel="Attach my Company Role VC (optional)"
                onToggle={() => void handleAttach()}
              />
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}
