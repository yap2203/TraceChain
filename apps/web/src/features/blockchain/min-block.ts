import { authRequestScope } from '../auth/auth-request-scope';
import { notify } from '../../components/ui/feedback';
import { invalidateReadCache } from '../workspaces/shared/read-cache';
import { timedFetch } from './transaction-timing';

/** Longest a read waits for the server's event index to reach this session's last write. */
// Well under the 60 s abort some callers (getOrders) already use, so the fallback read still has time.
const WAIT_BUDGET_MS = 30_000;
const DEFAULT_RETRY_S = 3;
const MAX_RETRY_S = 10;

/** Highest confirmed receipt block of this session's writes, per auth scope, until a read proves it visible. */
const pending = new Map<string, number>();

export const pendingMinBlock = (scope = authRequestScope()) => pending.get(scope);

/** Blocks whose wait budget ran out: reads stay flagged (one attempt, no wait) until the index proves them. */
const lagging = new Set<string>();
const laggingKey = (scope: string, block: number) => `${scope}:${block}`;
/**
 * Per-record reads served at the receipt block before the confirmed index reached it (`X-Read-Source: tip`).
 * In memory only and never persisted. A record keeps its tip body until a read proves the index reached its
 * block, so an older indexed or cached answer can never replace newer data the user already confirmed.
 */
const tips = new Map<string, { block: number; body: string; headers: Array<[string, string]> }>();
const tipKey = (scope: string, url: string) => {
  const parsed = new URL(url, 'http://local');
  parsed.searchParams.delete('refresh');
  return `${scope}:${parsed.pathname}${parsed.search}`;
};
const tipListeners = new Set<() => void>();
const notifyTips = () => tipListeners.forEach((listener) => listener());
/** True while any record of this session is shown from a tip read (provisional, not yet confirmed-indexed). */
export const hasProvisionalRecords = (scope = authRequestScope()) =>
  [...tips.keys()].some((key) => key.startsWith(`${scope}:`));
export function subscribeProvisional(listener: () => void) {
  tipListeners.add(listener);
  return () => tipListeners.delete(listener);
}
function clearProvenTips(scope: string, indexBlock: number) {
  let changed = false;
  for (const [key, tip] of tips)
    if (key.startsWith(`${scope}:`) && tip.block <= indexBlock)
      changed = tips.delete(key) || changed;
  if (changed) notifyTips();
}

export const isIndexLagging = (scope = authRequestScope()) => {
  const block = pending.get(scope);
  return block !== undefined && lagging.has(laggingKey(scope, block));
};

/** Bumped when a lagging block is finally proven; the workspace remounts its page so lists re-read. */
let caughtUpEpoch = 0;
const caughtUpListeners = new Set<() => void>();
export const indexCaughtUpEpoch = () => caughtUpEpoch;
export function subscribeIndexCaughtUp(listener: () => void) {
  caughtUpListeners.add(listener);
  return () => caughtUpListeners.delete(listener);
}
const WATCH_BUDGET_MS = 10 * 60_000;
const watching = new Set<string>();
/**
 * After a read gave up waiting, one background watcher per block keeps checking, backing off to the server's
 * Retry-After, until the index proves the block. Then cached reads are dropped and the page re-reads.
 * `/api/orders/index-block` makes no chain reads (action-counts costs ~20) and sits behind the same gate.
 */
function watchUntilProven(scope: string, block: number, url: string) {
  const key = laggingKey(scope, block);
  if (watching.has(key)) return;
  watching.add(key);
  const probe = new URL(
    '/api/orders/index-block',
    new URL(url, globalThis.location?.href ?? 'http://localhost'),
  ).href;
  void (async () => {
    const startedAt = Date.now();
    let delay = DEFAULT_RETRY_S * 1000;
    try {
      while (Date.now() - startedAt < WATCH_BUDGET_MS) {
        await wait(delay);
        if (authRequestScope() !== scope) return;
        let proof = Number.NaN;
        // Another read may already have proven the block (and cleared the flag); the page still needs one re-read.
        if (lagging.has(key)) {
          const response = await timedFetch(probe, {
            credentials: 'include',
            headers: { 'X-Min-Block': String(block) },
          }).catch(() => undefined);
          if (response && !response.ok && response.status < 500 && response.status !== 409) return;
          if (response?.ok) proof = Number(response.headers.get('X-Index-Block'));
          if (!(proof >= block) && lagging.has(key)) {
            const seconds = Number(response?.headers.get('Retry-After'));
            delay = Math.min(
              Math.max(delay * 1.5, Number.isFinite(seconds) ? seconds * 1000 : 0),
              MAX_RETRY_S * 1000,
            );
            continue;
          }
        }
        if ((pending.get(scope) ?? 0) <= block) pending.delete(scope);
        lagging.delete(key);
        if (proof >= block) clearProvenTips(scope, proof);
        invalidateReadCache(scope);
        caughtUpEpoch += 1;
        caughtUpListeners.forEach((listener) => listener());
        return;
      }
      notify(
        'Your change is confirmed on the blockchain, but some lists are still showing earlier data. Refresh the page to check again.',
        'info',
      );
    } finally {
      watching.delete(key);
    }
  })();
}

