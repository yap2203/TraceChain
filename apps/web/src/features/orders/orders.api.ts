import { markMediaReplaced } from './catalogue-media-version';
import { confirmedWrites, trackPageRefresh } from '../blockchain/transaction-progress';
import {
  beginNavigationData,
  observeNavigationData,
  invalidateNavigationActions,
} from '../workspaces/action-counts';
import { apiErrorMessage } from '../../components/ui/feedback';
import { authRequestScope } from '../auth/auth-request-scope';
import {
  deduplicatedRead,
  invalidateReadCache,
  noteWrite,
  forcedRefresh,
  refreshAfterWrite,
} from '../workspaces/shared/read-cache';
import type {
  AttachedCompanyCredentialView as SharedAttachedCompanyCredentialView,
  CredentialPanelData,
  CredentialPanelItem,
  CredentialVpKind,
  CredentialVpRequestView,
  CredentialVpResourceType,
  CredentialVpStatus,
  WalletProofContext,
} from '@tracechain/shared';
import type { OperationalProductBatch, PreparedTransaction } from '../blockchain/blockchain.api';
import {
  submitProductionTransaction,
  completePreparedWorkflow,
  WorkflowRefreshPendingError,
} from '../production-flow/production-flow.transaction';
import { beginWorkflowProgress } from '../blockchain/transaction-progress';
import { gatedFetch, pendingMinBlock } from '../blockchain/min-block';
export type OrderRecord = Record<string, any>;
export interface SupplierStock {
  batchId: string;
  unit: string;
  availableQuantity: string;
  pendingQuantity: string;
  approvedQuantity: string;
  outstandingQuantity: string;
  remainingAfterRequests: string | null;
  shortfall: string | null;
  requestCount: number;
}
export interface OrdersState {
  readModel?: { updatedAt: string; stale: boolean; refreshing: boolean; refreshFailed: boolean };
  pagination?: { page: number; pageSize: number; total: number; counts: Record<string, number> };
  productDeliverySupported?: boolean;
  fulfilmentSupported?: boolean;
  warehouseSupported?: boolean;
  shipmentReviewSupported?: boolean;
  logistics?: {
    warehouses: OrderRecord[];
    positions: OrderRecord[];
    shipments: OrderRecord[];
    productStock: OrderRecord[];
    productPositions?: OrderRecord[];
  };
  companies?: Array<{ wallet: string; companyName: string; role: string; logoPath?: string }>;
  ingredientDeliverySupported?: boolean;
  chainId?: number;
  ordersAddress?: string;
  distributors?: Array<{ wallet: string; companyName: string; logoPath?: string }>;
  supplierStock?: SupplierStock[];
  listingBatches?: Array<{ batchId: string; unit: string; eligible: boolean; reason: string }>;
  actor: string;
  role: string;
  catalogue: OrderRecord[];
  orders: OrderRecord[];
  shipments: OrderRecord[];
  locations: OrderRecord[];
}
const base = (import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
export interface CatalogueImageUpload {
  data: string;
  fileName: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
}
async function request<T>(
  path: string,
  body?: unknown,
  method = body ? 'POST' : 'GET',
  signal?: AbortSignal,
): Promise<T> {
  const countScope = authRequestScope();
  if (method !== 'GET') {
    invalidateReadCache(countScope);
    noteWrite(countScope);
  }
  const execute = async () => {
    if (method === 'GET') beginNavigationData(path, countScope);
    // Only reads that accept `refresh`: the VP claim-availability checks and every POST validate strictly.
    const live =
      method === 'GET' &&
      (/^\/(custody-offers|information-requests|credential-panel)(\/|\?|$)/.test(path) ||
        /^\/credential-vp(\?|$)/.test(path) ||
        /^\/(profile|branding\/me)(\?|$)/.test(path));
    const response = await gatedFetch(
      base + '/api/orders' + (live ? refreshAfterWrite(countScope, path) : path),
      {
        credentials: 'include',
        signal,
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      },
      countScope,
    ).catch((cause) => {
      observeNavigationData(path, undefined, countScope, true);
      throw cause;
    });
    if (!response.ok) {
      observeNavigationData(path, undefined, countScope, true);
      const error = await response.json().catch(() => ({}));
      throw Object.assign(
        new Error(apiErrorMessage(error.error?.message, 'The order service is unavailable.')),
        { status: response.status, code: error.error?.code },
      );
    }
    const result = await response.json().catch((cause) => {
      observeNavigationData(path, undefined, countScope, true);
      throw cause;
    });
    if (method === 'GET') observeNavigationData(path, result, countScope);
    else if (path === '/custody-offers' || /\/custody-offers\/[^/]+\/action$/.test(path))
      invalidateNavigationActions(countScope);
    return result as T;
  };
  if (method !== 'GET' || signal) return execute();
  return deduplicatedRead<T>(countScope, `orders:${path}`, execute);
}
const ordersRequests = new Map<string, Promise<OrdersState>>();
export interface OrderListOptions {
  orderId?: string;
  shipmentId?: string;
  page?: number;
  pageSize?: number;
  direction?: 'all' | 'sent' | 'received';
  search?: string;
  status?: string;
  sort?: 'newest' | 'oldest' | 'deadline' | 'updated';
  /** `true` re-reads live; `'sync'` waits for the event index, then reads only what changed. */
  refresh?: boolean | 'sync';
}
const freshViews = new Map<string, number>();
let locationRevision = 0;
export function invalidateOrderCaches() {
  locationRevision += 1;
  freshViews.clear();
  ordersRequests.clear();
  // Credential material and public traceability results do not change with an order action.
  invalidateReadCache(undefined, ['product-traceability:']);
}
export function invalidateLocationCaches() {
  invalidateOrderCaches();
}
export interface ConfirmedOrder {
  actor: string;
  chainId: number;
  ordersAddress: string;
  order: OrderRecord;
}
export const getConfirmedOrder = (
  orderId: string,
  transactionHash?: string,
  signal?: AbortSignal,
) =>
  request<ConfirmedOrder>(
    `/confirmed/${encodeURIComponent(orderId)}${transactionHash ? `?transactionHash=${encodeURIComponent(transactionHash)}` : ''}`,
    undefined,
    'GET',
    signal,
  );
export const getOrders = (
  scope?:
    | 'supplier-inventory'
    | 'order-list'
    | 'order-detail'
    | 'shipment-detail'
    | 'shipment-workspace'
    | 'custody-inventory'
    | 'catalogue'
    | 'browse',
  options: OrderListOptions = {},
): Promise<OrdersState> => {
  const query = new URLSearchParams(scope ? { scope } : {});
  for (const [key, value] of Object.entries(options))
    if (value !== undefined && key !== 'refresh') query.set(key, String(value));
  const scopeKey = authRequestScope();
  const locationsAtStart = locationRevision;
  // Saved server records lag a confirmed transaction, so each view reads fresh once after one.
  // Paging, search and filters share a view: the server rebuilds all of them together.
  const view = `${scopeKey}:${scope ?? ''}:${options.orderId ?? options.shipmentId ?? ''}`;
  const writes = confirmedWrites();
  const outdated = (freshViews.get(view) ?? 0) < writes;
  // A forced read right after a confirmed write uses `sync`: the confirmed events already invalidate what they
  // touch, so only a manual refresh (nothing newer to see) pays for rebuilding every record.
  if (options.refresh || outdated)
    query.set('refresh', options.refresh === true && !outdated ? '1' : 'sync');
  const path = query.size ? `?${query}` : '';
  // A request started before the latest transaction is never reused.
  const key = `${scopeKey}:${writes}:${pendingMinBlock(scopeKey) ?? ''}:${locationsAtStart}:${path}`;
  const existing = ordersRequests.get(key);
  if (existing) return existing;
  const pending = request<OrdersState>(path, undefined, 'GET', AbortSignal.timeout(60_000)).then(
    (result) => {
      if (scopeKey !== authRequestScope())
        throw new Error('The wallet session changed. Reload your requests.');
      if (locationsAtStart !== locationRevision)
        return getOrders(scope, { ...options, refresh: true });
      freshViews.set(view, writes);
      return result;
    },
  );
  if (writes) trackPageRefresh(pending);
  ordersRequests.set(key, pending);
  const clear = () => {
    if (ordersRequests.get(key) === pending) ordersRequests.delete(key);
  };
  void pending.then(clear, clear);
  return pending;
};
/** The `supplier-inventory` scope narrowed to one batch. A signal skips the short read cache. */
export const getSupplierInventoryBatch = (batchId: string, signal: AbortSignal) =>
  request<OrdersState>(
    `/supplier-inventory/${encodeURIComponent(batchId)}`,
    undefined,
    'GET',
    signal,
  );
export const getProductBatch = (batchId: string, signal: AbortSignal) =>
  request<{ actorWallet: string; productBatch: OperationalProductBatch }>(
    `/product-batches/${encodeURIComponent(batchId)}`,
    undefined,
    'GET',
    signal,
  );
export interface CompanyLocation {
  location: string;
  contentHash: string;
  registeredLabel: string;
  address?: string;
  label: string;
  warehouse: boolean;
  detailsUnavailable?: boolean;
}
export interface CompanyProfile {
  chainId?: number;
  contractAddress?: string;
  wallet: string;
  role: string;
  initialLocationName?: string;
  initialLocationAddress?: string;
  locations: CompanyLocation[];
}
export const getCompanyProfile = () => request<CompanyProfile>('/profile');
export interface ConfirmedCompanyLocation {
  wallet: string;
  chainId: number;
  contractAddress: string;
  location: CompanyLocation;
}
export const getConfirmedCompanyLocation = (
  location: string,
  transactionHash?: string,
  warehouseTransaction?: string,
  signal?: AbortSignal,
) => {
  const query = new URLSearchParams();
  if (transactionHash) query.set('transactionHash', transactionHash);
  if (warehouseTransaction) query.set('warehouseTransaction', warehouseTransaction);
  return request<ConfirmedCompanyLocation>(
    `/profile/locations/${encodeURIComponent(location)}?${query}`,
    undefined,
    'GET',
    signal,
  );
};
/** One stock record's credential panel; `refresh` is added after a write, past the saved view. */
export const getCustodyPositionCredentialPanel = (positionId: string) =>
  request<{ positionId: string; credentialPanel: CredentialPanelData }>(
    `/credential-panel/custody-position/${encodeURIComponent(positionId)}`,
    undefined,
    'GET',
    AbortSignal.timeout(60_000),
  );
export interface ProductPresentationRecord {
  batchId: string;
  description?: string;
  category?: string;
  price?: string;
  currency?: string;
  presentationHash: string;
  imagePath?: string;
}
/** One product's presentation and image, read from the chain now. */
export const getProductPresentation = (batchId: string) =>
  request<ProductPresentationRecord>(
    `/catalogue/products/${encodeURIComponent(batchId)}`,
    undefined,
    'GET',
    AbortSignal.timeout(30_000),
  );
export const updateLocationLabel = async (
  location: string,
  expectedHash: string,
  label: string,
  address?: string,
) => {
  const result = await completePreparedWorkflow(() =>
    request<MediaUpdateResult & { location: string; label: string; address?: string }>(
      `/profile/locations/${encodeURIComponent(location)}`,
      { expectedHash, label, ...(address !== undefined ? { address } : {}) },
      'PATCH',
    ),
  );
  invalidateLocationCaches();
  return result;
};
export interface CustodyOffer {
  offerId: string;
  kind: 1 | 2;
  batchId: string;
  quantity: string;
  unit: string;
  sender: string;
  distributor: string;
  senderName: string;
  distributorName: string;
  itemName: string;
  fromLocation: string;
  toLocation: string;
  fromLocationName?: string;
  fromLocationAddress?: string;
  toLocationName?: string;
  toLocationAddress?: string;
  expiresAt: number;
  status:
    | 'REQUESTED'
    | 'ACCEPTED'
    | 'SCHEDULED'
    | 'REJECTED'
    | 'CANCELLED'
    | 'DISPATCHED'
    | 'RECEIVED'
    | 'EXPIRED';
  pickupAt?: number;
  /** Pickup vehicle and expected warehouse arrival, arranged by the Distributor with the pickup. */
  vehicle?: string;
  expectedAt?: number;
  shipmentId?: string;
  needsShipmentLink?: boolean;
  /** Shipment ID the handoff will record; lets the label be printed before pickup. */
  plannedShipmentId?: string;
  createdAt?: string;
  credentialPanel?: CredentialPanelData;
  companyCredentials?: AttachedCompanyCredentialView[];
}
export interface UnavailableCustodyOffer {
  offerId: string;
  code: string;
  reason: string;
}
export const getCustodyOffers = (options?: {
  page?: number;
  pageSize?: number;
  tab?: 'current' | 'history';
  refresh?: boolean;
}) => {
  const params = new URLSearchParams();
  if (options?.tab) params.set('tab', options.tab);
  if (options?.page !== undefined) params.set('page', String(options.page));
  if (options?.pageSize !== undefined) params.set('pageSize', String(options.pageSize));
  if (options?.refresh) params.set('refresh', forcedRefresh(authRequestScope()));
  const query = params.toString();
  return request<{
    offers: CustodyOffer[];
    unavailableOffers?: UnavailableCustodyOffer[];
    pagination?: {
      page: number;
      pageSize: number;
      total: number;
      counts?: { current: number; history: number };
    };
  }>(query ? `/custody-offers?${query}` : '/custody-offers');
};
export const getCustodyOffer = (offerId: string, options?: { refresh?: boolean }) =>
  request<{ offer: CustodyOffer }>(
    `/custody-offers/${encodeURIComponent(offerId)}${options?.refresh ? '?refresh=1' : ''}`,
  );
export const createCustodyOffer = (input: Record<string, unknown>) =>
  request<{ offer: CustodyOffer; transaction?: PreparedTransaction }>('/custody-offers', input);
export const actCustodyOffer = (
  offerId: string,
  input: {
    action: 'accept' | 'reject' | 'schedule' | 'cancel';
    pickupAt?: number;
    vehicle?: string;
    expectedAt?: number;
    distributorCredentialId?: string;
  },
) =>
  request<{ offer: CustodyOffer; transaction?: PreparedTransaction }>(
    `/custody-offers/${encodeURIComponent(offerId)}/action`,
    input,
  );
// The sender only confirms: the Distributor arranged vehicle and arrival, the server records the time.
export const prepareCustodyOffer = (offerId: string, signal?: AbortSignal) =>
  request<{ transaction: PreparedTransaction; resultId: string; offerId: string }>(
    `/custody-offers/${encodeURIComponent(offerId)}/prepare`,
    {},
    'POST',
    signal,
  );
export const linkCustodyOfferShipment = (offerId: string, shipmentId?: string) =>
  request<{
    offerId: string;
    shipmentId?: string;
    linked: boolean;
    transaction?: PreparedTransaction;
  }>(
    `/custody-offers/${encodeURIComponent(offerId)}/link-shipment`,
    shipmentId ? { shipmentId } : {},
    'POST',
  );
export interface CompanyProofRequestRow {
  sharedReference?: boolean;
  requestId: string;
  referenceId: string;
  context: 'delivery' | 'order' | 'ingredient' | 'custody' | 'product' | 'unavailable' | 'retry';
  productBatchId?: string;
  direction: 'sent' | 'received';
  company: string;
  counterpartyWallet?: string;
  counterpartyRole?: string;
  /** Item and quantity for custody-offer requests. */
  subject?: string;
  requiredClaims?: string[];
  optionalClaims?: string[];
  verifiedAt?: string;
  purpose: string;
  requestedFieldsCount?: number;
  requiredFieldsCount?: number;
  requestedAt?: string | number;
  expiresAt: number;
  status: string;
}
export const getInformationRequests = (options?: { refresh?: boolean }) =>
  request<{
    requests: CompanyProofRequestRow[];
    actor?: string;
    unavailableCount?: number;
    retryableCount?: number;
  }>(
    options?.refresh
      ? `/information-requests?refresh=${forcedRefresh(authRequestScope())}`
      : '/information-requests',
  );
export const prepareOrder = (input: Record<string, unknown>) =>
  request<{
    resultId: string;
    transaction: PreparedTransaction;
    /** Present when an approval asked for the delivery release to batch with it. */
  }>('/prepare', input);
export const orderIdentity = (orderId: string, input: Record<string, unknown>) =>
  request<any>(`/${orderId}/identity`, input);
export const deliveryIdentity = (orderId: string, input: Record<string, unknown>) =>
  request<any>(`/${orderId}/delivery/identity`, input);
export const getRecall = (batchId: string) => request<OrderRecord>(`/recall/${batchId}`);
export const prepareOrderEvidence = (orderId: string, input: Record<string, unknown>) =>
  request<any>(`/${orderId}/evidence/prepare`, input);
export const uploadIngredientCatalogueImage = async (
  batchId: string,
  image: CatalogueImageUpload,
) => {
  const upload = () =>
    request<MediaUpdateResult & { image: { path: string } }>(
      `/catalogue/ingredients/${batchId}/image`,
      image,
    );
  let result = await upload();
  if (result.transaction) {
    await submitProductionTransaction(result.transaction, result.actorWallet);
    result = await upload();
  }
  if (result.state && result.state !== 'COMPLETE')
    throw new Error('The ingredient image transaction was not confirmed.');
  markMediaReplaced(result.image.path);
  return result;
};
export const uploadProductCatalogueImage = async (batchId: string, image: CatalogueImageUpload) => {
  const upload = () =>
    request<MediaUpdateResult & { image: { path: string } }>(
      `/catalogue/products/${batchId}/image`,
      image,
    );
  let result = await upload();
  // An identical image needs no transaction and leaves the record's hash as it was.
  const transacted = Boolean(result.transaction);
  if (result.transaction) {
    await submitProductionTransaction(result.transaction, result.actorWallet);
    result = await upload();
  }
  if (result.state && result.state !== 'COMPLETE')
    throw new Error('The product image transaction was not confirmed.');
  markMediaReplaced(result.image.path);
  return { ...result, transacted };
};
export const saveProductPresentation = async (
  batchId: string,
  input: {
    expectedHash: string;
    description: string;
    category: string;
    price: string;
    currency: string;
  },
) => {
  const update = () =>
    request<MediaUpdateResult>(`/catalogue/products/${batchId}/presentation`, input);
  let result = await update();
  const transacted = Boolean(result.transaction);
  if (result.transaction) {
    await submitProductionTransaction(result.transaction, result.actorWallet);
    result = await update();
  }
  if (result.state !== 'COMPLETE')
    throw new Error('The product presentation confirmation is pending. Refresh before retrying.');
  return { transacted };
};
export const uploadCompanyLogo = async (wallet: string, image: CatalogueImageUpload) => {
  const upload = () =>
    request<MediaUpdateResult & { branding: { logoPath: string } }>(
      `/branding/${wallet}/logo`,
      image,
    );
  let result = await upload();
  if (result.transaction) {
    await submitProductionTransaction(result.transaction, result.actorWallet);
    result = await upload();
  }
  if (result.state && result.state !== 'COMPLETE')
    throw new Error('The company logo transaction was not confirmed.');
  return result;
};

interface MediaUpdateResult {
  actorWallet: string;
  state: 'COMPLETE' | 'TRANSACTION_REQUIRED';
  transaction?: PreparedTransaction;
}
export const getMyCompanyBranding = () =>
  request<{ branding: { companyName: string; logoPath?: string; role: string } }>('/branding/me');

export interface OrganisationProfile {
  actorWallet: string;
  contentHash: string;
  branding: { companyName: string; logoPath?: string; role: string };
}
export const getOrganisationProfile = () => request<OrganisationProfile>('/organisation');
export const saveOrganisationProfile = async (input: {
  expectedHash: string;
  displayName: string;
  logo?: CatalogueImageUpload | null;
}) => {
  await completePreparedWorkflow(() => request<MediaUpdateResult>('/organisation', input, 'PUT'));
  try {
    return await getOrganisationProfile();
  } catch {
    throw new WorkflowRefreshPendingError();
  }
};
export class CatalogueMediaError extends Error {
  constructor(
    readonly reason: 'missing' | 'denied' | 'unavailable',
    readonly status: number,
  ) {
    super(
      reason === 'missing'
        ? 'No image has been provided.'
        : reason === 'denied'
          ? 'This image is not available to the current account.'
          : 'The image service is unavailable.',
    );
  }
}

const mediaRequests = new Map<string, Promise<Blob>>();

export function fetchCatalogueMedia(path: string, revision = 0) {
  const scope = authRequestScope();
  const requestKey = `${scope}:${path}#${revision}`;
  const existing = mediaRequests.get(requestKey);
  if (existing) return existing;
  const mediaUrl = path.startsWith('/api/') ? `${base}${path}` : `${base}/api/orders${path}`;
  const pending = fetch(mediaUrl, {
    credentials: 'include',
    signal: AbortSignal.timeout(30_000),
  }).then(async (response) => {
    if (!response.ok)
      throw new CatalogueMediaError(
        response.status === 404
          ? 'missing'
          : response.status === 401 || response.status === 403
            ? 'denied'
            : 'unavailable',
        response.status,
      );
    const blob = await response.blob();
    if (scope !== authRequestScope()) throw new CatalogueMediaError('denied', 403);
    return blob;
  });
  mediaRequests.set(requestKey, pending);
  const clear = () => {
    if (mediaRequests.get(requestKey) === pending) mediaRequests.delete(requestKey);
  };
  void pending.then(clear, clear);
  return pending;
}

export async function imageFilePayload(file: File): Promise<CatalogueImageUpload> {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type))
    throw new Error('Choose a PNG, JPEG or WebP image.');
  if (file.size > 2 * 1024 * 1024) throw new Error('Images must not exceed 2 MB.');
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('The selected image could not be read.'));
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.readAsDataURL(file);
  });
  return { data, fileName: file.name, mimeType: file.type as CatalogueImageUpload['mimeType'] };
}
export const prepareLogistics = (input: Record<string, unknown>) =>
  request<{ resultId: string; transaction: PreparedTransaction }>('/logistics/prepare', input);

