import { useListState, useRecordId } from '../../../../components/ui/ListNavigation';
import { PaginatedRecords } from '../../../../components/ui/PaginatedTable';
import {
  ListPageHeader,
  ListToolbar,
  ListResultCount,
  SiblingListContext,
} from '../../shared/ui/ListPage';
import { BackNavigation } from '../../../../components/ui/BackNavigation';
import { IngredientEvidenceReview } from '../../../production-flow/IngredientEvidenceReview';
import {
  CURRENT_INGREDIENT_REQUEST_CLAIMS as INGREDIENT_REQUEST_CLAIMS,
  INGREDIENT_EVIDENCE_CLAIMS,
  type IngredientRequestPolicy,
} from '@tracechain/shared';
import { IngredientRequestPolicyFields } from '../../../production-flow/IngredientRequestPolicyFields';
import { EvidenceClaimSelector } from '../../../production-flow/EvidenceClaimSelector';
import { reportError } from '../../../../components/ui/feedback';
import { useContext, useEffect, useState } from 'react';
import { LoadingIndicator } from '../../../../components/ui/LoadingIndicator';
import { FileCheck2, Plus, Search } from 'lucide-react';
import { PaginatedTable } from '../../../../components/ui/PaginatedTable';
import {
  EvidenceDecision,
  evidenceVerificationFailure,
  ingredientEvidenceStatus,
  DeadlineCell,
  EvidenceStatusSelect,
  ingredientRequestGroup,
  matchesStatusFilter,
  type EvidenceGroup,
  type EvidenceStatusFilter,
} from '../../../orders/EvidenceParts';

import {
  getEvidenceDetails,
  listEvidenceRequests,
  listRetailerEvidenceOptions,
  prepareEvidenceAcceptance,
  prepareEvidenceClose,
  prepareEvidenceRequest,
  reviewEvidence,
  verifyEvidence,
  type EvidenceReview,
  type ProductionEvidenceRequest,
  type RetailerEvidenceOption,
} from '../../../production-flow/production-flow.api';
import { getOrders, type OrderRecord } from '../../../orders/orders.api';
import {
  completePreparedWorkflow,
  WorkflowRefreshPendingError,
} from '../../../production-flow/production-flow.transaction';
import { Alert, Badge, Btn, EmptyState, Input } from '../../shared/ui';
import { chainDate, shortChainId } from '../../shared/operational-format';
import { textError, futureDateError } from '../../../validation/form-validation';

const claimOptions = INGREDIENT_REQUEST_CLAIMS;

