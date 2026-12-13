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
  /^\/api\/orders\/(supplier-inventory|product-batches)\/[^/]+$/,
  /^\/api\/orders\/organisation$/,
  /^\/api\/orders\/credential-panel\/custody-position\/0x[0-9a-f]{64}$/,
  /^\/api\/orders\/catalogue\/products\/0x[0-9a-f]{64}$/,
  // A record id only, so `workflows` and any other literal sub-route stays a list.
  /^\/api\/ingredient-batches\/0x[0-9a-f]{64}$/,
  /^\/api\/custody-transfers\/(?!discrepancies$)[^/]+$/,
  /^\/api\/production-flow\/evidence-requests\/[^/]+(\/company-identity)?$/,
];

export function isTipReadRequest(request: { method: string; originalUrl: string }): boolean {
  if (request.method !== 'GET') return false;
  const url = new URL(request.originalUrl, 'http://local');
  // Express routes case-insensitively, so the exclusions below must too. Record ids are never encoded.
  const path = url.pathname.toLowerCase();
  // Dot segments and backslashes are rewritten by URL but not by the router.
  if (path.includes('%') || url.pathname !== request.originalUrl.split('?')[0]) return false;
  // Express drops query keys past 1000, so it could miss a `scope` that is read here.
  if (url.search.split('&').length > 100) return false;
  if (path === '/api/orders')
    return ['order-detail', 'shipment-detail'].includes(url.searchParams.get('scope') ?? '');
  return TIP_PATHS.some((pattern) => pattern.test(path));
}