export type {
  CredentialPanelData,
  CredentialPanelItem,
  CredentialVpKind,
  CredentialVpRequestView,
  CredentialVpResourceType,
  CredentialVpStatus,
};

export interface AttachedCompanyCredentialView extends SharedAttachedCompanyCredentialView {
  companyName?: string;
  registrationNumber?: string;
  companyRole?: string;
  did?: string;
}

export async function attachCompanyCredential(input: {
  target: 0 | 1 | 2;
  resourceId: string;
  credentialId: string;
  actor: string;
}) {
  const prepared = await request<{ resultId: string; transaction: PreparedTransaction }>(
    '/prepare',
    {
      action: 'attach-company-credential',
      operationId: crypto.randomUUID(),
      target: input.target,
      resourceId: input.resourceId,
      credentialId: input.credentialId,
    },
  );
  await submitProductionTransaction(prepared.transaction, input.actor);
  invalidateOrderCaches();
  return prepared;
}

export async function attachTransferCompanyCredential(input: {
  transferId: string;
  credentialId: string;
  actor: string;
}) {
  const response = await fetch(`${base}/api/custody-transfers/transactions/attach-credential`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      transferId: input.transferId,
      credentialId: input.credentialId,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(apiErrorMessage(payload, 'Could not prepare credential attachment.'));
  }
  await submitProductionTransaction(payload.transaction as PreparedTransaction, input.actor);
  invalidateOrderCaches();
  return payload;
}

