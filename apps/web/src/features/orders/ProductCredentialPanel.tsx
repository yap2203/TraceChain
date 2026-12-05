import { useEffect, useRef, useState } from 'react';
import { reportError } from '../../components/ui/feedback';
import { Alert, Badge, Btn, LoadFailed, Modal, TechnicalDetails } from '../workspaces/shared/ui';
import type { BadgeVariant } from '../workspaces/shared/ui/Badge';
import { credentialChecks, readable, statusBadge } from './product-claims';
import { ProductAccessGrant } from './ProductAccessGrant';
import {
  awaitingConfirmation,
  getProductCredential,
  registerProductCredential,
  revokeProductCredential,
} from './product-credential.api';
import {
  awaitingIngredientConfirmation,
  getIngredientCredential,
  registerIngredientCredential,
  revokeIngredientCredential,
} from './ingredient-credential.api';
import type { OrderCredentialDetail } from './order-credential.api';
import { reconcileRecord } from '../blockchain/reconcile-record';
import { authRequestScope } from '../auth/auth-request-scope';
import { LoadingIndicator } from '../../components/ui/LoadingIndicator';
import { OrderCredentialAction, OrderCredentialPrerequisite } from './OrderDetailLayout';
import type { ReactNode } from 'react';

function CredentialDetails({ compact, children }: { compact: boolean; children: ReactNode }) {
  return compact ? (
    <details>
      <summary className="cursor-pointer font-semibold text-[13px] text-[var(--c-accent)]">
        View credential
      </summary>
      <div className="mt-3 grid gap-3">{children}</div>
    </details>
  ) : (
    <>{children}</>
  );
}

/** For list rows: shows only what the row already carries, with no request of its own. */
export function ProductCredentialRowBadge({ status }: { status?: string }) {
  if (!status) return null;
  const [label, variant] = statusBadge(status);
  return <Badge label={`Credential: ${label.toLowerCase()}`} variant={variant} />;
}
const PRODUCT_STATUS: Record<string, [string, BadgeVariant]> = {
  NONE: ['No product status', 'default'],
  ACTIVE: ['Product active', 'active'],
  SUSPENDED: ['Product suspended', 'suspended'],
  RECALLED: ['Product recalled', 'revoked'],
};
const blocked = (reason: string, message: string): Record<string, string> => ({
  ADMINISTRATOR_REVOKED: 'The administrator revoked this credential, so it cannot be replaced.',
  ORDER_DEAD: 'This order is cancelled or expired, so the credential cannot be replaced.',
  ORDER_NOT_APPROVED: 'This order is not approved, so the credential cannot be replaced yet.',
  [reason]: message,
  UNAVAILABLE: 'Whether this credential can be replaced could not be checked. Refresh later.',
});

const text = (value: unknown) => readable(value ?? '');
const holder = (claims?: Record<string, unknown>) =>
  (claims?.cnf as { wallet?: string } | undefined)?.wallet ?? '';

