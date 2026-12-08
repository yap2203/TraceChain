import { useCallback, useEffect, useRef, useState } from 'react';
import { reportError } from '../../components/ui/feedback';
import { LoadingIndicator } from '../../components/ui/LoadingIndicator';
import {
  completePreparedWorkflow,
  submitProductionTransaction,
} from '../production-flow/production-flow.transaction';
import {
  createWalletPresentation,
  createOrderBatchPresentation,
} from '../production-flow/wallet-presentation';
import {
  Alert,
  Badge,
  Btn,
  Input,
  LoadFailed,
  Modal,
  SelectField,
  TechnicalDetails,
  VerifyRow,
} from '../workspaces/shared/ui';
import { EvidenceDecision, EvidenceNextStep } from './EvidenceParts';
import { getOrders } from './orders.api';
import { PRODUCT_CLAIMS, productClaimLabel, productClaimValue } from './product-claims';
import {
  createProductPresentationRequest,
  declineProductPresentation,
  getProductPresentationMaterial,
  getProductPresentationRequest,
  presentProductFields,
  rejectProductPresentation,
  verifyProductPresentation,
  type ProductPresentationCredential,
  type ProductPresentationRequest,
  type ProductPresentationVerification,
} from './product-credential.api';

const CHECKS: Record<string, string> = {
  signedClaimsValid: 'The signed fields and the Retailer signature are valid',
  credentialCurrent: 'This is the current credential for the order',
  matchesRegisteredCopy: 'It matches the credential registered on-chain',
  credentialValid: 'The on-chain credential is currently valid',
  orderActive: 'The order is still active',
  disclosureMatchesRequest: 'The shared fields match what was requested',
};
const ALWAYS_SHARED =
  'Order ID, product batch ID, Manufacturer wallet and holder wallet are always shared. Public blockchain data can be linked from them, so withholding a field does not hide what is already public on-chain.';

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const when = (seconds: number) => new Date(seconds * 1000).toLocaleString();
const past = (seconds: number) => seconds * 1000 <= Date.now();

function useAction(onDone: () => unknown) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const lock = useRef(false);
  const run = async (key: string, action: () => Promise<unknown>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(key);
    setError('');
    try {
      await action();
      await onDone();
    } catch (cause) {
      setError(reportError(cause, 'The product field request could not be updated.'));
    } finally {
      lock.current = false;
      setBusy('');
    }
  };
  return { busy, error, run };
}

function Values({
  claims,
  keys,
  batch = false,
}: {
  claims: Record<string, unknown>;
  keys: string[];
  batch?: boolean;
}) {
  return (
    <dl className="request-detail-facts is-rows">
      {keys.map((key) => (
        <div key={key}>
          <dt>{batch && key === 'quantity' ? 'Total batch quantity' : productClaimLabel(key)}</dt>
          <dd>{claims[key] === undefined ? 'Not shared' : productClaimValue(key, claims[key])}</dd>
        </div>
      ))}
    </dl>
  );
}

export function ProductPresentationDetail({
  requestId,
  actor,
  onChanged,
  company,
  revision,
}: {
  requestId: string;
  actor: string;
  onChanged: () => unknown;
  /** The counterparty's name, when the inbox row is known. */
  company?: string;
  /** Changes when the page has reloaded its rows. */
  revision?: unknown;
}) {
  const [request, setRequest] = useState<ProductPresentationRequest>();
  const [failure, setFailure] = useState('');
  const load = useCallback(async () => {
    setFailure('');
    try {
      setRequest(await getProductPresentationRequest(requestId));
    } catch (cause) {
      setFailure(reportError(cause, 'This product field request could not be loaded.'));
    }
  }, [requestId]);
  useEffect(() => {
    void load();
  }, [load, revision]);
  const changed = async () => {
    await load();
    await onChanged();
  };
  if (failure) return <LoadFailed message={failure} onRetry={() => void load()} />;
  if (!request) return <LoadingIndicator page layout="detail" label="Loading request…" />;
  const Side = same(actor, request.presenterWallet) ? HolderShare : RequesterReview;
  return (
    <div className="evidence-panel">
      {!company && (
        <div className="action-row">
          <Btn variant="outline" size="sm" onClick={() => void changed()}>
            Refresh request
          </Btn>
        </div>
      )}
      <Side request={request} actor={actor} company={company} onChanged={changed} />
      <TechnicalDetails
        fields={[
          { label: 'Request ID', value: request.requestId },
          { label: 'Product batch ID', value: request.productBatchId },
          { label: 'Requester wallet', value: request.requesterWallet },
          { label: 'Holder wallet', value: request.presenterWallet },
        ]}
      />
    </div>
  );
}

