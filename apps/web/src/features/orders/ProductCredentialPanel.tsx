import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Badge, LoadFailed, TechnicalDetails } from '../workspaces/shared/ui';
import { readable, statusBadge } from './product-claims';
import { getProductCredential } from './product-credential.api';
import { getIngredientCredential } from './ingredient-credential.api';
import type { OrderCredentialDetail } from './order-credential.api';
import { reconcileRecord } from '../blockchain/reconcile-record';
import { authRequestScope, subscribeAuthRequestScope } from '../auth/auth-request-scope';
import { LoadingIndicator } from '../../components/ui/LoadingIndicator';
import { OrderCredentialPrerequisite } from './OrderDetailLayout';

/** List rows use their existing status without making another request. */
export function ProductCredentialRowBadge({ status }: { status?: string }) {
  if (!status) return null;
  const [label, variant] = statusBadge(status);
  return <Badge label={`Credential: ${label.toLowerCase()}`} variant={variant} />;
}
const READERS = {
  product: (id: string) => getProductCredential(id),
  ingredient: (id: string) => getIngredientCredential(id),
};

function OrderCredentialPanel({
  kind,
  orderId,
  actor,
  seller,
  revision,
  issuerName,
  onResolved,
  hideWhenValid = false,
}: {
  kind: keyof typeof READERS;
  orderId: string;
  actor: string;
  seller: boolean;
  revision: unknown;
  issuerName?: string;
  onResolved?: (value: OrderCredentialDetail) => void;
  /** Show the card only when the credential needs attention; its status is listed elsewhere. */
  hideWhenValid?: boolean;
}) {
  const scope = useSyncExternalStore(subscribeAuthRequestScope, authRequestScope);
  const context = `${scope}:${actor.toLowerCase()}:${kind}:${orderId}`;
  const [loaded, setLoaded] = useState<{
    context: string;
    detail?: OrderCredentialDetail;
    failure?: string;
  }>();
  const [reload, setReload] = useState(0);
  const resolvedCallback = useRef(onResolved);
  resolvedCallback.current = onResolved;
  const get = READERS[kind];
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const ownerScope = authRequestScope();
    const current = () => active && ownerScope === authRequestScope();
    const publish = (detail: OrderCredentialDetail) => {
      if (!current()) return;
      setLoaded({ context, detail });
      resolvedCallback.current?.(detail);
    };
    void (async () => {
      try {
        const detail = await get(orderId);
        if (!current()) return;
        publish(detail);
        if (detail.model === 'batch-v1' && detail.attachmentPending) {
          const updated = await reconcileRecord(
            `batch-attachment:${context}`,
            async () => {
              const next = await get(orderId);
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
          publish(updated);
        }
      } catch (cause) {
        if (current())
          setLoaded((previous) => ({
            ...(previous?.context === context ? previous : { context }),
            failure:
              cause instanceof Error
                ? cause.message
                : 'Credential details are unavailable. Try again.',
          }));
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [get, orderId, context, revision, reload]);
  const current = loaded?.context === context ? loaded : undefined;
  const detail = current?.detail;
  const heading = kind === 'product' ? 'Product credential' : 'Ingredient credential';
  const onRetry = () => setReload((value) => value + 1);
  // Nothing to show while a hidden-when-valid card is still loading; a failure still appears.
  if (!detail && hideWhenValid && !current?.failure) return null;
  if (!detail)
    return (
      <section
        aria-label={heading}
        className="grid min-w-0 gap-3 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-4"
      >
        <h3 className="m-0">{heading}</h3>
        {current?.failure ? (
          <LoadFailed message={current.failure} onRetry={onRetry} />
        ) : (
          <LoadingIndicator embedded layout="detail" label={`Loading ${heading}`} />
        )}
      </section>
    );
  if (!detail.supported || detail.model !== 'batch-v1')
    return (
      <LoadFailed
        message="Batch credential details are unavailable. Check that the API and contract deployment are up to date."
        onRetry={onRetry}
      />
    );
  return (
    <BatchEvidenceCard
      detail={detail}
      kind={kind}
      seller={seller}
      issuerName={issuerName}
      failure={current?.failure}
      onRetry={onRetry}
      hideWhenValid={hideWhenValid}
    />
  );
}

function BatchEvidenceCard({
  detail,
  kind,
  seller,
  issuerName,
  failure,
  onRetry,
  hideWhenValid,
}: {
  detail: OrderCredentialDetail;
  kind: 'ingredient' | 'product';
  seller: boolean;
  issuerName?: string;
  failure?: string;
  onRetry: () => void;
  hideWhenValid?: boolean;
}) {
  const c =
    detail.status === 'REGISTERED' && !detail.expired && !detail.orderDead
      ? detail.credential?.claims
      : undefined;
  const valid =
    detail.status === 'REGISTERED' &&
    !!detail.verification?.verified &&
    !detail.expired &&
    !detail.orderDead &&
    !failure;
  if (valid && hideWhenValid && !detail.attachmentPending) return null;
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
                      : detail.status === 'SUSPENDED'
                        ? 'Suspended'
                        : detail.status === 'NOT_ISSUED'
                          ? 'Not registered'
                          : 'Status unavailable'
          }
          variant={valid ? 'verified' : 'pending'}
        />
      </div>
      {failure && <LoadFailed message={failure} onRetry={onRetry} />}
      {c && (
        <dl className="request-detail-facts is-rows">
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
              <dl className="request-detail-facts is-rows">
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