// API calls are wrapped so tests can replace one credential API module at a time.
const KINDS = {
  product: {
    name: 'Product Credential',
    issuer: 'Manufacturer',
    get: (id: string) => getProductCredential(id),
    register: (id: string, actor: string) => registerProductCredential(id, actor),
    revoke: (id: string, actor: string) => revokeProductCredential(id, actor),
    awaiting: (id: string, status: OrderCredentialDetail['status']) =>
      awaitingConfirmation(id, status),
    usable: (detail: OrderCredentialDetail) => detail.productTransferable !== false,
    sellerPending:
      'Approval is recorded. Register the credential with MetaMask before this order can be dispatched.',
    buyerPending:
      'Waiting for the Manufacturer to register the credential. Dispatch cannot start before then.',
    checks: credentialChecks('The signed details match this order, product and Retailer'),
    blocked: blocked(
      'PRODUCT_NOT_TRANSFERABLE',
      'The product cannot currently be transferred, so the credential cannot be replaced.',
    ),
    claims: [
      ['productName', 'Product'],
      ['batchReference', 'Batch reference'],
      ['quantity', 'Quantity'],
      ['manufacturingDate', 'Manufactured'],
      ['expiryDate', 'Expires'],
      ['productionLocationName', 'Production location'],
      ['category', 'Category'],
      ['quality', 'Quality'],
      ['certifications', 'Certifications'],
    ],
    technical: (claims?: Record<string, unknown>) => [
      { label: 'Issuer DID', value: text(claims?.iss) },
      { label: 'Product batch ID', value: text(claims?.productBatchId) },
      { label: 'Manufacturer wallet', value: text(claims?.manufacturerWallet) },
      { label: 'Holder wallet', value: holder(claims) },
      { label: 'Ingredient batch IDs', value: text(claims?.ingredientBatchIds) },
    ],
  },
  ingredient: {
    name: 'Ingredient Credential',
    issuer: 'Supplier',
    get: (id: string) => getIngredientCredential(id),
    register: (id: string, actor: string) => registerIngredientCredential(id, actor),
    revoke: (id: string, actor: string) => revokeIngredientCredential(id, actor),
    awaiting: (id: string, status: OrderCredentialDetail['status']) =>
      awaitingIngredientConfirmation(id, status),
    usable: (detail: OrderCredentialDetail) => detail.ingredientSourceValid !== false,
    sellerPending:
      'Approval is recorded. Register the credential with MetaMask. Pickup is blocked and the goods cannot move until then.',
    buyerPending:
      'Waiting for the Supplier to register the credential. Pickup is blocked and the goods cannot move until then.',
    checks: credentialChecks(
      'The signed details match this order, ingredient batch and Manufacturer',
    ),
    blocked: blocked(
      'INGREDIENT_NOT_USABLE',
      'The ingredient batch cannot currently be used, so the credential cannot be replaced.',
    ),
    claims: [
      ['ingredientName', 'Ingredient'],
      ['batchReference', 'Batch reference'],
      ['allocatedQuantity', 'Allocated quantity'],
      ['origin', 'Origin'],
      ['productionDate', 'Produced'],
      ['expiryDate', 'Expires'],
      ['category', 'Category'],
      ['quality', 'Quality'],
      ['certificationEntries', 'Certifications'],
      ['certificationDetails', 'Certification names'],
    ],
    technical: (claims?: Record<string, unknown>) => [
      { label: 'Issuer DID', value: text(claims?.iss) },
      { label: 'Order ID', value: text(claims?.orderId) },
      { label: 'Ingredient batch ID', value: text(claims?.batchId) },
      { label: 'Batch credential ID', value: text(claims?.batchCredentialId) },
      { label: 'Supplier wallet', value: text(claims?.supplierWallet) },
      { label: 'Holder wallet', value: holder(claims) },
    ],
  },
};

function claimValue(key: string, claims: Record<string, unknown>) {
  if (key === 'quantity' || key === 'allocatedQuantity')
    return `${claims[key]} ${claims.unit ?? ''}`;
  if (['manufacturingDate', 'productionDate', 'expiryDate'].includes(key))
    return new Date(String(claims[key])).toLocaleDateString();
  return readable(claims[key]);
}