type SideProps = {
  request: ProductPresentationRequest;
  actor: string;
  company?: string;
  onChanged: () => unknown;
};

function HolderShare({ request, actor, company, onChanged }: SideProps) {
  const open = request.status === 'REQUESTED' && !past(request.expiresAt);
  const [credentials, setCredentials] = useState<ProductPresentationCredential[]>();
  const [failure, setFailure] = useState('');
  const [skipped, setSkipped] = useState<Array<{ orderId: string }>>([]);
  const [attempt, setAttempt] = useState(0);
  const [orderId, setOrderId] = useState('');
  const [chosen, setChosen] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [sent, setSent] = useState(false);
  const { busy, error, run } = useAction(onChanged);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setFailure('');
    getProductPresentationMaterial(request.requestId).then(
      (result) => {
        if (!active) return;
        setCredentials(result.credentials);
        setSkipped(result.skippedCredentials ?? []);
      },
      (cause: Error) => active && setFailure(cause.message),
    );
    return () => {
      active = false;
    };
  }, [open, request.requestId, attempt]);

  if (!open)
    return (
      <EvidenceNextStep
        tone={request.status === 'VERIFIED' ? 'done' : 'closed'}
        message={
          {
            REQUESTED: 'The deadline has passed. Nothing can be shared.',
            PRESENTED: past(request.expiresAt)
              ? 'The deadline has passed. The requester can no longer read the fields.'
              : `You shared the fields. Waiting for the requester. Their access ends at ${when(request.expiresAt)}.`,
            VERIFIED: `The requester accepted the fields. Their access ${past(request.expiresAt) ? 'ended' : 'ends'} at ${when(request.expiresAt)}.`,
            DECLINED: 'You declined this request.',
            REJECTED: 'The requester rejected the shared fields and can no longer read them.',
            EXPIRED: 'This request expired. The requester cannot read any fields.',
          }[request.status]
        }
      />
    );

  const credential = credentials?.find((entry) => entry.orderId === orderId) ?? credentials?.[0];
  const has = (key: string) => credential?.claims[key] !== undefined;
  const missing = credential ? request.requiredClaims.filter((key) => !has(key)) : [];
  const selected = [
    ...request.requiredClaims,
    ...request.optionalClaims.filter((key) => chosen.includes(key) && has(key)),
  ];

  const share = () =>
    run('share', async () => {
      setConfirming(false);
      // Fresh signing context: the server only accepts a recently issued one.
      const fresh = (await getProductPresentationMaterial(request.requestId)).credentials.find(
        (entry) =>
          entry.credentialId === credential!.credentialId && entry.orderId === credential!.orderId,
      );
      if (!fresh) throw new Error('This credential is no longer available. Refresh the request.');
      const signed =
        fresh.model === 'batch-v1'
          ? await createOrderBatchPresentation(
              fresh.sdJwt,
              selected,
              fresh.walletContext,
              fresh.orderId,
            )
          : await createWalletPresentation(fresh.sdJwt, selected, fresh.walletContext);
      try {
        // The second call confirms the same signed presentation; never sign again between them.
        await completePreparedWorkflow(async () => ({
          ...(await presentProductFields(request.requestId, signed)),
          actorWallet: actor,
        }));
      } catch (cause) {
        if ((cause as { confirmationSucceeded?: boolean }).confirmationSucceeded) setSent(true);
        throw cause;
      }
      setSent(true);
    });
  const decline = () =>
    run('decline', async () => {
      const { transaction } = await declineProductPresentation(request.requestId);
      await submitProductionTransaction(transaction, actor);
      setSent(true);
    });

  return (
    <>
      {error && <Alert type="error" message={error} />}
      <dl className="request-detail-facts">
        <div>
          <dt>Requested by</dt>
          <dd>
            {company ??
              `${request.requesterWallet.slice(0, 6)}…${request.requesterWallet.slice(-4)}`}
          </dd>
        </div>
        <div>
          <dt>Purpose</dt>
          <dd>{request.purpose}</dd>
        </div>
      </dl>
      <Alert type="info" message={ALWAYS_SHARED} />
      <p>
        Access ends at {when(request.expiresAt)}; previously downloaded information cannot be
        recalled.
      </p>
      <p>
        Required fields satisfy this request and cannot be unchecked. Choose optional fields, or
        decline the request.
      </p>
      {sent ? (
        <EvidenceNextStep message="Your transaction was sent. Refresh the request; do not sign again." />
      ) : (
        <>
          {failure && (
            <LoadFailed message={failure} onRetry={() => setAttempt((value) => value + 1)} />
          )}
          {!failure && !credentials && (
            <LoadingIndicator page layout="detail" label="Loading your credentials…" />
          )}
          {skipped.length > 0 && (
            <Alert
              type="warning"
              message={`Unavailable credentials that could not be read, for order: ${skipped.map((entry) => `${entry.orderId.slice(0, 10)}…`).join(', ')}`}
            />
          )}
          {skipped.length > 0 && (
            <div className="action-row">
              <Btn variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>
                Retry reading credentials
              </Btn>
            </div>
          )}
          {credentials && !credential && !skipped.length && (
            <Alert
              type="warning"
              message="You hold no valid Product Credential for this batch. You can decline the request."
            />
          )}
          {credentials && credentials.length > 1 && (
            <SelectField
              label="Credential to share from"
              value={credential!.orderId}
              onChange={(value) => {
                setOrderId(value);
                setChosen([]);
              }}
              options={credentials.map((entry) => ({
                value: entry.orderId,
                label: `Order ${entry.orderId.slice(0, 10)}…${entry.orderId.slice(-6)}`,
              }))}
            />
          )}
          {credential && (
            <fieldset className="grid gap-[8px] min-w-0 border-0 p-0">
              <legend>
                <strong>Fields requested</strong>
              </legend>
              <dl className="request-detail-facts">
                {[...request.requiredClaims, ...request.optionalClaims].map((key) => (
                  <div key={key}>
                    <dt>
                      <label className="flex gap-[8px]">
                        <input
                          type="checkbox"
                          checked={selected.includes(key) && has(key)}
                          disabled={request.requiredClaims.includes(key) || !has(key) || !!busy}
                          onChange={(event) =>
                            setChosen((current) =>
                              event.target.checked
                                ? [...current, key]
                                : current.filter((entry) => entry !== key),
                            )
                          }
                        />
                        {credential.model === 'batch-v1' && key === 'quantity'
                          ? 'Total batch quantity'
                          : productClaimLabel(key)}{' '}
                        · {request.requiredClaims.includes(key) ? 'Required' : 'Optional'}
                      </label>
                    </dt>
                    <dd>
                      {has(key)
                        ? productClaimValue(key, credential.claims[key])
                        : 'Not in this credential'}
                    </dd>
                  </div>
                ))}
              </dl>
            </fieldset>
          )}
          {missing.length > 0 && (
            <Alert
              type="warning"
              message={`This credential lacks required fields: ${missing.map(productClaimLabel).join(', ')}. It cannot be shared.`}
            />
          )}
          <div className="action-row">
            <Btn
              variant="outline"
              loading={busy === 'decline'}
              disabled={!!busy}
              onClick={() => void decline()}
            >
              Decline request
            </Btn>
            {credential && (
              <Btn
                loading={busy === 'share'}
                disabled={!!busy || missing.length > 0}
                onClick={() => setConfirming(true)}
              >
                Review and share
              </Btn>
            )}
          </div>
        </>
      )}
      {confirming && credential && (
        <Modal title="Confirm shared fields" onClose={() => setConfirming(false)}>
          <Values
            claims={credential.claims}
            keys={selected}
            batch={credential.model === 'batch-v1'}
          />
          {credential.model === 'batch-v1' && (
            <p>
              You are authorizing access through your order, not taking custody of the issuer&apos;s
              credential. Batch quantity is not your purchased quantity.
            </p>
          )}
          <p>{ALWAYS_SHARED}</p>
          <p>
            The requester's access ends at {when(request.expiresAt)}. MetaMask asks twice: once to
            sign, once to record.
          </p>
          <div className="request-detail-actions action-row">
            <Btn variant="outline" onClick={() => setConfirming(false)}>
              Cancel
            </Btn>
            <Btn disabled={!!busy} onClick={() => void share()}>
              Share with MetaMask
            </Btn>
          </div>
        </Modal>
      )}
    </>
  );
}