/** Called from the receipt funnels. Reads cached or started before this block may be pre-write. */
export function recordConfirmedBlock(block: number | undefined, scope = authRequestScope()) {
  if (!Number.isSafeInteger(block) || block! <= 0) return;
  pending.set(scope, Math.max(pending.get(scope) ?? 0, block!));
  invalidateReadCache(scope);
}

function wait(ms: number, signal?: AbortSignal | null) {
  return new Promise<void>((resolve, reject) => {
    const cancelled = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancelled);
      resolve();
    }, ms);
    signal?.addEventListener('abort', cancelled, { once: true });
    if (signal?.aborted) cancelled();
  });
}

/**
 * `timedFetch` for the orders, production-flow and custody-transfers routers. A GET made after a
 * confirmed write carries `X-Min-Block`; while the server's index is behind it replies 409
 * INDEX_UPDATING, and the read waits and retries instead of returning pre-write data.
 */
export async function gatedFetch(
  url: string,
  init: RequestInit = {},
  scope = authRequestScope(),
): Promise<Response> {
  if ((init.method ?? 'GET') !== 'GET') return timedFetch(url, init);
  const startedAt = Date.now();
  for (;;) {
    const block = pending.get(scope);
    let request = init;
    if (block !== undefined) {
      const headers = new Headers(init.headers);
      headers.set('X-Min-Block', String(block));
      request = { ...init, headers };
    }
    const response = await timedFetch(url, request);
    if (block === undefined) return response;
    if (response.ok && response.headers.get('X-Read-Source') === 'tip') {
      const readBlock = Number(response.headers.get('X-Read-Block'));
      const key = tipKey(scope, url);
      const body = await response.clone().text();
      const known = tips.get(key);
      // The newest tip wins; an older tip for the same record never replaces it.
      if (!known || readBlock >= known.block) {
        tips.set(key, { block: readBlock, body, headers: [['Content-Type', 'application/json']] });
        notifyTips();
      }
      return response;
    }
    if (response.ok) {
      const proof = Number(response.headers.get('X-Index-Block'));
      const tip = tips.get(tipKey(scope, url));
      // An answer the index has not proven to reach the tip's block is older than what the user confirmed.
      if (tip && !(proof >= tip.block))
        return new Response(tip.body, {
          status: 200,
          headers: [...tip.headers, ['X-Read-Source', 'tip'], ['X-Read-Block', String(tip.block)]],
        });
      if (proof >= block) clearProvenTips(scope, proof);
      // Cleared only on proof (X-Index-Block): a cold-index pass-through may still be pre-write.
      if (
        Number(response.headers.get('X-Index-Block')) >= block &&
        (pending.get(scope) ?? 0) <= block
      ) {
        pending.delete(scope);
        lagging.delete(laggingKey(scope, block));
      }
      return response;
    }
    if (response.status !== 409) return response;
    const body = (await response
      .clone()
      .json()
      .catch(() => undefined)) as { code?: string } | undefined;
    if (body?.code !== 'INDEX_UPDATING') return response;
    const seconds = Number(response.headers.get('Retry-After'));
    const delay =
      (Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, MAX_RETRY_S) : DEFAULT_RETRY_S) *
      1000;
    if (lagging.has(laggingKey(scope, block)) || Date.now() - startedAt + delay > WAIT_BUDGET_MS) {
      // A slow index must not make every later read wait 60 s, but the block stays pending and the user is told
      // the data may predate their transaction; it is never presented as current.
      if (!lagging.has(laggingKey(scope, block))) {
        lagging.add(laggingKey(scope, block));
        notify(
          'Your transaction is confirmed, but some lists may not show it yet. They update automatically.',
          'info',
        );
        watchUntilProven(scope, block, url);
      }
      return timedFetch(url, init);
    }
    await wait(delay, init.signal);
  }
}
