import { ingredientEvidenceActionGroup, companyEvidenceNeedsAction } from '@tracechain/shared';
import { useEffect, useSyncExternalStore } from 'react';
import { authRequestScope, subscribeAuthRequestScope } from '../auth/auth-request-scope';
import { requestDisplayStatus, sameWallet, shipmentNeedsAction } from '../orders/delivery-state';
import type { OrderRecord } from '../orders/orders.api';
import { chainConfig } from '../../config/network';

export type ActionCount = number | null | 'loading' | undefined;
type Pages = Record<string, string[] | null | 'loading'>;
type Source = { pages: Pages; failed?: boolean; complete?: boolean };
type Entry = {
  wallet: string;
  role: string;
  sources: Map<string, Source>;
  pending: Map<string, string[]>;
  snapshot: Pages;
  ordersAddress?: string;
  refresh?: (force?: boolean) => void;
  summaryGeneration?: number;
  summaryPromise?: Promise<void>;
  summaryQueued?: Promise<void>;
  summaryAt?: number;
  minimumBlock?: number;
};
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const empty: Pages = Object.freeze({});

function initialPages(role: string): Pages {
  if (role === 'admin') return { applications: null };
  return {
    orders: role === 'supplier' ? null : [],
    ...(role === 'manufacturer' ? { 'product-orders': null } : {}),
    ...(role === 'distributor' ? { intake: null, arrivals: null } : {}),
    ...(role !== 'retailer' ? { transfers: null, 'product-shipments': null } : {}),
    shipments: null,
    requests: null,
    'sent-requests': null,
  };
}

function publish(entry: Entry) {
  const workspace = entry.sources.get('workspace');
  if (workspace) {
    entry.snapshot = Object.fromEntries(
      Object.entries(workspace.pages).map(([page, ids]) => [page, workspace.failed ? null : ids]),
    );
    for (const listener of listeners) listener();
    return;
  }
  const pages: Pages = {};
  for (const source of entry.sources.values())
    for (const [page, ids] of Object.entries(source.pages)) {
      if (pages[page] === null || source.failed || ids === null) pages[page] = null;
      else
        pages[page] = [
          ...new Set([
            ...(Array.isArray(pages[page]) ? pages[page] : []),
            ...(Array.isArray(ids) ? ids : []),
          ]),
        ];
    }
  // A company-only count is not the complete Evidence Exchange count.
  if (!entry.sources.has('company') || !entry.sources.has('ingredients')) {
    if ('requests' in pages) pages.requests = null;
    if ('sent-requests' in pages) pages['sent-requests'] = null;
  }
  for (const targets of entry.pending.values())
    for (const page of targets)
      if (
        !(page in pages) ||
        (pages[page] === null &&
          ![...entry.sources.values()].some((source) => source.failed && page in source.pages))
      )
        pages[page] = 'loading';
  for (const [page, value] of Object.entries(initialPages(entry.role)))
    if (!(page in pages)) pages[page] = value;
  entry.snapshot = pages;
  for (const listener of listeners) listener();
}

export function registerActionCountScope(wallet: string, role: string, scope = authRequestScope()) {
  const existing = entries.get(scope);
  if (existing && sameWallet(existing.wallet, wallet) && existing.role === role) return existing;
  const entry: Entry = {
    wallet,
    role,
    sources: new Map(),
    pending: new Map(),
    snapshot: initialPages(role),
  };
  entries.set(scope, entry);
  // Auth epochs isolate wallets and networks. Retain only a bounded number of prior epochs.
  if (entries.size > 8) entries.delete(entries.keys().next().value!);
  return entry;
}