function RequesterReview({ request, actor, onChanged }: SideProps) {
  const [result, setResult] = useState<ProductPresentationVerification>();
  const { busy, error, run } = useAction(onChanged);
  const ended = past(request.expiresAt);
  const readableNow = !ended && (request.status === 'PRESENTED' || request.status === 'VERIFIED');
  // Never show values after rejection or the deadline, even if an earlier check returned them.
  const shown = readableNow ? result : undefined;
  // Checking changes nothing on-chain, so it does not reload the request.
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState('');
  const verify = async () => {
    setChecking(true);
    setCheckError('');
    try {
      setResult(await verifyProductPresentation(request.requestId));
    } catch (cause) {
      setResult(undefined);
      setCheckError(reportError(cause, 'The shared fields could not be verified.'));
    } finally {
      setChecking(false);
    }
  };
  const decide = (key: string, prepare: () => Promise<ProductPresentationVerification>) =>
    run(key, async () => {
      const { transaction } = await prepare();
      if (!transaction) throw new Error('Verify the shared fields again before deciding.');
      await submitProductionTransaction(transaction, actor);
      setResult(undefined);
    });
  const message =
    request.status === 'DECLINED'
      ? 'The Retailer declined. No fields were shared.'
      : request.status === 'REJECTED'
        ? 'You rejected the shared fields. Their values are no longer available to you.'
        : ended || request.status === 'EXPIRED'
          ? `${request.status === 'VERIFIED' ? 'You accepted the fields. ' : ''}The request deadline has passed, so the values are no longer available to you.`
          : request.status === 'REQUESTED'
            ? `Waiting for the Retailer. Anything shared is readable only until ${when(request.expiresAt)}.`
            : request.status === 'VERIFIED'
              ? `You accepted these fields. Your access ends at ${when(request.expiresAt)}.`
              : `The Retailer shared fields. Verify them, then accept or reject. Your access ends at ${when(request.expiresAt)}.`;
  return (
    <>
      {(error || checkError) && <Alert type="error" message={error || checkError} />}
      <EvidenceNextStep
        tone={request.status === 'VERIFIED' ? 'done' : readableNow ? 'default' : 'closed'}
        message={message}
      >
        {readableNow && request.status === 'PRESENTED' && (
          <EvidenceDecision
            busy={checking ? 'verify' : busy}
            recipient="the Retailer"
            reasonMaxLength={200}
            verification={
              shown
                ? { state: shown.verified && shown.transaction ? 'PASSED' : 'FAILED' }
                : undefined
            }
            onVerify={() => void verify()}
            onAccept={() => void decide('accept', async () => shown!)}
            onReject={(reason) =>
              void decide('reject', async () => ({
                ...shown!,
                ...(await rejectProductPresentation(request.requestId, reason)),
              }))
            }
          />
        )}
        {readableNow && request.status === 'VERIFIED' && (
          <div className="action-row">
            <Btn variant="outline" loading={checking} onClick={() => void verify()}>
              Show shared values
            </Btn>
          </div>
        )}
      </EvidenceNextStep>
      {shown && (
        <>
          <div>
            <Badge
              label={shown.verified ? 'Verified' : 'Checks failed'}
              variant={shown.verified ? 'verified' : 'invalid'}
            />
          </div>
          <div>
            {Object.entries(CHECKS).map(([key, text]) => (
              <VerifyRow
                key={key}
                label={text}
                result={shown.checks[key] ? 'Passed' : 'Failed'}
                variant={shown.checks[key] ? 'valid' : 'invalid'}
              />
            ))}
          </div>
          {shown.productStatus && shown.productStatus !== 'ACTIVE' && (
            <Alert type="warning" message="This product is not active." />
          )}
          {shown.productTransferable === false && (
            <Alert type="warning" message="This product cannot currently be transferred." />
          )}
          {shown.verified && !shown.claims && (
            <Alert
              type="info"
              message={
                shown.status === 'REJECTED'
                  ? 'The fields are hidden because you rejected them.'
                  : 'The fields are hidden because the request deadline has passed.'
              }
            />
          )}
          {shown.verified && shown.claims && (
            <Values
              claims={shown.claims}
              batch={shown.model === 'batch-v1'}
              keys={[...request.requiredClaims, ...request.optionalClaims]}
            />
          )}
        </>
      )}
    </>
  );
}