export type CustodyVpResourceType = CredentialVpResourceType;

export type CustodyVpCredentialKind = CredentialVpKind;

export type CustodyVpStatus = CredentialVpStatus;

export type CustodyVpRequest = CredentialVpRequestView;

export interface CustodyVpMaterial {
  requestId: string;
  credentialKind: CredentialVpKind;
  sdJwt: string;
  bindingTransaction?: PreparedTransaction;
  requestedClaims: string[];
  claims: Record<string, unknown>;
  issuer?: { did: string; name?: string };
  walletContext: WalletProofContext;
  walletDomain?: unknown;
  rawClaimsCount?: number;
}

export interface CreateCustodyVpRequestInput {
  resourceType: CredentialVpResourceType;
  resourceId: string;
  holderWallet: string;
  credentialKind: CredentialVpKind;
  batchId?: string;
  purpose: string;
  requestedClaims: string[];
  expiresAt?: number;
}

export async function listCustodyCredentialVpRequests(filter?: {
  resourceType?: CredentialVpResourceType;
  resourceId?: string;
  batchId?: string;
  credentialKind?: CredentialVpKind;
  role?: 'requester' | 'holder' | 'all';
}): Promise<CredentialVpRequestView[]> {
  const params = new URLSearchParams();
  if (filter?.resourceType) params.set('resourceType', filter.resourceType);
  if (filter?.resourceId) params.set('resourceId', filter.resourceId);
  if (filter?.batchId) params.set('batchId', filter.batchId);
  if (filter?.credentialKind) params.set('credentialKind', filter.credentialKind);
  if (filter?.role) params.set('role', filter.role);
  const query = params.toString();
  const res = await request<{ requests: CredentialVpRequestView[] }>(
    `/credential-vp${query ? `?${query}` : ''}`,
  );
  return res.requests ?? [];
}

