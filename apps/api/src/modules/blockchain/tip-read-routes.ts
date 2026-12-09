/**
 * Per-record GETs that read the record's own chain state and may be served at the caller's receipt block
 * while the confirmed event index is behind. Lists, search and anything assembled from event history are
 * deliberately absent: they cannot contain a new record until the index does, so they keep waiting (409).
 */
const TIP_PATHS = [
  /^\/api\/orders\/custody-offers\/[^/]+$/,
  /^\/api\/orders\/confirmed\/[^/]+$/,
  /^\/api\/orders\/credential-vp\/(?!available-)[^/]+(\/material)?$/,
  /^\/api\/orders\/profile\/locations\/[^/]+$/,
  /^\/api\/custody-transfers\/(?!discrepancies$)[^/]+$/,
  /^\/api\/production-flow\/evidence-requests\/[^/]+(\/company-identity)?$/,
];

export function isTipReadRequest(request: { method: string; originalUrl: string }): boolean {
  if (request.method !== 'GET') return false;
  const url = new URL(request.originalUrl, 'http://local');
  if (url.pathname === '/api/orders') return url.searchParams.get('scope') === 'order-detail';
  return TIP_PATHS.some((pattern) => pattern.test(url.pathname));
}
