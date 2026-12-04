import { useEffect, useState } from 'react';
import { Building2, Eye, FileCheck2, ShieldCheck } from 'lucide-react';
import { getMyCompanyIdentity, type CompanyIdentityResponse } from '../auth/auth.api';
import { reportError } from '../../components/ui/feedback';
import { Alert, Badge, Btn, Card } from '../workspaces/shared/ui';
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

function statusVariant(status: AttachedCompanyCredentialView['status'] | string | undefined) {
  if (status === 'ACTIVE') return 'active' as const;
  if (status === 'REVOKED') return 'revoked' as const;
  if (status === 'SUSPENDED') return 'suspended' as const;
  if (status === 'EXPIRED') return 'expired' as const;
  return 'pending' as const;
}

const VP_STATUS_BADGE: Record<CredentialVpStatus, { label: string; variant: BadgeVariant }> = {
  NOT_DISCLOSED: { label: 'Not disclosed', variant: 'default' },
  REQUEST_PENDING: { label: 'Request pending', variant: 'requested' },
  REJECTED: { label: 'Rejected', variant: 'rejected' },
  SUBMITTED: { label: 'Submitted', variant: 'pending' },
  VERIFIED: { label: 'Verified', variant: 'verified' },
  VERIFICATION_FAILED: { label: 'Verification failed', variant: 'invalid' },
  EXPIRED: { label: 'Expired', variant: 'expired' },
  REVOKED: { label: 'Revoked', variant: 'revoked' },
};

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
  return (
    <div
      style={{
        border: '1px solid var(--c-border)',
        borderRadius: '8px',
        background: 'var(--c-surface2)',
        padding: '0.75rem',
        display: 'grid',
        gap: '0.5rem',
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '0.5rem',
        }}
      >
        <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
          <Building2 size={16} aria-hidden="true" style={{ color: 'var(--c-teal)' }} />
          {title}
        </strong>
        <Badge
          variant={statusVariant(status)}
          label={friendlyCredentialStatus(status) ?? status}
        />
      </div>
      <dl
        style={{
          margin: 0,
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
          gap: '0.35rem 0.75rem',
          fontSize: '0.875rem',
        }}
      >
        <div>
          <dt style={{ color: 'var(--c-text2)', fontSize: 'var(--text-label, 13px)' }}>Company name</dt>
          <dd style={{ margin: 0 }}>{companyName ?? 'Unavailable'}</dd>
        </div>
        <div>
          <dt style={{ color: 'var(--c-text2)', fontSize: 'var(--text-label, 13px)' }}>Registration no.</dt>
          <dd style={{ margin: 0 }}>{registrationNumber ?? 'Unavailable'}</dd>
        </div>
        <div>
          <dt style={{ color: 'var(--c-text2)', fontSize: 'var(--text-label, 13px)' }}>Company role</dt>
          <dd style={{ margin: 0 }}>{companyRole ?? 'Unavailable'}</dd>
        </div>
        <div>
          <dt style={{ color: 'var(--c-text2)', fontSize: 'var(--text-label, 13px)' }}>Issuer</dt>
          <dd style={{ margin: 0 }}>{issuer ?? 'Unavailable'}</dd>
        </div>
        <div>
          <dt style={{ color: 'var(--c-text2)', fontSize: 'var(--text-label, 13px)' }}>Issue date</dt>
          <dd style={{ margin: 0 }}>{formatDate(issuedAt)}</dd>
        </div>
        <div>
          <dt style={{ color: 'var(--c-text2)', fontSize: 'var(--text-label, 13px)' }}>Expiry date</dt>
          <dd style={{ margin: 0 }}>{formatDate(expiresAt)}</dd>
        </div>
        <div>
          <dt style={{ color: 'var(--c-text2)', fontSize: 'var(--text-label, 13px)' }}>Wallet</dt>
          <dd style={{ margin: 0 }} title={wallet}>
            {shortWallet(wallet)}
          </dd>
        </div>
        {did && (
          <div>
            <dt style={{ color: 'var(--c-text2)', fontSize: 'var(--text-label, 13px)' }}>DID</dt>
            <dd style={{ margin: 0 }} title={did}>
              {did.length > 26 ? `${did.slice(0, 18)}…${did.slice(-6)}` : did}
            </dd>
          </div>
        )}
      </dl>
    </div>
  );
}

