import { useEffect, useRef, useState } from 'react';
import { notify, readableError } from '../../components/ui/feedback';
import { Alert, Badge, Btn, LoadFailed, Modal, TechnicalDetails } from '../workspaces/shared/ui';
import {
  getProductAccessGrant,
  getSharedProductCredential,
  revokeProductAccessGrant,
  saveProductAccessGrant,
  type ProductAccessGrantState,
} from './product-credential.api';
import {
  credentialChecks,
  PRODUCT_CLAIMS,
  productClaimLabel,
  productClaimValue,
  statusBadge,
} from './product-claims';

const CHECKS = credentialChecks('The signed details match this order and product');
const ALWAYS_SHARED = ['quantity', 'unit'];
const NO_ACCESS: Record<string, [string, string]> = {
  ACCESS_NOT_SHARED: [
    'Not shared yet',
    'The Manufacturer has not shared product details with you yet.',
  ],
  ACCESS_ENDED: ['Access ended', 'Your access has expired or the Manufacturer revoked it.'],
};
const SECTION = 'grid min-w-0 gap-[12px] border-t border-[var(--c-border)] pt-[12px]';

/** One read per opened order, again after each page reload (revision) or retry. */
function useRead<T>(read: (orderId: string) => Promise<T>, orderId: string, revision: unknown) {
  const [state, setState] = useState<{ data?: T; failure?: Error & { code?: string } }>({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    read(orderId).then(
      (data) => active && setState({ data }),
      (failure) => active && setState({ failure }),
    );
    return () => {
      active = false;
    };
  }, [read, orderId, revision, attempt]);
  return { ...state, setState, retry: () => setAttempt((value) => value + 1) };
}