export function ProductRequestForm({
  actor,
  onCreated,
}: {
  actor: string;
  onCreated: (requestId: string) => void;
}) {
  const [manufacturers, setManufacturers] = useState<Array<{ value: string; label: string }>>();
  const [manufacturer, setManufacturer] = useState('');
  const [batch, setBatch] = useState('');
  const [purpose, setPurpose] = useState('');
  const [deadline, setDeadline] = useState('');
  const [choice, setChoice] = useState<Record<string, string>>({});
  const created = useRef('');
  const { busy, error, run } = useAction(() => onCreated(created.current));
  useEffect(() => {
    let active = true;
    getOrders().then(
      (state) =>
        active &&
        setManufacturers(
          (state.companies ?? [])
            .filter(
              (company) => /^manufacturer$/i.test(company.role) && !same(company.wallet, actor),
            )
            .map((company) => ({ value: company.wallet, label: company.companyName })),
        ),
      // The wallet can still be typed; the server checks that it is an active Manufacturer.
      () => active && setManufacturers([]),
    );
    return () => {
      active = false;
    };
  }, [actor]);
  const pick = (kind: string) =>
    PRODUCT_CLAIMS.filter(([key]) => choice[key] === kind).map(([key]) => key as string);
  const required = pick('required');
  const optional = pick('optional');
  const expiresAt = deadline ? Math.floor(Date.parse(deadline) / 1000) : undefined;
  const deadlineError =
    expiresAt !== undefined && (past(expiresAt) || !past(expiresAt - 7 * 86_400))
      ? 'Choose a time within the next seven days.'
      : undefined;
  const batchError =
    batch && !/^0x[0-9a-fA-F]{64}$/.test(batch.trim())
      ? 'Enter the 66-character product batch ID starting with 0x.'
      : undefined;
  const ready =
    /^0x[0-9a-fA-F]{40}$/.test(manufacturer.trim()) &&
    !!batch &&
    !batchError &&
    !deadlineError &&
    required.length + optional.length > 0;
  const submit = () =>
    run('create', async () => {
      const result = await createProductPresentationRequest({
        presenterWallet: manufacturer.trim(),
        productBatchId: batch.trim(),
        requiredClaims: required,
        optionalClaims: optional,
        ...(purpose.trim() ? { purpose: purpose.trim() } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      });
      await submitProductionTransaction(result.transaction, actor);
      created.current = result.requestId;
    });
  return (
    <div className="evidence-panel">
      <h2>Request product fields</h2>
      {error && <Alert type="error" message={error} />}
      <div className="workspace-form-grid">
        {manufacturers?.length ? (
          <SelectField
            label="Manufacturer"
            required
            value={manufacturer}
            onChange={setManufacturer}
            options={[{ value: '', label: 'Select a Manufacturer' }, ...manufacturers]}
          />
        ) : (
          <Input
            label="Manufacturer wallet"
            required
            mono
            value={manufacturer}
            onChange={setManufacturer}
            hint={
              manufacturers
                ? 'Enter the wallet of an active Manufacturer.'
                : 'Loading Manufacturers…'
            }
          />
        )}
        <Input
          label="Product batch ID"
          required
          mono
          value={batch}
          onChange={setBatch}
          error={batchError}
        />
        <Input label="Purpose (optional)" value={purpose} onChange={setPurpose} maxLength={200} />
        <Input
          label="Deadline (optional)"
          type="datetime-local"
          value={deadline}
          onChange={setDeadline}
          error={deadlineError}
          hint="Default 24 hours, at most 7 days. Your access to shared values ends at this time."
        />
      </div>
      <fieldset className="grid gap-[8px] min-w-0 border-0 p-0">
        <legend>
          <strong>Fields to request (choose at least one)</strong>
        </legend>
        <div className="workspace-form-grid">
          {PRODUCT_CLAIMS.map(([key, name]) => (
            <SelectField
              key={key}
              label={name}
              value={choice[key] ?? ''}
              onChange={(value) => setChoice((current) => ({ ...current, [key]: value }))}
              options={[
                { value: '', label: 'Not requested' },
                { value: 'required', label: 'Required' },
                { value: 'optional', label: 'Optional' },
              ]}
            />
          ))}
        </div>
      </fieldset>
      <p>MetaMask asks you to confirm once to record the request.</p>
      <div className="action-row">
        <Btn loading={busy === 'create'} disabled={!ready || !!busy} onClick={() => void submit()}>
          {busy ? 'Requesting…' : 'Request with MetaMask'}
        </Btn>
      </div>
    </div>
  );
}
