import { useEffect, useRef, useState } from 'react';
import { reportError } from '../../components/ui/feedback';
import {
  Alert,
  Badge,
  Btn,
  LoadFailed,
  Modal,
  TechnicalDetails,
  VerifyRow,
} from '../workspaces/shared/ui';
import type { BadgeVariant } from '../workspaces/shared/ui/Badge';
import {
  awaitingConfirmation,
  getProductCredential,
  registerProductCredential,
  revokeProductCredential,
  type ProductCredentialDetail,
} from './product-credential.api';

const STATUS: Record<ProductCredentialDetail['status'], [string, BadgeVariant]> = {
  NOT_ISSUED: ['Not issued', 'pending'],
  PENDING: ['Registration pending', 'pending'],
  REGISTERED: ['Registered', 'active'],
  REVOKED: ['Revoked', 'revoked'],
  SUSPENDED: ['Suspended', 'suspended'],
};
const statusBadge = (status: string): [string, BadgeVariant] =>
  STATUS[status as ProductCredentialDetail['status']] ?? ['Status unavailable', 'default'];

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
const CHECKS = [
  ['hashMatches', 'The stored credential matches the on-chain record'],
  ['credentialValid', 'The on-chain credential is currently valid'],
  ['signedClaimsValid', 'The signed details match this order, product and Retailer'],
  ['orderActive', 'The order is still active'],
] as const;
const CLAIMS = [
  ['productName', 'Product'],
  ['batchReference', 'Batch reference'],
  ['quantity', 'Quantity'],
  ['manufacturingDate', 'Manufactured'],
  ['expiryDate', 'Expires'],
  ['productionLocationName', 'Production location'],
  ['category', 'Category'],
  ['quality', 'Quality'],
  ['certifications', 'Certifications'],
] as const;

const readable = (value: unknown): string =>
  Array.isArray(value)
    ? value.map(readable).join('; ')
    : value && typeof value === 'object'
      ? Object.entries(value)
          .map(([key, entry]) => `${key}: ${readable(entry)}`)
          .join(', ')
      : String(value);

function claimValue(key: string, claims: Record<string, unknown>) {
  if (key === 'quantity') return `${claims.quantity} ${claims.unit ?? ''}`;
  if (key === 'manufacturingDate' || key === 'expiryDate')
    return new Date(String(claims[key])).toLocaleDateString();
  return readable(claims[key]);
}