/** Manufacturer: choose what the assigned carrier may see. Off-chain, so no wallet request. */
export function ProductAccessGrant({
  orderId,
  revision,
  compact = false,
}: {
  orderId: string;
  revision: unknown;
  compact?: boolean;
}) {
  const { data, failure, setState, retry } = useRead(getProductAccessGrant, orderId, revision);
  // null until the Manufacturer edits, so the saved grant (or nothing) is what shows.
  const [edited, setEdited] = useState<string[] | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; retryable: boolean }>();
  const lock = useRef(false);

  if (failure) return <LoadFailed message={failure.message} onRetry={retry} />;
  if (!data || (!data.available && !data.grant)) return null;
  const { available, grant } = data;
  const recipient = data.assignedDistributorWallet ?? grant?.distributorWallet;
  const companies = (
    revision as
      | { companies?: Array<{ wallet?: string; walletAddress?: string; companyName?: string }> }
      | undefined
  )?.companies;
  const recipientName = companies?.find(
    (company) =>
      (company.walletAddress ?? company.wallet)?.toLowerCase() === recipient?.toLowerCase(),
  )?.companyName;
  const chosen = edited ?? (grant?.active ? grant.claims : []);
  const selected = PRODUCT_CLAIMS.map(([key]) => key as string).filter(
    (key) => ALWAYS_SHARED.includes(key) || chosen.includes(key),
  );

  const run = async (action: () => Promise<ProductAccessGrantState | null>, done: string) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(undefined);
    setConfirming(false);
    try {
      const next = await action();
      if (!next) throw new Error('Carrier access is not supported by this server.');
      setState({ data: next });
      setEdited(null);
      notify(done, 'success');
    } catch (cause) {
      // The assignment only needs to be confirmed, so this one is a wait rather than a failure.
      const message = readableError(cause, 'Carrier access could not be updated.');
      const retryable = (cause as { code?: string }).code === 'ASSIGNMENT_NOT_CONFIRMED';
      notify(message, retryable ? 'info' : 'error');
      setError({ message, retryable });
      retry();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  return (
    <section aria-label="Carrier access" className={SECTION}>
      <div className="flex flex-wrap items-center gap-[8px]">
        <h4 className="m-0">Carrier access</h4>
        {!grant ? (
          <Badge label="Not shared" variant="pending" />
        ) : grant.active ? (
          <Badge label="Shared" variant="shared" />
        ) : grant.revokedAt ? (
          <Badge label="Revoked" variant="revoked" />
        ) : grant.accessUntil && grant.accessUntil * 1000 <= Date.now() ? (
          <Badge label="Expired" variant="expired" />
        ) : (
          <Badge label="Ended" variant="expired" />
        )}
      </div>
      {recipient && (
        <p>
          Manufacturer → {recipientName || 'Assigned Distributor'} ({recipient.slice(0, 6)}…
          {recipient.slice(-4)}). This shares product evidence for delivery, not the Retailer’s
          disclosure rights.
        </p>
      )}
      {grant?.accessUntil && (
        <p>Access ends {new Date(grant.accessUntil * 1000).toLocaleString()}.</p>
      )}
      {grant?.credentialExpired && (
        <Alert
          type="warning"
          message="The Product Credential has expired. Shared evidence cannot pass current verification."
        />
      )}
      {data?.model === 'batch-v1' && (
        <p>
          Quantity means the signed total batch quantity. This order?s purchased quantity is
          recorded separately.
        </p>
      )}
      {grant?.active && (
        <p>
          The carrier can currently see:{' '}
          {grant.claims
            .map((field) =>
              data?.model === 'batch-v1' && field === 'quantity'
                ? 'Total batch quantity'
                : productClaimLabel(field),
            )
            .join(', ')}
          .
        </p>
      )}
      {!!grant?.revokedAt && !grant.active && (
        <p>Access was revoked on {new Date(grant.revokedAt * 1000).toLocaleString()}.</p>
      )}
      {error && (
        <Alert
          type={error.retryable ? 'warning' : 'error'}
          announce={false}
          message={error.message}
        />
      )}
      {available && (
        <details open={compact ? undefined : true}>
          <summary className="cursor-pointer font-semibold">Manage shared fields</summary>
          <fieldset className="grid min-w-0 gap-[8px] border-0 p-0">
            <legend>
              <strong>Fields the carrier can see</strong>
            </legend>
            <p>
              Order, product, issuer and holder bindings identify the signed evidence. Quantity and
              unit stay together so the amount is unambiguous; these fields cannot be unchecked.
            </p>
            <div className="grid gap-[8px] sm:grid-cols-2 lg:grid-cols-3">
              {PRODUCT_CLAIMS.map(([key, label]) => (
                <label key={key} className="flex gap-[8px]">
                  <input
                    type="checkbox"
                    checked={selected.includes(key)}
                    disabled={ALWAYS_SHARED.includes(key) || busy}
                    onChange={(event) =>
                      setEdited(
                        event.target.checked
                          ? [...selected, key]
                          : selected.filter((entry) => entry !== key),
                      )
                    }
                  />
                  {data?.model === 'batch-v1' && key === 'quantity'
                    ? 'Total batch quantity'
                    : label}
                  {ALWAYS_SHARED.includes(key) && ' · Always shared'}
                </label>
              ))}
            </div>
          </fieldset>{' '}
          {available && (
            <Btn
              loading={busy}
              disabled={busy}
              onClick={() =>
                void run(() => saveProductAccessGrant(orderId, selected), 'Carrier access saved.')
              }
            >
              {grant?.active ? 'Update access' : 'Share with carrier'}
            </Btn>
          )}
        </details>
      )}
      <p>
        Revoking access does not revoke the Product Credential, and cannot recall data the carrier
        has already seen.
      </p>
      <div className="action-row">
        {/* An ended grant can resume if the carrier is reinstated, so it stays revocable. */}
        {grant && !grant.revokedAt && (
          <Btn variant="danger" disabled={busy} onClick={() => setConfirming(true)}>
            Revoke access
          </Btn>
        )}
      </div>
      {grant && (
        <TechnicalDetails fields={[{ label: 'Carrier wallet', value: grant.distributorWallet }]} />
      )}
      {confirming && (
        <Modal title="Revoke carrier access" onClose={() => setConfirming(false)}>
          <p>
            The carrier can no longer open these details. This cannot recall data already seen, and
            it does not revoke the Product Credential.
          </p>
          <div className="request-detail-actions action-row">
            <Btn variant="outline" onClick={() => setConfirming(false)}>
              Cancel
            </Btn>
            <Btn
              variant="danger"
              disabled={busy}
              onClick={() =>
                void run(() => revokeProductAccessGrant(orderId), 'Carrier access revoked.')
              }
            >
              Confirm revocation
            </Btn>
          </div>
        </Modal>
      )}
    </section>
  );
}