export const getCustodyCredentialVpRequest = (requestId: string, signal: AbortSignal) =>
  request<CustodyVpRequest>(
    `/credential-vp/${encodeURIComponent(requestId)}`,
    undefined,
    'GET',
    signal,
  );

/** Request fields the holder's credential has no value for; the request form must not offer them. */
export async function getUnavailableVpClaims(input: {
  resourceType: CredentialVpResourceType;
  resourceId: string;
  holderWallet: string;
  credentialKind: CredentialVpKind;
  batchId?: string;
}): Promise<string[]> {
  const params = new URLSearchParams(
    Object.entries(input).filter((entry): entry is [string, string] => Boolean(entry[1])),
  );
  return (await request<{ unavailable: string[] }>(`/credential-vp/available-claims?${params}`))
    .unavailable;
}

/** Ingredient fields the supplier's batch credential has no value for (catalogue requests). */
export async function getUnavailableIngredientClaims(batchId: string, holderWallet: string) {
  const params = new URLSearchParams({ batchId, holderWallet });
  return (
    await request<{ unavailable: string[] }>(`/credential-vp/available-ingredient-claims?${params}`)
  ).unavailable;
}

export async function requestCustodyCredentialVp(
  input: CreateCustodyVpRequestInput,
  actor: string,
) {
  const progress = beginWorkflowProgress([], 0, 'Confirm VP request in MetaMask');
  try {
    const res = await request<{
      requestId: string;
      expiresAt: number;
      transaction: PreparedTransaction;
    }>('/credential-vp/request', input);
    await submitProductionTransaction(res.transaction, actor);
    invalidateOrderCaches();
    return { requestId: res.requestId, expiresAt: res.expiresAt };
  } finally {
    progress.finish();
  }
}