/** Order detail only: it reads the credential once per opened order and after each change. */
export function ProductCredentialPanel({
  orderId,
  actor,
  seller,
  revision,
  busy,
}: {
  orderId: string;
  actor: string;
  seller: boolean;
  /** Changes when the page has reloaded the order. */
  revision: unknown;
  busy: boolean;
}) {
  const [loaded, setLoaded] = useState<{
    orderId: string;
    detail?: ProductCredentialDetail;
    failure?: string;
  }>();
  const [reload, setReload] = useState(0);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const lock = useRef(false);

  useEffect(() => {
    let active = true;
    getProductCredential(orderId).then(
      (detail) => active && setLoaded({ orderId, detail }),
      (cause: Error) =>
        active &&
        setLoaded((current) => ({
          ...(current?.orderId === orderId ? current : { orderId }),
          failure: cause.message,
        })),
    );
    return () => {
      active = false;
    };
  }, [orderId, revision, reload]);

  const run = async (action: typeof registerProductCredential) => {
    if (lock.current) return;
    lock.current = true;
    setWorking(true);
    setError('');
    setConfirmRevoke(false);
    try {
      await action(orderId, actor);
    } catch (cause) {
      setError(reportError(cause, 'The Product Credential action failed.'));
    } finally {
      lock.current = false;
      setWorking(false);
      setReload((value) => value + 1);
    }
  };

  const current = loaded?.orderId === orderId ? loaded : undefined;
  const detail = current?.detail;
  // Older deployments have nothing to show or do.
  if (detail && !detail.supported) return null;
  if (!detail)
    return current?.failure ? (
      <LoadFailed message={current.failure} onRetry={() => setReload((value) => value + 1)} />
    ) : null;

  const { status, verification, credential } = detail;
  const [label, variant] = statusBadge(status);
  const actionable = ['NOT_ISSUED', 'PENDING', 'REGISTERED'].includes(status);
  const unregistered = status === 'NOT_ISSUED' || status === 'PENDING';
  const disabled = busy || working;
  const replaceable = status === 'REVOKED' && !!detail.replacementAvailable;
  const waiting = (actionable || replaceable) && awaitingConfirmation(orderId, status);
  // Only a registered credential may look verified, whatever the checks say.
  const verified = status === 'REGISTERED' && !!verification?.verified;
  const { productStatus, productTransferable } = detail;
  const [productLabel, productVariant] = PRODUCT_STATUS[productStatus ?? ''] ?? [
    'Product status unavailable',
    'default',
  ];

  return (
    <section
      aria-label="Product Credential"
      className="grid min-w-0 gap-[12px] rounded-lg border border-[var(--c-border)] p-[16px]"
    >
      <div className="flex flex-wrap items-center gap-[8px]">
        <h3 className="m-0">Product Credential</h3>
        <Badge label={label} variant={variant} />
        {verification && (
          <Badge
            label={verified ? 'Verified' : 'Checks failed'}
            variant={verified ? 'verified' : 'invalid'}
          />
        )}
      </div>
      {current?.failure && <Alert type="warning" message={current.failure} />}
      {/* Product state is separate from the credential's own verification. */}
      {productStatus && (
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
      {!actionable && status !== 'REVOKED' && (
        <p>No credential action is available while it has this status.</p>
      )}
      {error && <Alert type="error" announce={false} message={error} />}
      {unregistered && (
        <p>
          {detail.orderDead
            ? 'This order is cancelled or expired, so no credential can be registered.'
            : seller
              ? 'Approval is recorded. Register the credential with MetaMask before this order can be dispatched.'
              : 'Waiting for the Manufacturer to register the credential. Dispatch cannot start before then.'}
        </p>
      )}
      {seller && waiting && (
        <>
          <Alert
            type="info"
            message="Your transaction is confirmed but not shown here yet. Wait, then refresh; do not sign it again."
          />
          <div className="action-row">
            <Btn variant="outline" onClick={() => setReload((value) => value + 1)}>
              Refresh status
            </Btn>
          </div>
        </>
      )}
      {seller && !waiting && unregistered && !detail.orderDead && productTransferable !== false && (
        <div className="action-row">
          <Btn
            loading={working}
            disabled={disabled}
            onClick={() => void run(registerProductCredential)}
          >
            {status === 'PENDING' || error ? 'Retry registration' : 'Register Product Credential'}
          </Btn>
        </div>
      )}
      {seller && replaceable && !waiting && !detail.orderDead && productTransferable !== false && (
        <>
          <p>
            The credential was revoked. Issue a new one with MetaMask so this order can proceed.
          </p>
          <div className="action-row">
            <Btn
              loading={working}
              disabled={disabled}
              onClick={() => void run(registerProductCredential)}
            >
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
                ? 'This order is cancelled or expired. Revoke its Product Credential.'
                : 'This order is cancelled or expired. The Manufacturer still has to revoke its credential.'
            }
          />
          {seller && !waiting && (
            <div className="action-row">
              <Btn variant="danger" disabled={disabled} onClick={() => setConfirmRevoke(true)}>
                Revoke Product Credential
              </Btn>
            </div>
          )}
        </>
      )}
      {confirmRevoke && (
        <Modal title="Revoke Product Credential" onClose={() => setConfirmRevoke(false)}>
          <p>
            Revocation is recorded on-chain and cannot be undone. MetaMask asks you to confirm once.
          </p>
          <div className="request-detail-actions action-row">
            <Btn variant="outline" onClick={() => setConfirmRevoke(false)}>
              Cancel
            </Btn>
            <Btn
              variant="danger"
              disabled={disabled}
              onClick={() => void run(revokeProductCredential)}
            >
              Revoke with MetaMask
            </Btn>
          </div>
        </Modal>
      )}
      {!seller && verification && (
        <div>
          {CHECKS.map(([key, text]) => (
            <VerifyRow
              key={key}
              label={text}
              result={verification.checks[key] ? 'Passed' : 'Failed'}
              variant={verification.checks[key] ? 'valid' : 'invalid'}
            />
          ))}
        </div>
      )}
      {!seller && credential && (
        <>
          {!verified && (
            <Alert
              type="warning"
              message="Do not rely on the details below: not every check passed."
            />
          )}
          <dl className="request-detail-facts">
            {CLAIMS.filter(([key]) => credential.claims[key] !== undefined).map(([key, name]) => (
              <div key={key}>
                <dt>{name}</dt>
                <dd style={{ overflowWrap: 'anywhere' }}>{claimValue(key, credential.claims)}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
      {detail.credentialId && (
        <TechnicalDetails
          fields={[
            { label: 'Credential ID', value: detail.credentialId },
            { label: 'Issuer DID', value: String(credential?.claims.iss ?? '') },
            {
              label: 'Product batch ID',
              value: String(credential?.claims.productBatchId ?? ''),
            },
            {
              label: 'Manufacturer wallet',
              value: String(credential?.claims.manufacturerWallet ?? ''),
            },
            {
              label: 'Holder wallet',
              value: (credential?.claims.cnf as { wallet?: string } | undefined)?.wallet ?? '',
            },
            {
              label: 'Ingredient batch IDs',
              value: readable(credential?.claims.ingredientBatchIds ?? ''),
            },
          ]}
        />
      )}
    </section>
  );
}