/** Assigned Distributor: read-only view of what the Manufacturer shared. */
export function SharedProductDetails({
  orderId,
  revision,
  compact = false,
}: {
  orderId: string;
  revision: unknown;
  compact?: boolean;
}) {
  const { data, failure, retry } = useRead(getSharedProductCredential, orderId, revision);
  const noAccess = NO_ACCESS[failure?.code ?? ''];
  if (failure && !noAccess) return <LoadFailed message={failure.message} onRetry={retry} />;
  if (!failure && !data) return null;
  const [label, variant] = statusBadge(data?.status ?? '');
  const verified = data?.status === 'REGISTERED' && !data.expired && data.verification.verified;
  const claims = data?.status === 'REVOKED' ? undefined : data?.claims;
  return (
    <section aria-label="Shared product details" className={SECTION}>
      <div className="flex flex-wrap items-center gap-[8px]">
        <h4 className="m-0">Shared product details</h4>
        {data && (
          <>
            <Badge label={label} variant={variant} />
            {!compact && (
              <Badge
                label={verified ? 'Verified' : 'Checks failed'}
                variant={verified ? 'verified' : 'invalid'}
              />
            )}
          </>
        )}
      </div>
      <p>
        Manufacturer-shared delivery evidence. This does not confirm stock receipt or grant access
        to the Retailer’s other disclosures.
      </p>
      {noAccess && (
        <>
          <div>
            <Badge
              label={noAccess[0]}
              variant={failure?.code === 'ACCESS_ENDED' ? 'expired' : 'pending'}
            />
          </div>
          <p>{noAccess[1]}</p>
          <div className="action-row">
            <Btn variant="outline" size="sm" onClick={retry}>
              Check again
            </Btn>
          </div>
        </>
      )}
      {data && (
        <>
          {data.expired && <Badge label="Credential expired" variant="expired" />}
          {data.validUntil && (
            <p>Credential valid until {new Date(data.validUntil * 1000).toLocaleString()}.</p>
          )}
          {data.productStatus && data.productStatus !== 'ACTIVE' && (
            <Alert type="warning" message={`Product ${data.productStatus.toLowerCase()}.`} />
          )}
          {data.productTransferable === false && (
            <Alert type="warning" message="This product cannot currently be transferred." />
          )}
          {data.model === 'batch-v1' && data.orderedQuantity && (
            <p>Order quantity: {data.orderedQuantity}</p>
          )}
          <p>
            {verified
              ? 'Signature and current credential checks passed.'
              : 'Required credential checks did not pass.'}
          </p>
          {claims && !verified && (
            <Alert type="warning" message="Do not rely on these details: not every check passed." />
          )}
          <details open={compact ? undefined : true}>
            <summary className="cursor-pointer font-semibold">View credential details</summary>
            {claims && (
              <dl className="request-detail-facts">
                {PRODUCT_CLAIMS.filter(([key]) => claims[key] !== undefined).map(([key, title]) => (
                  <div key={key}>
                    <dt>
                      {data?.model === 'batch-v1' && key === 'quantity'
                        ? 'Total batch quantity'
                        : title}
                    </dt>
                    <dd style={{ overflowWrap: 'anywhere' }}>
                      {productClaimValue(key, claims[key])}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
            {(claims?.quality !== undefined || claims?.certifications !== undefined) && (
              <p>Manufacturer-provided information; not independent quality certification.</p>
            )}
            <TechnicalDetails
              fields={[
                { label: 'Product batch ID', value: data.productBatchId },
                ...CHECKS.map(([key, label]) => ({
                  label,
                  value: data.verification.checks?.[key] ? 'Passed' : 'Failed',
                })),
              ]}
            />
          </details>
        </>
      )}
    </section>
  );
}