export function useNavigationActions(wallet?: string, role = '') {
  const scope = useSyncExternalStore(subscribeAuthRequestScope, authRequestScope, authRequestScope);
  const entry = wallet ? registerActionCountScope(wallet, role, scope) : undefined;
  useEffect(() => {
    if (!entry || role === 'admin') return;
    const refresh = (force = false) => {
      void refreshWorkspaceActions(scope, force);
    };
    entry.refresh = refresh;
    refresh();
    const resume = () => {
      if (
        !entry.summaryPromise &&
        document.visibilityState !== 'hidden' &&
        Date.now() - (entry.summaryAt ?? 0) > 30_000
      )
        refresh(true);
    };
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      if (entry.refresh === refresh) entry.refresh = undefined;
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [entry, scope, role]);
  return useSyncExternalStore(
    subscribe,
    () => entry?.snapshot ?? empty,
    () => empty,
  );
}

export function navigationActionCount(pages: Pages, destinations: string[]): ActionCount {
  const values = destinations.map((id) => pages[id]);
  if (values.some((value) => value === null)) return null;
  if (values.some((value) => value === 'loading')) return 'loading';
  if (values.every((value) => value === undefined)) return undefined;
  // Undefined destinations have no action-count source (e.g. the stock tab beside custody offers).
  // Supported destinations start explicitly unknown, so they cannot be mistaken for zero.
  return new Set(values.flatMap((value) => value ?? [])).size;
}

/** Observe request lifecycle only; never start a query for a badge. */
export function beginNavigationData(path: string, scope = authRequestScope()) {
  if (scope !== authRequestScope()) return;
  const entry = entries.get(scope);
  if (!entry) return;
  let targets: string[] = [];
  if (path === '/information-requests' || path === '/operations' || path === '/evidence-requests')
    targets = ['requests', 'sent-requests'];
  else if (path === '/custody-offers')
    targets = [entry.role === 'distributor' ? 'intake' : 'transfers'];
  else if (path === '/applications') targets = ['applications'];
  else if (!path || path.startsWith('?')) {
    const query = new URLSearchParams(path.replace(/^\?/, ''));
    const kind = query.get('scope');
    if (!kind || kind === 'shipment-workspace')
      targets = ['arrivals', 'shipments', 'product-shipments'];
    if (!kind || (kind === 'order-list' && query.get('direction') !== 'sent'))
      targets.push(entry.role === 'manufacturer' ? 'product-orders' : 'orders');
  }
  if (!targets.length) return;
  entry.pending.set(path, targets);
  publish(entry);
}

export { ingredientEvidenceActionGroup, companyEvidenceNeedsAction } from '@tracechain/shared';

export function invalidateNavigationActions(scope = authRequestScope(), minimumBlock?: number) {
  const entry = entries.get(scope);
  if (!entry) return;
  if (minimumBlock) entry.minimumBlock = Math.max(entry.minimumBlock ?? 0, minimumBlock);
  for (const source of entry.sources.values()) source.failed = true;
  publish(entry);
  entry.refresh?.(true);
}

/** Observe existing authorized queries only. This module never fetches or polls. */
function collectNavigationData(
  path: string,
  data: OrderRecord | undefined,
  scope: string,
  failed = false,
) {
  if (scope !== authRequestScope()) return;
  const entry = entries.get(scope);
  if (!entry) return;
  entry.pending.delete(path);
  const actor = data?.actor ?? data?.actorWallet;
  if (actor && !sameWallet(actor, entry.wallet)) {
    invalidateNavigationActions(scope);
    return;
  }
  if (
    (data?.chainId !== undefined && Number(data.chainId) !== chainConfig.chainId) ||
    (data?.ordersAddress &&
      entry.ordersAddress &&
      !sameWallet(data.ordersAddress, entry.ordersAddress))
  ) {
    invalidateNavigationActions(scope);
    return;
  }
  if (data?.ordersAddress) entry.ordersAddress = data.ordersAddress.toLowerCase();
  let source: string;
  let pages: Pages;
  const wallet = entry.wallet;
  const add = (page: string, key: string) => {
    const ids = pages[page];
    if (!Array.isArray(ids)) pages[page] = [key];
    else ids.push(key);
  };
  if (path === '/information-requests') {
    source = 'company';
    pages = { requests: [], 'sent-requests': [] };
    for (const row of data?.requests ?? [])
      if (companyEvidenceNeedsAction(row))
        add(
          row.direction === 'received' ? 'requests' : 'sent-requests',
          `company:${row.requestId.toLowerCase()}`,
        );
  } else if (path === '/custody-offers') {
    source = 'offers';
    pages = entry.role === 'distributor' ? { intake: [] } : { transfers: [] };
    for (const offer of data?.offers ?? []) {
      if (Number(offer.expiresAt) * 1000 <= Date.now()) continue;
      if (
        entry.role === 'distributor' &&
        sameWallet(offer.distributor, wallet) &&
        ['REQUESTED', 'ACCEPTED'].includes(offer.status)
      )
        add('intake', `offer:${offer.offerId.toLowerCase()}`);
      if (sameWallet(offer.sender, wallet) && offer.status === 'SCHEDULED')
        add('transfers', `offer:${offer.offerId.toLowerCase()}`);
    }
  } else if (path === '/operations' || path === '/evidence-requests') {
    source = 'ingredients';
    pages = { requests: [], 'sent-requests': [] };
    for (const row of data?.evidenceRequests ?? data?.requests ?? []) {
      if (
        sameWallet(row.supplier, wallet) &&
        ingredientEvidenceActionGroup(row, 'received') === 'action'
      )
        add('requests', `ingredient:${row.requestId.toLowerCase()}`);
      if (
        sameWallet(row.requester, wallet) &&
        ingredientEvidenceActionGroup(row, 'sent') === 'action'
      )
        add('sent-requests', `ingredient:${row.requestId.toLowerCase()}`);
    }
  } else if (path === '/applications' && entry.role === 'admin') {
    source = 'applications';
    pages = { applications: [] };
    for (const row of data?.applications ?? [])
      if (row.status === 'pending' || row.status === 0)
        add('applications', `application:${String(row.applicationId ?? row.id).toLowerCase()}`);
  } else if (!path || path.startsWith('?')) {
    const query = new URLSearchParams(path.replace(/^\?/, ''));
    const kind = query.get('scope');
    if (kind === 'order-list' && query.get('direction') === 'sent') return;
    if (!kind) observeNavigationData('?scope=shipment-workspace', data, scope, failed);
    if (kind && !['shipment-workspace', 'order-list', 'order-detail'].includes(kind)) return;
    source = kind === 'shipment-workspace' ? 'shipments' : 'orders';
    pages =
      source === 'shipments'
        ? { arrivals: [], shipments: [], 'product-shipments': [] }
        : { orders: [], 'product-orders': [] };
    if (source === 'orders') {
      const page = entry.role === 'manufacturer' ? 'product-orders' : 'orders';
      const previous = entry.sources.get(source);
      const attention = data?.pagination?.counts?.attention;
      const aggregate =
        query.get('direction') === 'received' && Number.isSafeInteger(attention) && attention >= 0;
      const complete =
        aggregate ||
        (kind !== 'order-detail' &&
          !data?.pagination &&
          !query.get('search') &&
          (!query.get('status') || query.get('status') === 'all'));
      // A detail, search result or page without an aggregate is not a complete inbox.
      if (!complete && !failed && !data?.readModel?.stale && !data?.readModel?.refreshFailed) {
        if (!previous?.complete) entry.sources.set(source, { pages: { [page]: null } });
        publish(entry);
        return;
      }
      pages = { [page]: [] };
      for (const row of data?.orders ?? []) {
        const key = `order:${row.orderId.toLowerCase()}`;
        if (requestDisplayStatus(row, wallet).needsAction) add(page, key);
      }
      if (aggregate) {
        // The server's all-results aggregate prevents a paginated list undercount.
        const ids = [...new Set(pages[page] as string[])].slice(0, Math.min(attention, 100));
        while (ids.length < Math.min(attention, 100)) ids.push(`aggregate:${page}:${ids.length}`);
        pages[page] = ids;
      }
      entry.sources.set(source, {
        pages,
        complete,
        failed: failed || !!data?.readModel?.stale || !!data?.readModel?.refreshFailed,
      });
      publish(entry);
      return;
    }
    if (source === 'shipments') {
      pages.arrivals ??= [];
      pages.shipments ??= [];
      pages['product-shipments'] ??= [];
      for (const row of data?.logistics?.shipments ?? [])
        if (shipmentNeedsAction(row, wallet)) {
          const page =
            entry.role === 'distributor' && sameWallet(row.recipient, wallet)
              ? 'arrivals'
              : row.kind === 'product' && entry.role !== 'retailer'
                ? 'product-shipments'
                : 'shipments';
          add(page, `shipment:${row.shipmentId.toLowerCase()}`);
        }
      for (const row of data?.orders ?? []) {
        const delivery = row.productDelivery ?? row.delivery;
        if (
          !row.custodyOrder &&
          sameWallet(delivery?.distributor, wallet) &&
          [2, 3].includes(Number(delivery?.stage))
        )
          add(
            row.productDelivery ? 'product-shipments' : 'shipments',
            `order:${row.orderId.toLowerCase()}`,
          );
        if (
          row.custodyOrder?.arranged &&
          sameWallet(row.custodyOrder.distributor, wallet) &&
          Number(row.decision?.status) === 1 &&
          Number(row.status) === 1 &&
          Number(row.expiresAt) * 1000 > Date.now() &&
          BigInt(row.requested ?? '0') > BigInt(row.custodyOrder.dispatched ?? '0')
        )
          add('shipments', `order:${row.orderId.toLowerCase()}`);
      }
    }
  } else return;
  entry.sources.set(source, {
    pages,
    failed: failed || !!data?.readModel?.stale || !!data?.readModel?.refreshFailed,
  });
  publish(entry);
}

export function observeNavigationData(
  path: string,
  data: OrderRecord | undefined,
  scope: string,
  failed = false,
) {
  try {
    collectNavigationData(path, data, scope, failed);
    const entry = entries.get(scope);
    if (
      !failed &&
      scope === authRequestScope() &&
      entry?.sources.has('workspace') &&
      !entry.summaryPromise &&
      Date.now() - (entry.summaryAt ?? 0) > 5000 &&
      (!path ||
        path.startsWith('?') ||
        ['/custody-offers', '/information-requests', '/operations', '/evidence-requests'].includes(
          path,
        ))
    )
      entry.refresh?.(true);
  } catch {
    invalidateNavigationActions(scope);
  }
}

/** One authorized lightweight summary, shared by sidebar and tabs. No destination-list requests. */
export function refreshWorkspaceActions(scope = authRequestScope(), force = false): Promise<void> {
  const entry = entries.get(scope);
  if (!entry || scope !== authRequestScope()) return Promise.resolve();
  if (entry.summaryPromise) {
    if (!force) return entry.summaryPromise;
    if (entry.summaryQueued) return entry.summaryQueued;
    entry.summaryGeneration = (entry.summaryGeneration ?? 0) + 1;
    entry.sources.set('workspace', {
      pages: Object.fromEntries(
        Object.entries(initialPages(entry.role)).map(([page, initial]) => [
          page,
          Array.isArray(initial) ? [] : 'loading',
        ]),
      ),
    });
    publish(entry);
    const queued = entry.summaryPromise.then(() => {
      entry.summaryPromise = undefined;
      entry.summaryQueued = undefined;
      return scope === authRequestScope() ? refreshWorkspaceActions(scope, true) : undefined;
    });
    entry.summaryQueued = queued;
    return queued;
  }
  if (!force && Date.now() - (entry.summaryAt ?? 0) < 5000) return Promise.resolve();
  const generation = (entry.summaryGeneration ?? 0) + 1;
  entry.summaryGeneration = generation;
  entry.sources.set('workspace', {
    pages: Object.fromEntries(
      Object.entries(initialPages(entry.role)).map(([page, initial]) => [
        page,
        Array.isArray(initial) ? [] : 'loading',
      ]),
    ),
  });
  publish(entry);
  const active = () =>
    scope === authRequestScope() &&
    entries.get(scope) === entry &&
    entry.summaryGeneration === generation;
  const base = (import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
  const pending = (async () => {
    try {
      let result;
      for (const delay of [0, 1500, 3000, 5000]) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        if (!active()) return;
        const query = new URLSearchParams({
          ...(force ? { refresh: '1' } : {}),
          ...(entry.minimumBlock ? { minimumBlock: String(entry.minimumBlock) } : {}),
        });
        const response = await fetch(base + '/api/orders/action-counts?' + query, {
          credentials: 'include',
          signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) throw new Error('Action summary unavailable');
        result = await response.json();
        if (!result.updating) break;
      }
      if (result?.updating) throw new Error('Confirmed records are still updating');
      if (!active()) return;
      if (
        !sameWallet(result.actor, entry.wallet) ||
        result.role !== entry.role ||
        Number(result.chainId) !== chainConfig.chainId ||
        (entry.ordersAddress && !sameWallet(result.ordersAddress, entry.ordersAddress))
      )
        throw new Error('Action summary scope mismatch');
      if (!result.ordersAddress || !result.pages) throw new Error('Incomplete action summary');
      entry.ordersAddress = result.ordersAddress.toLowerCase();
      entry.minimumBlock = undefined;
      const pages: Pages = {};
      for (const page of Object.keys(initialPages(entry.role))) {
        const ids = result.pages[page];
        pages[page] =
          Array.isArray(ids) && ids.every((id) => typeof id === 'string')
            ? [...new Set(ids as string[])]
            : null;
      }
      entry.sources.set('workspace', { pages });
    } catch {
      if (active())
        entry.sources.set('workspace', {
          pages: Object.fromEntries(
            Object.keys(initialPages(entry.role)).map((page) => [page, null]),
          ),
          failed: true,
        });
    } finally {
      if (active()) {
        entry.summaryAt = Date.now();
        entry.summaryPromise = undefined;
        publish(entry);
      }
    }
  })();
  entry.summaryPromise = pending;
  return pending;
}
