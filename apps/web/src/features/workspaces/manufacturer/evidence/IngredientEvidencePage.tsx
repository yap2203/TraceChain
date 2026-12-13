import { useListState, useRecordId } from '../../../../components/ui/ListNavigation';
import { PaginatedRecords } from '../../../../components/ui/PaginatedTable';
import { ListToolbar, ListResultCount, SiblingListContext } from '../../shared/ui/ListPage';
import { BackNavigation } from '../../../../components/ui/BackNavigation';
import { IngredientEvidenceReview } from '../../../production-flow/IngredientEvidenceReview';
import {
  CURRENT_INGREDIENT_REQUEST_CLAIMS as INGREDIENT_REQUEST_CLAIMS,
  INGREDIENT_EVIDENCE_CLAIMS,
  type IngredientRequestPolicy,
} from '@tracechain/shared';
import { IngredientRequestPolicyFields } from '../../../production-flow/IngredientRequestPolicyFields';
import { EvidenceClaimSelector } from '../../../production-flow/EvidenceClaimSelector';
import { authRequestScope } from '../../../auth/auth-request-scope';
import { reportError } from '../../../../components/ui/feedback';
import { useContext, useEffect, useState } from 'react';
import { LoadingIndicator } from '../../../../components/ui/LoadingIndicator';
import { Inbox, Search } from 'lucide-react';
import { PaginatedTable } from '../../../../components/ui/PaginatedTable';
import {
  EvidenceDecision,
  evidenceVerificationFailure,
  ingredientEvidenceStatus,
  DeadlineCell,
  EvidenceStatusSelect,
  ingredientRequestGroup,
  matchesStatusFilter,
  type EvidenceStatusFilter,
} from '../../../orders/EvidenceParts';
import { catalogueItem, loadCatalogue, useOverviewSource } from '../../shared/overview-data';

import {
  getEvidenceDetails,
  listEvidenceRequests,
  listProductionIngredients,
  prepareEvidenceAcceptance,
  prepareEvidenceClose,
  prepareEvidenceRequest,
  reviewEvidence,
  verifyEvidence,
  type EvidenceReview,
  type EvidenceDetails,
  type ProductionEvidenceRequest,
  type ProductionIngredient,
} from '../../../production-flow/production-flow.api';
import { completePreparedWorkflow } from '../../../production-flow/production-flow.transaction';
import { Alert, Badge, Btn, EmptyState, Input } from '../../shared/ui';
import { chainDate, shortChainId } from '../../shared/operational-format';
import { textError, futureDateError } from '../../../validation/form-validation';
import {
  EVIDENCE_PENDING_MESSAGE,
  readChangedEvidence,
  withChangedEvidence,
} from './changed-evidence';

const selectableClaims = INGREDIENT_REQUEST_CLAIMS;

// Switching Evidence exchange filters remounts this list; keep the last records on screen while it
// refreshes. Keyed by wallet session and view so nothing crosses accounts or requests.
let lastLoaded:
  | { key: string; ingredients: ProductionIngredient[]; requests: ProductionEvidenceRequest[] }
  | undefined;
const cacheKey = (hideComposer: boolean, requestId?: string) =>
  `${authRequestScope()}:${hideComposer}:${requestId ?? ''}`;