/** Order detail only: it reads the credential once per opened order and after each change. */
function OrderCredentialPanel({
  kind,
  retry = false,
  onDone,
  orderId,
  actor,
  seller,
  revision,
  busy,
  issuerName,
  holderName,
  compact = false,
  onResolved,
}: {
  kind: keyof typeof KINDS;
  /** Issuance after approval failed before the server saved a record. */
  retry?: boolean;
  /** A wallet action succeeded, so earlier failure messages are stale. */
  onDone?: () => void;
  orderId: string;
  actor: string;
  seller: boolean;
  /** Changes when the page has reloaded the order. */
  revision: unknown;
  busy: boolean;
  issuerName?: string;
  holderName?: string;
  compact?: boolean;
  onResolved?: (value: OrderCredentialDetail) => void;
}) {
  const config = KINDS[kind];
  const { name } = config;
  const [loaded, setLoaded] = useState<{
    orderId: string;
    detail?: OrderCredentialDetail;
    failure?: string;
  }>();
  const [reload, setReload] = useState(0);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const lock = useRef(false);
  const resolvedCallback = useRef(onResolved);
  resolvedCallback.current = onResolved;

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const ownerScope = authRequestScope();
    config.get(orderId).then(
      async (detail) => {
        if (!active || ownerScope !== authRequestScope()) return;
        setLoaded({ orderId, detail });
        resolvedCallback.current?.(detail);
        if (detail.model === 'batch-v1' && detail.attachmentPending) {
          try {
            const updated = await reconcileRecord(
              `batch-attachment:${kind}:${orderId}`,
              async () => {
                const next = await config.get(orderId);
                if (next.attachmentPending)
                  throw Object.assign(new Error('Batch attachment syncing'), {
                    status: 409,
                    code: 'BATCH_ATTACHMENT_PENDING',
                  });
                return next;
              },
              controller.signal,
              {
                pendingCode: 'BATCH_ATTACHMENT_PENDING',
                message:
                  'Your transaction is confirmed. The latest details are taking longer to appear.',
              },
            );
            if (active && ownerScope === authRequestScope()) {
              setLoaded({ orderId, detail: updated });
              resolvedCallback.current?.(updated);
              setError('');
            }
          } catch {
            if (active && ownerScope === authRequestScope())
              setError(
                'Your transaction is confirmed. The latest details are taking longer to appear.',
              );
          }
          return;
        }
        if (kind !== 'product' || !detail.supported || !config.awaiting(orderId, detail.status))
          return;
        try {
          const updated = await reconcileRecord(
            `credential:${kind}:${orderId}`,
            async () => {
              const next = await config.get(orderId);
              if (config.awaiting(orderId, next.status))
                throw Object.assign(new Error('Registration index pending'), {
                  status: 409,
                  code: 'CREDENTIAL_INDEX_PENDING',
                });
              return next;
            },
            controller.signal,
            {
              pendingCode: 'CREDENTIAL_INDEX_PENDING',
              message:
                'Transaction confirmed. Credential records have not updated. Refresh status; do not register again.',
            },
          );
          if (active && ownerScope === authRequestScope()) {
            setLoaded({ orderId, detail: updated });
            setError('');
          }
        } catch {
          if (active && ownerScope === authRequestScope())
            setError(
              'Transaction confirmed. Credential records have not updated. Refresh status; do not register again.',
            );
        }
      },
      (cause: Error) =>
        active &&
        setLoaded((current) => ({
          ...(current?.orderId === orderId ? current : { orderId }),
          failure: cause.message,
        })),
    );
    return () => {
      active = false;
      controller.abort();
    };
  }, [config, orderId, revision, reload, actor]);

  const run = async (action: typeof config.register) => {
    if (lock.current) return;
    lock.current = true;
    setWorking(true);
    setError('');
    setConfirmRevoke(false);
    try {
      await action(orderId, actor);
      onDone?.();
    } catch (cause) {
      setError(
        (cause as { confirmationSucceeded?: boolean }).confirmationSucceeded
          ? 'Transaction confirmed. Updating credential records… Do not register again.'
          : reportError(cause, `The ${name} action failed.`),
      );
    } finally {
      lock.current = false;
      setWorking(false);
      setReload((value) => value + 1);
    }
  };

  const current = loaded?.orderId === orderId ? loaded : undefined;
  const detail = current?.detail;
  const heading = kind === 'product' ? 'Product credential' : 'Ingredient credential';
  // Older deployments have nothing to show or do for ingredient orders; product orders keep a labelled unavailable state.
  if (detail && !detail.supported) {
    if (kind !== 'product') return null;
    return (
      <section
        aria-label={heading}
        className="grid min-w-0 gap-3 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="m-0">{heading}</h3>
          <Badge label="Unavailable" variant="pending" />
        </div>
        <p className="m-0 text-sm text-[var(--c-text2)]">
          Product credential is unavailable on this contract deployment.
        </p>
      </section>
    );
  }
  if (!detail) {
    if (kind === 'product') {
      return (
        <section
          aria-label={heading}
          className="grid min-w-0 gap-3 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="m-0">{heading}</h3>
            <Badge label={current?.failure ? 'Unavailable' : 'Loading'} variant="pending" />
          </div>
          {current?.failure ? (
            <LoadFailed message={current.failure} onRetry={() => setReload((value) => value + 1)} />
          ) : (
            <LoadingIndicator embedded layout="detail" label={`Loading ${name}`} />
          )}
        </section>
      );
    }
    return current?.failure ? (
      <LoadFailed message={current.failure} onRetry={() => setReload((value) => value + 1)} />
    ) : (
      <LoadingIndicator embedded layout="detail" label={`Loading ${name}`} />
    );
  }

  const { status } = detail;
  if (detail.model === 'batch-v1')
    return (
      <BatchEvidenceCard
        detail={detail}
        kind={kind}
        seller={seller}
        revision={revision}
        issuerName={issuerName}
        failure={current?.failure}
        onRetry={() => setReload((value) => value + 1)}
      />
    );
  // A revoked credential shows its status only: no checks and no claims.
  const revoked = status === 'REVOKED';
  const verification = revoked ? null : detail.verification;
  const credential = revoked ? undefined : detail.credential;
  const [label, variant] = statusBadge(status);
  const actionable = !detail.readOnly && ['NOT_ISSUED', 'PENDING', 'REGISTERED'].includes(status);
  const unregistered = status === 'NOT_ISSUED' || status === 'PENDING';
  const disabled = busy || working;
  const replaceable = status === 'REVOKED' && !!detail.replacementAvailable;
  const waiting = (actionable || replaceable) && config.awaiting(orderId, status);
  // Only a registered credential may look verified, whatever the checks say.
  const verified =
    status === 'REGISTERED' && !detail.expired && !current?.failure && !!verification?.verified;
  const { productStatus, productTransferable, ingredientSourceValid } = detail;
  const usable = config.usable(detail);
  const [productLabel, productVariant] = PRODUCT_STATUS[productStatus ?? ''] ?? [
    'Product status unavailable',
    'default',
  ];

  return (
    <section
      aria-label={name}
      className="grid min-w-0 gap-[12px] rounded-lg border border-[var(--c-border)] p-[16px]"
    >
      <div className="flex flex-wrap items-center gap-[8px]">
        <h3 className="m-0">{name}</h3>
        <Badge
          label={
            compact && current?.failure
              ? 'Verification unavailable'
              : compact && detail.expired
                ? 'Expired'
                : label
          }
          variant={variant}
        />
        {verification && !compact && (
          <Badge
            label={
              current?.failure
                ? 'Verification unavailable'
                : detail.expired
                  ? 'Expired'
                  : verified
                    ? 'Verified'
                    : 'Checks failed'
            }
            variant={current?.failure ? 'pending' : verified ? 'verified' : 'invalid'}
          />
        )}
      </div>
      {compact && verification && verified && (
        <p>Verification passed. Evidence only; receipt is separate.</p>
      )}
      {(kind === 'product' || compact) && (
        <>
          {kind === 'product' && (
            <p>
              The Manufacturer issues signed product evidence to the Retailer for this order. It
              does not move stock or confirm delivery.
            </p>
          )}
          <dl className="request-detail-facts">
            <div>
              <dt>Issuer</dt>
              <dd>{issuerName || config.issuer}</dd>
            </div>
            <div>
              <dt>Holder</dt>
              <dd>{holderName || (kind === 'product' ? 'Retailer' : 'Manufacturer')}</dd>
            </div>
            {detail.validUntil && (
              <div>
                <dt>Valid until</dt>
                <dd>
                  {new Date(detail.validUntil * 1000).toLocaleString()}
                  {detail.expired ? ' · Expired' : ''}
                </dd>
              </div>
            )}
            {!compact && (
              <div>
                <dt>Registration</dt>
                <dd>Credential {label.toLowerCase()}</dd>
              </div>
            )}
            {!compact && (
              <div>
                <dt>Verification</dt>
                <dd>
                  {current?.failure
                    ? 'Unavailable — retry loading'
                    : !verification
                      ? 'Not checked'
                      : verified
                        ? 'Signature and current credential checks passed'
                        : 'Required checks did not pass'}
                </dd>
              </div>
            )}
          </dl>
        </>
      )}
      {current?.failure && (
        <>
          <Alert type="warning" message={current.failure} />
          <Btn
            variant="outline"
            disabled={disabled}
            onClick={() => setReload((value) => value + 1)}
          >
            Refresh verification
          </Btn>
        </>
      )}
      {/* Product state is separate from the credential's own verification. */}
      {productStatus && (!compact || productStatus !== 'ACTIVE') && (
        <div>
          <Badge label={productLabel} variant={productVariant} />
        </div>
      )}
      {productStatus && productStatus !== 'ACTIVE' && (
        <Alert type="warning" message="This product is not active." />
      )}
      {productTransferable === false && (
        <Alert type="warning" message="This product cannot currently be transferred." />
      )}
      {ingredientSourceValid === false && (
        <Alert type="warning" message="This ingredient batch cannot currently be used." />
      )}
      {kind === 'ingredient' && !detail.orderDead && ['REVOKED', 'SUSPENDED'].includes(status) && (
        <Alert
          type="warning"
          message="Pickup is blocked and the goods cannot move without a valid Ingredient Credential."
        />
      )}
      {!compact && !actionable && status !== 'REVOKED' && (
        <p>No credential action is available while it has this status.</p>
      )}
      {error && !waiting && <Alert type="error" announce={false} message={error} />}
      {compact && verification && !verified && !current?.failure && (
        <Alert
          type="warning"
          message="Credential checks did not pass. Review credential details before relying on this evidence."
        />
      )}
      {compact && (waiting || unregistered) && !detail.orderDead && (
        <OrderCredentialPrerequisite
          message={
            waiting
              ? 'Credential transaction confirmed. Updating records. Do not register again.'
              : seller
                ? `Register the ${name} before dispatch. Approval is already recorded.`
                : `Waiting for ${issuerName || config.issuer} to register the ${name}.`
          }
        />
      )}
      {revoked && detail.replacementBlockedReason && (
        <Alert
          type="warning"
          message={
            config.blocked[detail.replacementBlockedReason] ??
            'This credential cannot be replaced now.'
          }
        />
      )}
      <OrderCredentialAction>
        {unregistered && (!compact || detail.orderDead) && (
          <p>
            {detail.orderDead
              ? 'This order is cancelled or expired, so no credential can be registered.'
              : seller
                ? config.sellerPending
                : config.buyerPending}
          </p>
        )}
        {seller && waiting && (
          <>
            {(!compact || error) && (
              <Alert
                type="info"
                message={
                  error ||
                  'Transaction confirmed. Updating credential records… Do not register again.'
                }
              />
            )}
            <div className="action-row">
              <Btn variant="outline" onClick={() => setReload((value) => value + 1)}>
                Refresh status
              </Btn>
            </div>
          </>
        )}
        {seller && !detail.readOnly && !waiting && unregistered && !detail.orderDead && usable && (
          <div className="action-row">
            <Btn loading={working} disabled={disabled} onClick={() => void run(config.register)}>
              {status === 'PENDING' || error || retry ? 'Retry registration' : `Register ${name}`}
            </Btn>
          </div>
        )}
        {seller && replaceable && !waiting && !detail.orderDead && usable && (
          <>
            <p>
              The credential was revoked. Issue a new one with MetaMask so this order can proceed.
            </p>
            <div className="action-row">
              <Btn loading={working} disabled={disabled} onClick={() => void run(config.register)}>
                Issue replacement
              </Btn>
            </div>
          </>
        )}
        {detail.revocationRequired && actionable && (
          <>
            <Alert
              type="warning"
              message={
                seller
                  ? `This order is cancelled or expired. Revoke its ${name}.`
                  : `This order is cancelled or expired. The ${config.issuer} still has to revoke its credential.`
              }
            />
            {seller && !waiting && (
              <div className="action-row">
                <Btn variant="danger" disabled={disabled} onClick={() => setConfirmRevoke(true)}>
                  Revoke {name}
                </Btn>
              </div>
            )}
          </>
        )}
        {confirmRevoke && (
          <Modal title={`Revoke ${name}`} onClose={() => setConfirmRevoke(false)}>
            <p>
              Revocation is recorded on-chain and cannot be undone. MetaMask asks you to confirm
              once.
            </p>
            <div className="request-detail-actions action-row">
              <Btn variant="outline" onClick={() => setConfirmRevoke(false)}>
                Cancel
              </Btn>
              <Btn variant="danger" disabled={disabled} onClick={() => void run(config.revoke)}>
                Revoke with MetaMask
              </Btn>
            </div>
          </Modal>
        )}
      </OrderCredentialAction>
      <CredentialDetails compact={compact}>
        {compact && (
          <p>
            Credential {label.toLowerCase()}. Verification:{' '}
            {current?.failure
              ? 'Unavailable'
              : verification
                ? verified
                  ? 'Passed'
                  : 'Checks failed'
                : 'Not checked'}
            .
          </p>
        )}
        {(!seller || kind === 'product') && credential && (
          <>
            {!verified && !current?.failure && (
              <Alert
                type="warning"
                message="Do not rely on the details below: not every check passed."
              />
            )}
            <dl className="request-detail-facts">
              {config.claims
                .filter(([key]) => credential.claims[key] !== undefined)
                .map(([key, title]) => (
                  <div key={key}>
                    <dt>{title}</dt>
                    <dd style={{ overflowWrap: 'anywhere' }}>
                      {claimValue(key, credential.claims)}
                    </dd>
                  </div>
                ))}
            </dl>
            {kind === 'product' &&
              (credential.claims.quality !== undefined ||
                credential.claims.certifications !== undefined) && (
                <p>
                  Quality information is Manufacturer-provided; this signature is not independent
                  certification.
                </p>
              )}
          </>
        )}
        {(detail.credentialId || verification) && (
          <TechnicalDetails
            fields={[
              { label: 'Credential ID', value: detail.credentialId ?? '' },
              ...(!revoked && verification
                ? config.checks.map(([key, check]) => ({
                    label: check,
                    value: current?.failure
                      ? 'Unavailable'
                      : verification.checks[key]
                        ? 'Passed'
                        : 'Failed',
                  }))
                : []),
              ...(revoked ? [] : config.technical(credential?.claims)),
            ]}
          />
        )}
      </CredentialDetails>
      {kind === 'product' && seller && (
        <ProductAccessGrant compact={compact} orderId={orderId} revision={revision} />
      )}
    </section>
  );
}