export function RetailerEvidenceRequests({
  embedded = false,
  initialProductBatchId,
  initialIngredientBatchId,
}: {
  embedded?: boolean;
  initialProductBatchId?: string;
  initialIngredientBatchId?: string;
} = {}) {
  const [options, setOptions] = useState<RetailerEvidenceOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [requests, setRequests] = useState<ProductionEvidenceRequest[]>([]);
  const [catalogue, setCatalogue] = useState<OrderRecord[]>([]);
  const sibling = useContext(SiblingListContext);
  const [ownStatusFilter, setStatusFilter] = useListState<EvidenceStatusFilter>(
    'EvidenceRequestsPage.statusFilter',
    'all',
  );
  const [ownSearch, setSearch] = useListState('EvidenceRequestsPage.search', '');
  const statusFilter: EvidenceStatusFilter = sibling ? sibling.status : ownStatusFilter;
  const search = (sibling ? sibling.search : ownSearch).trim().toLowerCase();
  const [selected, setSelected] = useState('');
  const [reason, setReason] = useState('Retail product ingredient traceability review');
  const [dueAt, setDueAt] = useState('');
  const [policy, setPolicy] = useState<IngredientRequestPolicy>({
    policyVersion: 2,
    template: 'custom',
  });
  const [choices, setChoices] = useState<Record<string, 'none' | 'optional' | 'required'>>({
    countryOfOrigin: 'required',
    expiryDate: 'required',
  });
  const [review, setReview] = useState<EvidenceReview>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [refreshPending, setRefreshPending] = useState(false);
  // Arriving from a product link opens the request form straight away.
  const [composing, setComposing] = useState(Boolean(initialIngredientBatchId));
  const load = async () => {
    const [available, current, orders] = await Promise.all([
      listRetailerEvidenceOptions(),
      listEvidenceRequests(),
      getOrders('catalogue'),
    ]);
    setOptions(available.options);
    if (initialProductBatchId && initialIngredientBatchId) {
      const index = available.options.findIndex(
        (option) =>
          option.productBatchId.toLowerCase() === initialProductBatchId.toLowerCase() &&
          option.ingredientBatchId.toLowerCase() === initialIngredientBatchId.toLowerCase(),
      );
      if (index >= 0)
        setSelected(
          `${available.options[index].productBatchId}:${available.options[index].ingredientBatchId}`,
        );
    }
    setRequests(current.requests);
    setCatalogue(orders.catalogue);
  };
  useEffect(() => {
    void load()
      .catch((cause) => setError(message(cause)))
      .finally(() => setLoading(false));
  }, []);
  const chosen = options.find(
    (item) => `${item.productBatchId}:${item.ingredientBatchId}` === selected,
  );
  const visibleRequests = requests.filter(
    (request) =>
      matchesStatusFilter(statusFilter, retailerGroup(request)) &&
      (!search ||
        [
          request.supplierName,
          request.requestId,
          ...options
            .filter((option) => option.ingredientBatchId === request.ingredientBatchId)
            .flatMap((option) => [
              option.ingredientName,
              option.ingredientBatchReference,
              option.productName,
            ]),
        ]
          .join(' ')
          .toLowerCase()
          .includes(search)),
  );
  const requestEvidence = async () => {
    if (!chosen) return;
    const validationError =
      textError(reason, 'Reason', 500) ||
      futureDateError(dueAt, 'Response deadline') ||
      (!claimOptions.some(([name]) => ['required', 'optional'].includes(choices[name] ?? 'none'))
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
      const claims = claimOptions
        .map(([name]) => name)
        .filter((name) => (choices[name] ?? 'none') !== 'none');
      const completed = await completePreparedWorkflow(() =>
        prepareEvidenceRequest({
          batchId: chosen.ingredientBatchId,
          claims,
          requiredClaims: claims.filter((name) => choices[name] === 'required'),
          policy,
          dueAt: new Date(`${dueAt}T23:59:59`).toISOString(),
          operationId: crypto.randomUUID(),
          productBatchId: chosen.productBatchId,
          reason,
        }),
      );
      if (!completed.requestId) throw new Error('The confirmed request ID is unavailable.');
      setNotice('Request confirmed on chain and encrypted for the original Supplier.');
      setSelected('');
      await load();
    } catch (cause) {
      if (cause instanceof WorkflowRefreshPendingError) {
        setNotice(cause.message);
        setRefreshPending(true);
      } else setError(message(cause));
    } finally {
      setBusy('');
    }
  };
  const [reviewId, setReviewId] = useRecordId('requestId');
  const openReview = async (requestId: string) => {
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
  const verify = async () => {
    if (!review || busy) return;
    setBusy('verify');
    setError('');
    try {
      const result = await verifyEvidence(review.requestId);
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
  const decide = async (accepted: boolean, rejectReason = '') => {
    if (!review || busy || (accepted && review.verification.state !== 'PASSED')) return;
    if (!accepted) {
      const invalid = textError(rejectReason, 'Rejection reason', 500);
      if (invalid) {
        setError(invalid);
        return;
      }
    }
    setBusy(accepted ? 'accept' : 'reject');
    try {
      if (accepted) {
        await completePreparedWorkflow(() => prepareEvidenceAcceptance(review.requestId));
      } else
        await completePreparedWorkflow(() =>
          prepareEvidenceClose(review.requestId, { reason: rejectReason, status: 'REJECTED' }),
        );
      setNotice(
        accepted
          ? 'Recorded as satisfactory without granting manufacturing or custody rights.'
          : 'Evidence rejected.',
      );
      setReview(undefined);
      setReviewId('');
      await load();
    } catch (cause) {
      if (cause instanceof WorkflowRefreshPendingError) {
        setNotice(cause.message);
        setRefreshPending(true);
        setReview(undefined);
        setReviewId('');
      } else setError(message(cause));
    } finally {
      setBusy('');
    }
  };

  if (loading && sibling) return null;
  if (loading)
    return <LoadingIndicator page layout="table" label="Loading ingredient evidence requests…" />;
  const contextFor = (request: { ingredientBatchId: string; productBatchId?: string }) =>
    options.find(
      (option) =>
        option.ingredientBatchId.toLowerCase() === request.ingredientBatchId.toLowerCase() &&
        (!request.productBatchId ||
          option.productBatchId.toLowerCase() === request.productBatchId.toLowerCase()),
    );
  const banners = (
    <>
      {error && <Alert type="error" message={error} />}
      {notice && <Alert type="success" message={notice} />}
      {refreshPending && (
        <Btn
          size="sm"
          variant="secondary"
          onClick={() => {
            setBusy('refresh');
            setError('');
            void load()
              .then(() => {
                setRefreshPending(false);
                setNotice('The confirmed blockchain record has been refreshed.');
              })
              .catch((cause) => setError(message(cause)))
              .finally(() => setBusy(''));
          }}
        >
          {busy === 'refresh' ? 'Refreshing…' : 'Refresh records'}
        </Btn>
      )}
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
    const source = requests.find((request) => request.requestId === review.requestId);
    const context = source ? contextFor(source) : undefined;
    const status = retailerStatus(review.status);
    const ingredient =
      context?.ingredientName ??
      (review.sharedClaims.ingredientName as string | undefined) ??
      'Ingredient';
    const outcome =
      review.status === 3
        ? {
            tone: 'done' as const,
            title: 'Evidence recorded as satisfactory',
            message: 'No further action is required.',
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
          requesterRole="Retailer"
          requestFor={
            <>
              {context?.productName ?? 'Registered product'}
              <small>Ingredient: {ingredient}</small>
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
                onVerify={() => void verify()}
                onAccept={() => void decide(true)}
                onReject={(reason) => void decide(false, reason)}
              />
            )
          }
        />
      </div>
    );
  }

  const ordered = [...visibleRequests].sort(
    (a, b) => b.updatedAt - a.updatedAt || b.dueAt - a.dueAt,
  );
  return (
    <div className="information-requests-page">
      {!embedded && (
        <ListPageHeader
          title="Ingredient evidence"
          subtitle="Review evidence about ingredients in received products."
          icon={<FileCheck2 size={30} />}
          refreshDisabled={loading}
          onRefresh={() => void load()}
        />
      )}
      {banners}
      <ListToolbar
        label="Ingredient evidence filters"
        search={
          sibling ? undefined : (
            <Input
              label="Search ingredient evidence requests"
              type="search"
              icon={<Search size={16} />}
              placeholder="Search ingredient evidence…"
              value={ownSearch}
              onChange={setSearch}
            />
          )
        }
        filters={
          sibling ? undefined : (
            <EvidenceStatusSelect
              value={statusFilter}
              onChange={setStatusFilter}
              actionCount={requests.filter((request) => retailerGroup(request) === 'action').length}
            />
          )
        }
        extra={
          <Btn
            variant={composing ? 'outline' : 'primary'}
            icon={<Plus size={16} />}
            onClick={() => setComposing((open) => !open)}
          >
            {composing ? 'Close request form' : 'New evidence request'}
          </Btn>
        }
        clear={!sibling && (statusFilter !== 'all' || !!ownSearch)}
        onClear={() => {
          setStatusFilter('all');
          setSearch('');
        }}
      />
      {!sibling && (
        <ListResultCount
          count={loading ? undefined : ordered.length}
          singular="request"
          plural="requests"
        />
      )}
      {composing && (
        <section
          className="evidence-request-details evidence-request-composer"
          aria-label="New evidence request"
        >
          <h3 className="evidence-section-title">New evidence request</h3>
          <div className="evidence-request-form">
            <label className="evidence-select-field">
              Product and linked ingredient
              <select value={selected} onChange={(event) => setSelected(event.target.value)}>
                <option value="">Select a product ingredient</option>
                {options.map((option) => (
                  <option
                    key={`${option.productBatchId}:${option.ingredientBatchId}`}
                    value={`${option.productBatchId}:${option.ingredientBatchId}`}
                  >
                    {option.productName ?? `Product ${shortChainId(option.productBatchId)}`} ·{' '}
                    {option.ingredientName ??
                      `Ingredient ${shortChainId(option.ingredientBatchId)}`}{' '}
                    · {option.supplierName ?? shortChainId(option.supplier)}
                  </option>
                ))}
              </select>
            </label>
            {chosen && (
              <p className="evidence-panel__facts">
                <span>
                  Product <strong>{chosen.productName ?? 'Registered product'}</strong>
                </span>
                <span>
                  Ingredient{' '}
                  <strong>{chosen.ingredientName ?? shortChainId(chosen.ingredientBatchId)}</strong>
                </span>
                <span>
                  Supplier <strong>{chosen.supplierName ?? 'Original Supplier'}</strong>
                </span>
              </p>
            )}
            <IngredientRequestPolicyFields
              policy={policy}
              onChange={setPolicy}
              onRequirements={(required) =>
                setChoices((current) => ({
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
                claimOptions.some(([id]) => id === claim.id),
              )}
              required={claimOptions.map(([id]) => id).filter((id) => choices[id] === 'required')}
              optional={claimOptions.map(([id]) => id).filter((id) => choices[id] === 'optional')}
              onChange={(required, optional) =>
                setChoices(
                  Object.fromEntries(
                    claimOptions.map(([id]) => [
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
            <Input label="Reason" value={reason} onChange={setReason} required />
            <Input
              label="Response deadline"
              type="date"
              value={dueAt}
              onChange={setDueAt}
              required
            />
            <div className="evidence-actions">
              <span />
              <Btn
                disabled={!chosen || !dueAt || !reason.trim() || Boolean(busy)}
                onClick={() => void requestEvidence()}
              >
                {busy === 'request' ? 'Confirming…' : 'Request evidence with MetaMask'}
              </Btn>
            </div>
          </div>
        </section>
      )}
      {requests.length === 0 ? (
        sibling ? null : (
          <EmptyState
            icon={<FileCheck2 size={28} />}
            title="No ingredient evidence requests yet"
            sub="Choose New evidence request to ask a Supplier about an ingredient in a product you received."
          />
        )
      ) : error && !requests.length ? null : (
        <PaginatedRecords records={ordered} resetKey={[statusFilter, search]}>
          {(page) => (
            <>
              {!ordered.length ? (
                <EmptyState
                  icon={<FileCheck2 size={28} />}
                  title="No requests match this status"
                  sub="Choose another status to see your other requests."
                />
              ) : (
                <div className="evidence-table-card">
                  <PaginatedTable paginate={false}>
                    <table className="evidence-table" aria-label="Ingredient evidence requests">
                      <thead>
                        <tr>
                          <th scope="col">Product</th>
                          <th scope="col">Ingredient</th>
                          <th scope="col">Supplier</th>
                          <th scope="col">Deadline</th>
                          <th scope="col">Status</th>
                          <th scope="col">
                            <span className="sr-only">Action</span>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {page.map((request) => {
                          const context = contextFor(request);
                          const product = request.productBatchId
                            ? catalogueProduct(catalogue, request.productBatchId)
                            : undefined;
                          const status = retailerStatus(request.status, request.dueAt);
                          const ready = evidenceGroup(request) === 'presented';
                          return (
                            <tr
                              key={request.requestId}
                              className={ready ? 'is-actionable' : undefined}
                            >
                              <td>
                                <span className="evidence-table__stack">
                                  <strong>
                                    {context?.productName ?? product?.name ?? 'Registered product'}
                                  </strong>
                                  <small>
                                    {context?.productBatchReference ??
                                      product?.batchReference ??
                                      ''}
                                  </small>
                                </span>
                              </td>
                              <td>
                                {context?.ingredientName ?? shortChainId(request.ingredientBatchId)}
                              </td>
                              <td>{request.supplierName ?? shortChainId(request.supplier)}</td>
                              <DeadlineCell
                                dueAt={request.dueAt}
                                closed={retailerGroup(request) === 'closed'}
                              />
                              <td>
                                <Badge label={status.label} variant={status.variant} />
                              </td>
                              <td className="evidence-table__action">
                                {request.status >= 2 ? (
                                  <Btn
                                    size="xs"
                                    variant={ready ? 'primary' : 'outline'}
                                    disabled={Boolean(busy)}
                                    onClick={() => void openReview(request.requestId)}
                                  >
                                    {busy === request.requestId
                                      ? 'Loading…'
                                      : ready
                                        ? 'Review evidence'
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
function message(cause: unknown) {
  return reportError(cause, 'The evidence workflow failed.');
}

/** Retailers record a "Satisfactory" decision rather than a Manufacturer acceptance. */
function retailerStatus(status: number, dueAt?: number) {
  const base = ingredientEvidenceStatus(status, dueAt);
  return status === 3 ? { ...base, label: 'Satisfactory' } : base;
}

function catalogueProduct(catalogue: OrderRecord[], batchId: string) {
  return catalogue.find((item) =>
    item.batches?.some((id: string) => id.toLowerCase() === batchId.toLowerCase()),
  );
}

/** Ready-to-review evidence is the Retailer's action; verified evidence waits on no one. */
function retailerGroup(request: ProductionEvidenceRequest): EvidenceGroup {
  if (evidenceGroup(request) === 'presented') return 'action';
  const group = ingredientRequestGroup(request, 'sent');
  return group === 'action' ? 'open' : group;
}

function evidenceGroup(request: ProductionEvidenceRequest) {
  if (request.status === 2 && request.verification?.state !== 'PASSED') return 'presented';
  if (request.status === 3 || request.verification?.state === 'PASSED') return 'verified';
  if ([4, 5, 6].includes(request.status)) return 'unavailable';
  return 'pending';
}