export function IngredientEvidence({
  onNav: _onNav,
  hideComposer = false,
  requestId,
  initialBatchId,
}: {
  onNav: (target: string) => void;
  hideComposer?: boolean;
  requestId?: string;
  initialBatchId?: string;
}) {
  const cached = () =>
    lastLoaded?.key === cacheKey(hideComposer, requestId) ? lastLoaded : undefined;
  const [ingredients, setIngredients] = useState<ProductionIngredient[]>(
    () => cached()?.ingredients ?? [],
  );
  const [loading, setLoading] = useState(() => !cached());
  const shownRows = (rows: ProductionEvidenceRequest[]) =>
    withChangedEvidence(rows, true).filter((row) => !requestId || row.requestId === requestId);
  const [requests, setRequests] = useState<ProductionEvidenceRequest[]>(() => {
    const rows = cached()?.requests;
    return rows ? shownRows(rows) : [];
  });
  const [batchId, setBatchId] = useState(initialBatchId ?? '');
  const [reason, setReason] = useState('Product ingredient traceability verification');
  const [dueAt, setDueAt] = useState('');
  const [policy, setPolicy] = useState<IngredientRequestPolicy>({
    policyVersion: 2,
    template: 'custom',
  });
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [verified, setVerified] = useState<Record<string, string>>({});
  const [review, setReview] = useState<EvidenceReview>();
  const sibling = useContext(SiblingListContext);
  const [ownStatusFilter, setStatusFilter] = useListState<EvidenceStatusFilter>(
    'IngredientEvidencePage.statusFilter',
    'all',
  );
  const [ownSearch, setSearch] = useListState('IngredientEvidencePage.search', '');
  const parentOwns = !!sibling?.parentToolbar;
  const statusFilter: EvidenceStatusFilter = sibling ? sibling.status : ownStatusFilter;
  const searchText = sibling ? sibling.search : ownSearch;
  const changeSearch = sibling?.setSearch ?? setSearch;
  const changeStatus = sibling?.setStatus ?? setStatusFilter;
  const search = searchText.trim().toLowerCase();
  const [details, setDetails] =
    useState<Pick<EvidenceDetails, 'batchId' | 'reason' | 'claims' | 'requiredClaims'>>();
  useEffect(() => {
    let active = true;
    setDetails(undefined);
    if (hideComposer && requestId)
      void getEvidenceDetails(requestId)
        .then((result) => {
          if (active)
            setDetails({
              batchId: result.batchId,
              reason: result.reason,
              claims: result.claims,
              requiredClaims: result.requiredClaims,
            });
        })
        .catch((cause) => {
          if (active) setError(reportError(cause, 'Request details are unavailable.'));
        });
    return () => {
      active = false;
    };
  }, [hideComposer, requestId]);
  // Display only: ingredient names for batch IDs.
  const catalogue = useOverviewSource(loadCatalogue, 'Ingredient names could not be loaded.');
  const [claimChoices, setClaimChoices] = useState<
    Record<string, 'required' | 'optional' | 'none'>
  >({
    countryOfOrigin: 'required',
    productionDate: 'optional',
    expiryDate: 'required',
  });

  const load = async () => {
    const scope = authRequestScope();
    const [ingredientResult, requestResult] = await Promise.all([
      hideComposer ? Promise.resolve({ batches: [] }) : listProductionIngredients(),
      listEvidenceRequests(),
    ]);
    if (scope !== authRequestScope()) return;
    const shown = shownRows(requestResult.requests);
    setIngredients(ingredientResult.batches);
    setRequests(shown);
    lastLoaded = {
      key: cacheKey(hideComposer, requestId),
      ingredients: ingredientResult.batches,
      requests: shown,
    };
  };
  useEffect(() => {
    void load()
      .catch((cause) => setError(reportError(cause, 'Could not load evidence records.')))
      .finally(() => setLoading(false));
  }, [hideComposer, requestId]);

  /** Re-reads only the changed request; the rest of the list is already on screen. */
  const showChanged = async (row: ProductionEvidenceRequest) => {
    if (await readChangedEvidence(row)) setRequests(shownRows);
    else setNotice(EVIDENCE_PENDING_MESSAGE);
  };

  const requestEvidence = async () => {
    const validationError = !ingredients.some((item) => item.batchId === batchId && !item.accepted)
      ? 'Select an available ingredient batch.'
      : textError(reason, 'Reason', 500) ||
        futureDateError(dueAt, 'Response deadline') ||
        (!selectableClaims.some(([name]) =>
          ['required', 'optional'].includes(claimChoices[name] ?? 'none'),
        )
          ? 'Select at least one requested claim.'
          : '');
    if (validationError) {
      setError(validationError);
      return;
    }
    setBusy('request');
    setError('');
    setNotice('');
    try {
      const operationId = crypto.randomUUID();
      const claims = selectableClaims
        .map(([name]) => name)
        .filter((name) => (claimChoices[name] ?? 'none') !== 'none');
      const requiredClaims = claims.filter((name) => claimChoices[name] === 'required');
      const completed = await completePreparedWorkflow(() =>
        prepareEvidenceRequest({
          batchId,
          claims,
          requiredClaims,
          policy,
          dueAt: new Date(`${dueAt}T23:59:59`).toISOString(),
          operationId,
          reason,
        }),
      );
      if (!completed.requestId) throw new Error('The confirmed request ID is unavailable.');
      try {
        setNotice('The request is confirmed on chain and its encrypted DIDComm message was sent.');
      } catch (deliveryError) {
        setNotice('The request is confirmed on chain.');
        setError(reportError(deliveryError, 'Encrypted DIDComm delivery is pending.'));
      }
      setBatchId('');
      const ingredient = ingredients.find((item) => item.batchId === batchId)!;
      await showChanged({
        accepted: false,
        dueAt: 0,
        ingredientBatchId: batchId,
        presentationExpiresAt: 0,
        requestId: completed.requestId,
        requester: completed.actorWallet,
        status: 0,
        supplier: ingredient.supplier,
        supplierName: ingredient.supplierName,
        updatedAt: 0,
      });
    } catch (cause) {
      setError(reportError(cause, 'The request failed.'));
    } finally {
      setBusy('');
    }
  };

  const verify = async (requestId: string) => {
    if (!review || busy) return;
    setBusy('verify');
    setError('');
    try {
      const result = await verifyEvidence(requestId);
      setVerified((current) => ({ ...current, [requestId]: result.verifiedAt }));
      setReview({
        ...review,
        verification: {
          state: 'PASSED',
          verifiedAt: result.verifiedAt,
          checks: result.checks.map((check) => check.code),
        },
      });
    } catch (cause) {
      setReview({ ...review, verification: evidenceVerificationFailure(cause) });
    } finally {
      setBusy('');
    }
  };
  const accept = async (requestId: string) => {
    if (review?.verification.state !== 'PASSED' || busy) return;
    setBusy('accept');
    setError('');
    setNotice('');
    try {
      await completePreparedWorkflow(() => prepareEvidenceAcceptance(requestId));
      setNotice('Evidence accepted.');
      setReview(undefined);
      setReviewId('');
      const row = requests.find((entry) => entry.requestId === requestId);
      if (row) await showChanged(row);
      // Behind: acceptance also marks the ingredient batch. Rows stay as shown if it fails.
      void load().catch(() => undefined);
    } catch (cause) {
      setError(reportError(cause, 'Evidence acceptance failed.'));
    } finally {
      setBusy('');
    }
  };

  const [reviewId, setReviewId] = useRecordId('requestId');
  const view = async (requestId: string) => {
    setReviewId(requestId);
  };
  useEffect(() => {
    let active = true;
    if (!reviewId) {
      setReview(undefined);
      return;
    }
    setBusy(reviewId);
    setError('');
    void reviewEvidence(reviewId)
      .then(
        (value) => {
          if (active) setReview(value);
        },
        (cause) => {
          if (active) setError(reportError(cause, 'Could not load received evidence.'));
        },
      )
      .finally(() => {
        if (active) setBusy('');
      });
    return () => {
      active = false;
      setBusy((current) => (current === reviewId ? '' : current));
    };
  }, [reviewId]);

  const reject = async (rejectReason: string) => {
    if (!review) return;
    const invalid = textError(rejectReason, 'Rejection reason', 500);
    if (invalid) {
      setError(invalid);
      return;
    }
    setBusy('reject');
    setError('');
    try {
      await completePreparedWorkflow(() =>
        prepareEvidenceClose(review.requestId, { reason: rejectReason, status: 'REJECTED' }),
      );
      setNotice('The received evidence was rejected on chain.');
      setReview(undefined);
      setReviewId('');
      const row = requests.find((entry) => entry.requestId === review.requestId);
      if (row) await showChanged(row);
    } catch (cause) {
      setError(reportError(cause, 'Evidence rejection failed.'));
    } finally {
      setBusy('');
    }
  };

  if (loading && parentOwns) return null;
  if (loading)
    return <LoadingIndicator page layout="table" label="Loading ingredient evidence requests…" />;
  const nameFor = (id?: string) => (id ? catalogueItem(catalogue.data, id) : undefined);
  const banners = (
    <>
      {catalogue.error && (
        <div className="action-row">
          <Alert type="warning" message="Ingredient names could not be loaded." />
          <Btn variant="outline" size="sm" onClick={() => catalogue.reload()}>
            Retry ingredient names
          </Btn>
        </div>
      )}
      {error && <Alert type="error" message={error} />}
      {notice && <Alert type="success" message={notice} />}
    </>
  );

  if (reviewId && !review)
    return (
      <section>
        <BackNavigation
          onClick={() => {
            setReviewId('');
            setError('');
          }}
        >
          Back to evidence requests
        </BackNavigation>
        <h2>Evidence details</h2>
        {error ? (
          <Alert type="error" message={error} />
        ) : (
          <LoadingIndicator embedded layout="detail" label="Loading evidence" />
        )}
      </section>
    );
  if (review) {
    const item = nameFor(review.batchId);
    const ingredient =
      (review.sharedClaims.ingredientName as string | undefined) ?? item?.name ?? 'Ingredient';
    const status = ingredientEvidenceStatus(review.status);
    const outcome =
      review.status === 3
        ? {
            tone: 'done' as const,
            title: 'Evidence accepted',
            message: 'You accepted this evidence. No further action is required.',
          }
        : review.status !== 2
          ? {
              tone: 'closed' as const,
              title: `Request ${status.label.toLowerCase()}`,
              message: 'This request is closed. No further action is possible.',
            }
          : {
              tone: 'action' as const,
              title: 'Evidence shared',
              message:
                'Review the shared information and verification results before accepting or rejecting.',
            };
    return (
      <div className="information-requests-page is-detail">
        <BackNavigation
          onClick={() => {
            setReviewId('');
            setReview(undefined);
          }}
        >
          Back to evidence requests
        </BackNavigation>
        {banners}
        <IngredientEvidenceReview
          review={review}
          ingredient={ingredient}
          requesterRole="Manufacturer"
          requestFor={
            <>
              {ingredient}
              <small>
                {review.disclosure === 'SELECTIVE_SD_JWT'
                  ? 'Selective disclosure'
                  : 'Full disclosure: the whole ingredient credential was shared'}
              </small>
            </>
          }
          status={status}
          outcome={outcome}
          actions={
            review.status === 2 && (
              <EvidenceDecision
                busy={busy}
                recipient="the Supplier"
                verification={review.verification}
                onVerify={() => void verify(review.requestId)}
                onAccept={() => void accept(review.requestId)}
                onReject={(reason) => void reject(reason)}
              />
            )
          }
        />
      </div>
    );
  }

  const ordered = requests
    .filter((request) => matchesStatusFilter(statusFilter, ingredientRequestGroup(request, 'sent')))
    .filter(
      (request) =>
        !search ||
        [request.supplierName, request.requestId, nameFor(request.ingredientBatchId)?.name]
          .join(' ')
          .toLowerCase()
          .includes(search),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt || b.dueAt - a.dueAt);
  return (
    <div className="information-requests-page">
      {banners}
      {hideComposer && details && (
        <section className="evidence-request-details" aria-label="Request details">
          <dl>
            <div>
              <dt>Ingredient</dt>
              <dd>{nameFor(details.batchId)?.name ?? shortChainId(details.batchId)}</dd>
            </div>
            <div className="is-wide">
              <dt>Purpose</dt>
              <dd>Reason: {details.reason}</dd>
            </div>
            <div className="is-wide">
              <dt>Fields requested</dt>
              <dd>
                <span>Necessary claims: {details.requiredClaims.join(', ') || 'None'}</span>
                <span>
                  Optional claims:{' '}
                  {details.claims
                    .filter((claim) => !details.requiredClaims.includes(claim))
                    .join(', ') || 'None'}
                </span>
              </dd>
            </div>
          </dl>
        </section>
      )}
      {!hideComposer && (
        <section className="evidence-request-details" aria-label="Request ingredient evidence">
          <h3 className="evidence-section-title">Request ingredient evidence</h3>
          <div className="evidence-request-form">
            <label className="evidence-select-field">
              Ingredient batch
              <select value={batchId} onChange={(event) => setBatchId(event.target.value)}>
                <option value="">Select a Supplier batch</option>
                {ingredients
                  .filter((item) => !item.accepted)
                  .map((item) => (
                    <option key={item.batchId} value={item.batchId}>
                      {nameFor(item.batchId)?.name ?? shortChainId(item.batchId)} ·{' '}
                      {item.supplierName ?? 'Verified Supplier'} · {item.availableQuantity}{' '}
                      {item.unit} available
                    </option>
                  ))}
              </select>
            </label>
            <Input label="Reason" maxLength={500} value={reason} onChange={setReason} required />
            <Input
              label="Response deadline"
              type="date"
              error={dueAt ? futureDateError(dueAt, 'Response deadline') : undefined}
              value={dueAt}
              onChange={setDueAt}
              required
            />
            <IngredientRequestPolicyFields
              policy={policy}
              onChange={setPolicy}
              onRequirements={(required) =>
                setClaimChoices((current) => ({
                  ...current,
                  ...Object.fromEntries(
                    INGREDIENT_REQUEST_CLAIMS.map(([key]) => [
                      key,
                      required.includes(key) ? ('required' as const) : ('none' as const),
                    ]),
                  ),
                }))
              }
            />
            <EvidenceClaimSelector
              catalogue={INGREDIENT_EVIDENCE_CLAIMS.filter((claim) =>
                selectableClaims.some(([id]) => id === claim.id),
              )}
              required={selectableClaims
                .map(([id]) => id)
                .filter((id) => claimChoices[id] === 'required')}
              optional={selectableClaims
                .map(([id]) => id)
                .filter((id) => claimChoices[id] === 'optional')}
              onChange={(required, optional) =>
                setClaimChoices(
                  Object.fromEntries(
                    selectableClaims.map(([id]) => [
                      id,
                      required.includes(id)
                        ? 'required'
                        : optional.includes(id)
                          ? 'optional'
                          : 'none',
                    ]),
                  ),
                )
              }
            />
            <div className="evidence-actions">
              <Btn
                disabled={
                  !batchId ||
                  !reason.trim() ||
                  !dueAt ||
                  !Object.values(claimChoices).some((value) => value !== 'none') ||
                  Boolean(busy)
                }
                loading={busy === 'request'}
                onClick={() => void requestEvidence()}
              >
                {busy === 'request' ? 'Confirming…' : 'Request evidence with MetaMask'}
              </Btn>
            </div>
          </div>
        </section>
      )}
      {!parentOwns && (
        <ListToolbar
          label="Ingredient evidence filters"
          search={
            parentOwns ? undefined : (
              <Input
                label="Search evidence requests"
                type="search"
                icon={<Search size={16} />}
                placeholder="Search evidence requests…"
                value={searchText}
                onChange={changeSearch}
              />
            )
          }
          filters={
            <EvidenceStatusSelect
              value={statusFilter}
              onChange={changeStatus}
              actionCount={
                requests.filter((request) => ingredientRequestGroup(request, 'sent') === 'action')
                  .length
              }
            />
          }
          clear={statusFilter !== 'all' || !!searchText}
          onClear={() => {
            changeStatus('all');
            changeSearch('');
          }}
        />
      )}
      {!parentOwns && (
        <ListResultCount count={ordered.length} singular="request" plural="requests" />
      )}
      {(!error || requests.length > 0) && !(parentOwns && !requests.length) && (
        <PaginatedRecords records={ordered} resetKey={[statusFilter, search]}>
          {(page) => (
            <>
              {ordered.length === 0 ? (
                <EmptyState
                  icon={<Inbox size={30} />}
                  title={
                    requests.length
                      ? 'No requests match these filters'
                      : 'No ingredient evidence requests'
                  }
                  sub="Open a Supplier ingredient and choose Request evidence to ask for its certifications or origin."
                />
              ) : (
                <div className="evidence-table-card">
                  <PaginatedTable paginate={false}>
                    <table className="evidence-table" aria-label="Ingredient evidence requests">
                      <thead>
                        <tr>
                          <th scope="col">Requested from</th>
                          <th scope="col">Ingredient</th>
                          <th scope="col">Deadline</th>
                          <th scope="col">Status</th>
                          <th scope="col">
                            <span className="sr-only">Action</span>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {page.map((request) => {
                          const status = ingredientEvidenceStatus(request.status, request.dueAt);
                          const item = nameFor(request.ingredientBatchId);
                          return (
                            <tr
                              key={request.requestId}
                              className={request.status === 2 ? 'is-actionable' : undefined}
                              // Like the Supplier's list, the whole row opens the evidence once there is any.
                              onClick={
                                request.status >= 2 && !busy
                                  ? () => void view(request.requestId)
                                  : undefined
                              }
                            >
                              <td>
                                <strong>{request.supplierName ?? 'Verified Supplier'}</strong>
                              </td>
                              <td>
                                <span className="evidence-table__stack">
                                  {catalogue.loading && !item ? (
                                    <LoadingIndicator
                                      embedded
                                      layout="value"
                                      label="Loading ingredient name"
                                    />
                                  ) : (
                                    <strong>
                                      {item?.name ??
                                        (catalogue.error
                                          ? 'Ingredient name unavailable'
                                          : 'Ingredient batch')}
                                    </strong>
                                  )}
                                  <small>
                                    {item?.batchReference
                                      ? `Batch ${item.batchReference}`
                                      : request.ingredientBatchId
                                        ? shortChainId(request.ingredientBatchId)
                                        : ''}
                                  </small>
                                </span>
                              </td>
                              <DeadlineCell
                                dueAt={request.dueAt}
                                closed={ingredientRequestGroup(request, 'sent') === 'closed'}
                              />
                              <td>
                                <Badge label={status.label} variant={status.variant} />
                              </td>
                              <td className="evidence-table__action">
                                {request.status >= 2 ? (
                                  <Btn
                                    size="xs"
                                    variant={request.status === 2 ? 'primary' : 'outline'}
                                    loading={busy === `view:${request.requestId}`}
                                    disabled={Boolean(busy)}
                                    onClick={(event) => {
                                      event?.stopPropagation();
                                      void view(request.requestId);
                                    }}
                                  >
                                    {busy === `view:${request.requestId}`
                                      ? 'Loading…'
                                      : 'View evidence'}
                                  </Btn>
                                ) : (
                                  <small>Waiting for Supplier</small>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </PaginatedTable>
                </div>
              )}
            </>
          )}
        </PaginatedRecords>
      )}
    </div>
  );
}
