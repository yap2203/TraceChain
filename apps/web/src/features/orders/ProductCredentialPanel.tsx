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
import { readable } from './product-claims';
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

const STATUS: Record<OrderCredentialDetail['status'], [string, BadgeVariant]> = {
  NOT_ISSUED: ['Not issued', 'pending'],
  PENDING: ['Registration pending', 'pending'],
  REGISTERED: ['Registered', 'active'],
  REVOKED: ['Revoked', 'revoked'],
  SUSPENDED: ['Suspended', 'suspended'],
};
const statusBadge = (status: string): [string, BadgeVariant] =>
  STATUS[status as OrderCredentialDetail['status']] ?? ['Status unavailable', 'default'];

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
const checks = (signed: string) =>
  [
    ['hashMatches', 'The stored credential matches the on-chain record'],
    ['credentialValid', 'The on-chain credential is currently valid'],
    ['signedClaimsValid', signed],
    ['orderActive', 'The order is still active'],
  ] as const;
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
    checks: checks('The signed details match this order, product and Retailer'),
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
    checks: checks('The signed details match this order, ingredient batch and Manufacturer'),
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

  useEffect(() => {
    let active = true;
    config.get(orderId).then(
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
  }, [config, orderId, revision, reload]);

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
      setError(reportError(cause, `The ${name} action failed.`));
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

  const { status } = detail;
  // A revoked credential shows its status only: no checks and no claims.
  const revoked = status === 'REVOKED';
  const verification = revoked ? null : detail.verification;
  const credential = revoked ? undefined : detail.credential;
  const [label, variant] = statusBadge(status);
  const actionable = ['NOT_ISSUED', 'PENDING', 'REGISTERED'].includes(status);
  const unregistered = status === 'NOT_ISSUED' || status === 'PENDING';
  const disabled = busy || working;
  const replaceable = status === 'REVOKED' && !!detail.replacementAvailable;
  const waiting = (actionable || replaceable) && config.awaiting(orderId, status);
  // Only a registered credential may look verified, whatever the checks say.
  const verified = status === 'REGISTERED' && !!verification?.verified;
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
      {ingredientSourceValid === false && (
        <Alert type="warning" message="This ingredient batch cannot currently be used." />
      )}
      {kind === 'ingredient' && !detail.orderDead && ['REVOKED', 'SUSPENDED'].includes(status) && (
        <Alert
          type="warning"
          message="Pickup is blocked and the goods cannot move without a valid Ingredient Credential."
        />
      )}
      {!actionable && status !== 'REVOKED' && (
        <p>No credential action is available while it has this status.</p>
      )}
      {error && <Alert type="error" announce={false} message={error} />}
      {revoked && detail.replacementBlockedReason && (
        <Alert
          type="warning"
          message={
            config.blocked[detail.replacementBlockedReason] ??
            'This credential cannot be replaced now.'
          }
        />
      )}
      {unregistered && (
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
      {seller && !waiting && unregistered && !detail.orderDead && usable && (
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
            Revocation is recorded on-chain and cannot be undone. MetaMask asks you to confirm once.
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
      {!seller && verification && (
        <div>
          {config.checks.map(([key, check]) => (
            <VerifyRow
              key={key}
              label={check}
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
            {config.claims
              .filter(([key]) => credential.claims[key] !== undefined)
              .map(([key, title]) => (
                <div key={key}>
                  <dt>{title}</dt>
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
            ...(revoked ? [] : config.technical(credential?.claims)),
          ]}
        />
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