function BatchEvidenceCard({
  detail,
  kind,
  seller,
  revision,
  issuerName,
  failure,
  onRetry,
}: {
  detail: OrderCredentialDetail;
  kind: 'ingredient' | 'product';
  seller: boolean;
  revision: unknown;
  issuerName?: string;
  failure?: string;
  onRetry: () => void;
}) {
  const c = detail.credential?.claims;
  const valid = !!detail.verification?.verified && !detail.expired && !failure;
  const prerequisite = failure
    ? 'Credential verification is unavailable. Check for updates before proceeding.'
    : detail.attachmentPending
      ? 'Confirmed. Updating your order…'
      : !valid
        ? 'Register a valid credential before arranging delivery.'
        : '';
  const heading = kind === 'product' ? 'Product credential' : 'Ingredient credential';
  return (
    <section
      aria-label={heading}
      className="grid min-w-0 gap-3 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-4"
    >
      <OrderCredentialPrerequisite message={prerequisite} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0">{heading}</h3>
        <Badge
          label={
            failure
              ? 'Unavailable'
              : detail.expired
                ? 'Expired'
                : detail.status === 'REGISTERED'
                  ? valid
                    ? 'Verified'
                    : 'Verification failed'
                  : detail.status === 'PENDING'
                    ? 'Pending'
                    : detail.status === 'REVOKED'
                      ? 'Revoked'
                      : 'Suspended'
          }
          variant={valid ? 'verified' : 'pending'}
        />
      </div>
      {failure && <LoadFailed message={failure} onRetry={onRetry} />}
      {c && (
        <dl className="request-detail-facts">
          <div>
            <dt>Total batch quantity</dt>
            <dd>
              {String(c.totalRegisteredQuantity ?? c.quantity ?? '')} {String(c.unit ?? '')}
            </dd>
          </div>
          <div>
            <dt>This order</dt>
            <dd>
              {detail.orderedQuantity} {String(c.unit ?? '')}
            </dd>
          </div>
          <div>
            <dt>Valid until</dt>
            <dd>
              {detail.validUntil ? new Date(detail.validUntil * 1000).toLocaleDateString() : ''}
            </dd>
          </div>
        </dl>
      )}
      {detail.attachmentPending ? (
        <Alert type="info" message="Confirmed. Updating your order…" />
      ) : (
        <p role="status" className="m-0 text-sm text-[var(--c-text2)]">
          {detail.attached
            ? 'Attached to this order. Private batch details remain subject to disclosure permissions.'
            : seller
              ? 'Attached automatically when you approve this order.'
              : 'Not attached to this order yet.'}
        </p>
      )}
      {!valid && !failure && (
        <Alert
          type="warning"
          message={
            detail.status === 'PENDING'
              ? 'Register the credential from batch details before approving this request.'
              : detail.expired
                ? 'This credential has expired and cannot be used for dispatch.'
                : 'Credential verification failed. Refresh its status before proceeding.'
          }
        />
      )}
      <details>
        <summary className="cursor-pointer font-semibold text-[13px] text-[var(--c-accent)]">
          View credential
        </summary>
        <div className="mt-3 grid gap-3">
          {issuerName && (
            <p className="m-0 text-xs text-[var(--c-text2)]">Issued by {issuerName}</p>
          )}
          {kind === 'product' && (c?.quality !== undefined || c?.certifications !== undefined) && (
            <p className="m-0 text-xs text-[var(--c-text2)]">
              Quality information is Manufacturer-provided, not independent certification.
            </p>
          )}
          {c && (
            <>
              <h4 className="m-0 text-xs font-semibold uppercase tracking-wide text-[var(--c-text2)]">
                Batch details
              </h4>
              <dl className="request-detail-facts">
                {Object.entries(c)
                  .filter(([key]) => !['cnf', 'credentialId', 'iss', 'vct'].includes(key))
                  .map(([key, value]) => (
                    <div key={key}>
                      <dt>{readable(key)}</dt>
                      <dd className="break-words">{readable(value)}</dd>
                    </div>
                  ))}
              </dl>
            </>
          )}
          <TechnicalDetails
            fields={[
              { label: 'Credential ID', value: detail.credentialId ?? '' },
              { label: 'Issuer wallet', value: detail.issuerWallet ?? '' },
              ...Object.entries(detail.verification?.checks ?? {}).map(([label, value]) => ({
                label,
                value: value ? 'Passed' : 'Failed',
              })),
            ]}
          />
        </div>
      </details>
      {kind === 'product' && seller && detail.attached && !failure && (
        <ProductAccessGrant compact orderId={detail.orderId} revision={revision} />
      )}
    </section>
  );
}

type PanelProps = Omit<Parameters<typeof OrderCredentialPanel>[0], 'kind'>;
export const ProductCredentialPanel = (props: PanelProps) => (
  <OrderCredentialPanel kind="product" {...props} />
);
export const IngredientCredentialPanel = (props: PanelProps) => (
  <OrderCredentialPanel kind="ingredient" {...props} />
);