export const getCustodyCredentialVpMaterial = (requestId: string) =>
  request<CustodyVpMaterial>(`/credential-vp/${encodeURIComponent(requestId)}/material`);

export const getCustodyCredentialVpDocument = (requestId: string, documentId: string) =>
  request<{ fileName: string; mimeType: string; data: string }>(
    `/credential-vp/${encodeURIComponent(requestId)}/documents/${encodeURIComponent(documentId)}`,
  );

export async function respondCustodyCredentialVp(
  requestId: string,
  presentation: string,
  actor: string,
  bindingTransaction?: PreparedTransaction,
) {
  if (bindingTransaction) {
    await submitProductionTransaction(bindingTransaction, actor);
  }
  const res = await request<{ requestId: string; transaction: PreparedTransaction }>(
    `/credential-vp/${encodeURIComponent(requestId)}/respond`,
    { presentation },
  );
  await submitProductionTransaction(res.transaction, actor);
  invalidateOrderCaches();
  return { requestId: res.requestId };
}

export async function verifyCustodyCredentialVp(requestId: string, actor: string) {
  const res = await request<{
    requestId: string;
    status: CustodyVpStatus;
    disclosedClaims?: Record<string, unknown>;
    reason?: string;
    transaction?: PreparedTransaction;
  }>(`/credential-vp/${encodeURIComponent(requestId)}/verify`, {}, 'POST');
  if (res.transaction) {
    await submitProductionTransaction(res.transaction, actor);
  }
  invalidateOrderCaches();
  return res;
}

export async function rejectCustodyCredentialVp(requestId: string, actor: string, reason?: string) {
  const res = await request<{ requestId: string; transaction: PreparedTransaction }>(
    `/credential-vp/${encodeURIComponent(requestId)}/reject`,
    reason?.trim() ? { reason: reason.trim() } : {},
    'POST',
  );
  await submitProductionTransaction(res.transaction, actor);
  invalidateOrderCaches();
  return { requestId: res.requestId };
}