export function CredentialAttachmentPanel({
  title = 'Credential Attachments',
  description = 'Verify attached credentials via holder-approved VP.',
  actor,
  items,
  onAttachCompanyRole,
  attachingItemId,
  onRequestVp,
  requestingItemId,
  onVerifyVp,
  verifyingItemId,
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
  emptyMessage?: string;
}) {
  const [previewDoc, setPreviewDoc] = useState<CredentialPreviewDocument | null>(null);

  const attachedCount = items.filter((item) => item.attached).length;
  const pendingVpCount = items.filter((item) => {
    const vp = resolveVpStatus(item);
    return vp === 'REQUEST_PENDING' || vp === 'SUBMITTED';
  }).length;
  const verifiedCount = items.filter((item) => resolveVpStatus(item) === 'VERIFIED').length;

  const batchItems = items.filter((item) => item.credentialType === 'INGREDIENT_BATCH');
  const companyItems = items.filter((item) => item.credentialType === 'COMPANY_ROLE');

  const renderItem = (item: CredentialAttachmentItem) => {
    const isCompanyRole = item.credentialType === 'COMPANY_ROLE';
    const TypeIcon = isCompanyRole ? Building2 : FileCheck2;
    const typeLabel = `${isCompanyRole ? 'Company Role VC' : 'Ingredient Batch VC'} · ${
      item.required ? 'Mandatory' : 'Optional'
    }`;
    const vpStatus = resolveVpStatus(item);
    const vpBadge = vpStatus ? VP_STATUS_BADGE[vpStatus] : null;
    const isActorSlot = !!actor && !!item.wallet && same(item.wallet, actor);
    const canAttach =
      !item.attached &&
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
    const canPreview = vpStatus === 'VERIFIED';

    return (
      <div
        key={item.id}
        style={{
          border: item.attached ? '1px solid var(--c-border)' : '1px dashed var(--c-border)',
          borderRadius: '10px',
          background: item.attached ? 'var(--c-surface2)' : 'var(--c-surface)',
          padding: '0.75rem 0.9rem',
          display: 'grid',
          gap: '0.55rem',
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            gap: '0.6rem',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'grid', gap: '0.25rem' }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.45rem',
                flexWrap: 'wrap',
              }}
            >
              <TypeIcon size={15} aria-hidden="true" style={{ color: 'var(--c-teal)' }} />
              <Badge
                variant={item.required ? 'pending' : 'default'}
                label={typeLabel}
                size="xs"
              />
              {item.roleLabel && (
                <span style={{ fontSize: '0.84rem', fontWeight: 600, color: 'var(--c-text)' }}>
                  {item.roleLabel}
                </span>
              )}
            </div>
            <div style={{ fontSize: '0.875rem', color: 'var(--c-text)' }}>
              {item.holderName ? (
                <strong>{item.holderName}</strong>
              ) : item.wallet ? (
                <span style={{ color: 'var(--c-text2)' }}>{shortWallet(item.wallet)}</span>
              ) : (
                <span style={{ color: 'var(--c-text2)' }}>Unassigned holder</span>
              )}
              {item.issuer && <span style={{ color: 'var(--c-text2)' }}> · Issuer: {item.issuer}</span>}
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              gap: '0.4rem',
              flexWrap: 'wrap',
              alignItems: 'center',
            }}
          >
            <Badge
              variant={item.attached ? 'active' : 'default'}
              label={item.attached ? 'Attached' : 'Not attached'}
              size="xs"
            />
            {vpBadge && <Badge variant={vpBadge.variant} label={vpBadge.label} size="xs" />}
          </div>
        </div>

        {(canAttach || canRequestVp || canVerifyVp || canPreview) && (
          <div
            style={{
              display: 'flex',
              gap: '0.5rem',
              flexWrap: 'wrap',
              justifyContent: 'flex-end',
            }}
          >
            {canAttach && (
              <Btn
                size="sm"
                loading={attachingItemId === item.id}
                onClick={() => void onAttachCompanyRole?.(item)}
              >
                Attach my Company Role VC (optional)
              </Btn>
            )}
            {canRequestVp && (
              <Btn
                size="sm"
                variant="secondary"
                loading={requestingItemId === item.id}
                onClick={() => void onRequestVp?.(item)}
              >
                Request VP
              </Btn>
            )}
            {canVerifyVp && (
              <Btn
                size="sm"
                variant="primary"
                loading={verifyingItemId === item.id}
                onClick={() => void onVerifyVp?.(item)}
              >
                Verify VP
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
                Preview credential
              </Btn>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <Card>
      <div style={{ display: 'grid', gap: '0.75rem' }}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '0.75rem',
            flexWrap: 'wrap',
          }}
        >
          <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
            <ShieldCheck size={16} aria-hidden="true" style={{ color: 'var(--c-teal)' }} />
            {title}
          </strong>
          <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', alignItems: 'center' }}>
            <Badge variant={attachedCount > 0 ? 'active' : 'default'} label={`${attachedCount} attached`} />
            <Badge
              variant={pendingVpCount > 0 ? 'requested' : 'default'}
              label={`${pendingVpCount} pending VP`}
            />
            <Badge
              variant={verifiedCount > 0 ? 'verified' : 'default'}
              label={`${verifiedCount} verified`}
            />
          </div>
        </div>

        <p style={{ margin: 0, fontSize: '0.875rem', color: 'var(--c-text2)' }}>{description}</p>

        {items.length === 0 ? (
          <p style={{ margin: 0, fontSize: '0.875rem', color: 'var(--c-text2)' }}>{emptyMessage}</p>
        ) : (
          <div style={{ display: 'grid', gap: '0.85rem' }}>
            {batchItems.length > 0 && (
              <div style={{ display: 'grid', gap: '0.5rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                  <FileCheck2 size={15} aria-hidden="true" style={{ color: 'var(--c-teal)' }} />
                  <span style={{ fontSize: '0.84rem', fontWeight: 600, color: 'var(--c-text)' }}>
                    Batch Evidence
                  </span>
                  <Badge variant="default" label="Mandatory" size="xs" />
                </div>
                <div style={{ display: 'grid', gap: '0.55rem' }}>{batchItems.map(renderItem)}</div>
              </div>
            )}
            {companyItems.length > 0 && (
              <div style={{ display: 'grid', gap: '0.5rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                  <Building2 size={15} aria-hidden="true" style={{ color: 'var(--c-teal)' }} />
                  <span style={{ fontSize: '0.84rem', fontWeight: 600, color: 'var(--c-text)' }}>
                    Company Identity
                  </span>
                  <Badge variant="default" label="Optional" size="xs" />
                </div>
                <div style={{ display: 'grid', gap: '0.55rem' }}>{companyItems.map(renderItem)}</div>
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

  return (
    <Card>
      {loading && (
        <p style={{ margin: 0, fontSize: '0.875rem', color: 'var(--c-text2)' }}>
          Checking Company Role VC…
        </p>
      )}
      {!loading && error && (
        <p style={{ margin: 0, fontSize: '0.875rem', color: 'var(--c-text2)' }}>{error}</p>
      )}
      {!loading && identity && (
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '0.75rem',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'grid', gap: '0.2rem', minWidth: 0 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.45rem',
                flexWrap: 'wrap',
              }}
            >
              <ShieldCheck size={16} aria-hidden="true" style={{ color: 'var(--c-teal)', flexShrink: 0 }} />
              <strong>Company Role VC</strong>
              <span style={{ fontSize: '0.875rem', color: 'var(--c-text)' }}>
                {identity.companyName} ({identity.role})
              </span>
              <Badge
                variant={statusVariant(identity.lifecycleStatus)}
                label={friendlyCredentialStatus(identity.lifecycleStatus) ?? identity.lifecycleStatus}
                size="xs"
              />
            </div>
            <p style={{ margin: 0, fontSize: '0.8125rem', color: 'var(--c-text2)' }}>
              Optional. Attach to share identity; skip anytime.
            </p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexShrink: 0 }}>
            <span style={{ fontSize: '0.84rem', fontWeight: 500, color: 'var(--c-text)' }}>
              Attach
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={isOn}
              aria-label="Attach Company Role VC"
              disabled={!eligible}
              onClick={() => onChange(!isOn, !isOn ? identity.registryCredentialId : null)}
              style={{
                width: '40px',
                height: '22px',
                borderRadius: '999px',
                border: 'none',
                padding: '2px',
                background: isOn ? 'var(--c-teal)' : 'var(--c-border2)',
                cursor: eligible ? 'pointer' : 'not-allowed',
                opacity: eligible ? 1 : 0.5,
                display: 'inline-flex',
                alignItems: 'center',
                transition: 'background-color 150ms ease',
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  width: '18px',
                  height: '18px',
                  borderRadius: '999px',
                  background: '#fff',
                  transform: isOn ? 'translateX(18px)' : 'translateX(0)',
                  transition: 'transform 150ms ease',
                }}
              />
            </button>
          </div>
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
      <div style={{ display: 'grid', gap: '0.75rem' }}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '0.5rem',
          }}
        >
          <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
            <ShieldCheck size={16} aria-hidden="true" style={{ color: 'var(--c-teal)' }} />
            Company Role VC Attachments
          </strong>
          <Badge variant="default" label="Optional" />
        </div>
        <p style={{ margin: 0, fontSize: '0.875rem', color: 'var(--c-text2)' }}>
          Optional company identity attachments; use VP requests to verify claims.
        </p>
        {notice && <Alert type="success" message={notice} />}
        {error && <Alert type="warning" message={error} />}
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
          <Building2 size={15} aria-hidden="true" style={{ color: 'var(--c-teal)' }} />
          <span style={{ fontSize: '0.84rem', fontWeight: 600, color: 'var(--c-text)' }}>
            Company Identity
          </span>
          <Badge variant="default" label="Optional" size="xs" />
        </div>
        {credentials.length === 0 ? (
          <p style={{ margin: 0, fontSize: '0.875rem' }}>No credential attached</p>
        ) : (
          <div style={{ display: 'grid', gap: '0.6rem' }}>
            {credentials.map((cred) =>
              cred.attached ? (
                <div key={`${cred.roleLabel}-${cred.wallet}`} style={{ display: 'grid', gap: '0.4rem' }}>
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
                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                      <Btn variant="secondary" onClick={() => onRequestVp(cred.wallet)}>
                        Request VP disclosure
                      </Btn>
                    </div>
                  )}
                </div>
              ) : (
                <div
                  key={`${cred.roleLabel}-${cred.wallet}`}
                  style={{
                    border: '1px dashed var(--c-border)',
                    borderRadius: '8px',
                    background: 'var(--c-surface)',
                    padding: '0.65rem 0.75rem',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '0.5rem',
                    flexWrap: 'wrap',
                  }}
                >
                  <div>
                    <strong>{cred.roleLabel}</strong>{' '}
                    <span style={{ fontSize: '0.875rem', color: 'var(--c-text2)' }}>
                      ({shortWallet(cred.wallet)})
                    </span>
                  </div>
                  <Badge variant="default" label="No credential attached" />
                </div>
              ),
            )}
          </div>
        )}
        {canAttach && eligible && identity && (
          <div style={{ display: 'grid', gap: '0.5rem', paddingTop: '0.25rem' }}>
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
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
              <Btn disabled={busy} onClick={() => void handleAttach()}>
                {busy ? 'Attaching…' : 'Attach my Company Role VC (optional)'}
              </Btn>
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}
