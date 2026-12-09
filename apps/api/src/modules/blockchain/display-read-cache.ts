import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomically } from '../storage/json-cache.js';
import { extractLogIdentifiers, onEventIndexUpdate } from './contract-events.js';
import { tipReadBlock } from './read-timing.js';

// Same bounds as the Orders read model so every gateway's display reads behave alike.
const MAX_ENTRIES = 15_000;
const TTL_MS = 10 * 60_000;
const SYNC_INTERVAL_MS = 5_000;
const FORCED_SYNC_MIN_INTERVAL_MS = 1_000;
const SAVE_DELAY_MS = 1_000;
// At most this many recently read entries are re-read per scan; the rest reload on demand.
const MAX_REFRESH_PER_UPDATE = 32;
const LOCAL_CHAIN_PREFIX = '31337:';

type DisplayMode = 'cached' | 'synced' | 'refresh';

/** `words` and `addresses` are the identifiers in the key and result that a new event can change. */
interface Entry {
  value: unknown;
  until: number;
  words: string[];
  addresses: string[];
  /** Reads since it was stored; an entry read at least once is refreshed ahead after an event. */
  hits?: number;
  /** Not persisted: how to read this entry again from the chain. */
  load?: () => Promise<unknown>;
}

const displayScope = new AsyncLocalStorage<DisplayMode>();
const cache = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();
/** Loads that an event overtook; their results are returned to waiters but never cached. */
const overtaken = new Set<string>();
let storeFile: string | undefined;
let saveTimer: NodeJS.Timeout | undefined;

onEventIndexUpdate((update) => {
  if (update.kind === 'reset') {
    clearDisplayReadCache();
    return;
  }
  if (update.kind !== 'scan' || update.logs.length === 0) return;
  const { words, addresses } = extractLogIdentifiers(update.logs);
  // Unidentifiable events cannot be matched to entries, so drop everything.
  if (words.size === 0 && addresses.size === 0) {
    clearDisplayReadCache();
    return;
  }
  let removed = false;
  let refreshed = 0;
  const touches = (entry: Pick<Entry, 'words' | 'addresses'>) =>
    (entry.words.length === 0 && entry.addresses.length === 0) ||
    entry.words.some((word) => words.has(word)) ||
    entry.addresses.some((address) => addresses.has(address));
  // Loads already running when this event arrived may have read older state: do not cache them.
  for (const key of inflight.keys()) {
    if (!cache.has(key) && touches(identifiersOf(key, null))) overtaken.add(key);
  }
  for (const [key, entry] of [...cache]) {
    if (!touches(entry)) continue;
    cache.delete(key);
    removed = true;
    // Re-read only the changed entry from the chain; readers meanwhile join that pending read.
    if (entry.load && (entry.hits ?? 0) > 0 && refreshed < MAX_REFRESH_PER_UPDATE) {
      refreshed++;
      fill(key, entry.load).catch(() => undefined);
    }
  }
  if (removed) scheduleSave();
});

export function clearDisplayReadCache() {
  cache.clear();
  for (const key of inflight.keys()) overtaken.add(key);
  scheduleSave();
}

/**
 * Loads saved public view results. Call once at startup, before any event index is opened, so
 * events confirmed while the backend was down invalidate matching entries on the first scan.
 */
export function configureDisplayReadCacheStore(directory: string | undefined) {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  storeFile = directory ? join(directory, 'read-model', 'display.json') : undefined;
  if (!storeFile) return;
  try {
    const parsed = JSON.parse(readFileSync(storeFile, 'utf8'), reviveBigInt) as unknown;
    if (!isPersisted(parsed)) return;
    const now = Date.now();
    for (const [key, entry] of parsed.entries) {
      if (entry.until > now && !key.startsWith(LOCAL_CHAIN_PREFIX)) cache.set(key, entry);
    }
  } catch {
    // Missing or unreadable files rebuild from the chain.
  }
}

/** Writes pending changes now; call on shutdown. */
export async function flushDisplayReadCache() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  await save();
}

function scheduleSave() {
  if (!storeFile || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    void save();
  }, SAVE_DELAY_MS);
  saveTimer.unref();
}

async function save() {
  if (!storeFile) return;
  const entries = [...cache]
    .filter(([key]) => !key.startsWith(LOCAL_CHAIN_PREFIX))
    .map(([key, { value, until, words, addresses }]) => [key, { value, until, words, addresses }]);
  try {
    await writeJsonAtomically(storeFile, { version: 1, entries }, replaceBigInt);
  } catch {
    // The cache is rebuildable; a failed save only costs warm-start reads.
  }
}

function replaceBigInt(_key: string, value: unknown) {
  return typeof value === 'bigint' ? { __bigint: value.toString() } : value;
}

function reviveBigInt(_key: string, value: unknown) {
  if (
    value !== null &&
    typeof value === 'object' &&
    Object.keys(value).length === 1 &&
    typeof (value as { __bigint?: unknown }).__bigint === 'string'
  )
    return BigInt((value as { __bigint: string }).__bigint);
  return value;
}

function isPersisted(value: unknown): value is { entries: [string, Entry][] } {
  if (value === null || typeof value !== 'object') return false;
  const { version, entries } = value as { version?: unknown; entries?: unknown };
  return (
    version === 1 &&
    Array.isArray(entries) &&
    entries.every(
      (item) =>
        Array.isArray(item) &&
        typeof item[0] === 'string' &&
        item[1] !== null &&
        typeof item[1] === 'object' &&
        typeof item[1].until === 'number' &&
        Array.isArray(item[1].words) &&
        Array.isArray(item[1].addresses),
    )
  );
}

function identifiersOf(key: string, value: unknown): Pick<Entry, 'words' | 'addresses'> {
  const text = key + JSON.stringify(value, replaceBigInt);
  const words = new Set((text.match(/0x[0-9a-fA-F]{64}/g) ?? []).map((word) => word.toLowerCase()));
  const addresses = new Set(
    (text.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g) ?? []).map((address) => address.toLowerCase()),
  );
  return { words: [...words], addresses: [...addresses] };
}

/**
 * Runs a read-only display workflow with CQRS-style read-cache isolation.
 * Write preflights and authorization checks outside this scope always hit live RPC.
 */
export function withDisplayReadScope<T>(
  fn: () => Promise<T>,
  refresh: boolean | 'sync' = false,
): Promise<T> {
  // A tip read bypasses every display cache (no scope means cachedDisplayRead and the read model read live).
  if (tipReadBlock() !== undefined) return fn();
  // An enclosing refresh (a client asking for fresh data after its own write) is never downgraded.
  const outer = displayScope.getStore();
  const mode: DisplayMode =
    refresh === true || outer === 'refresh'
      ? 'refresh'
      : refresh === 'sync' || outer === 'synced'
        ? 'synced'
        : 'cached';
  return displayScope.run(mode, fn);
}

interface Syncer {
  sync: () => Promise<unknown>;
  at: number;
  promise?: Promise<void>;
}
const syncers = new Map<string, Syncer>();

/**
 * A gateway registers one event-index sync per contract, keyed by the `chainId:address:` prefix
 * of its cache keys, so a cached view never outlives a confirmed event on that contract.
 */
export function registerDisplayEventSync(prefix: string, sync: () => Promise<unknown>) {
  syncers.set(prefix.toLowerCase(), { sync, at: 0 });
}

async function syncFor(key: string, refresh: boolean) {
  const lower = key.toLowerCase();
  const matching = [...syncers].filter(([prefix]) => lower.startsWith(prefix));
  const minimum = refresh ? FORCED_SYNC_MIN_INTERVAL_MS : SYNC_INTERVAL_MS;
  await Promise.all(
    matching.map(([, syncer]) => {
      if (syncer.promise) return syncer.promise;
      if (Date.now() - syncer.at < minimum) return undefined;
      const promise = syncer.sync().then(() => undefined);
      syncer.promise = promise;
      void promise.then(
        () => {
          syncer.at = Date.now();
          syncer.promise = undefined;
        },
        () => {
          syncer.promise = undefined;
        },
      );
      return promise;
    }),
  );
}

/**
 * Serves cached/deduplicated public contract views inside `withDisplayReadScope`,
 * and bypasses the cache completely outside it so writes always see live chain state.
 */
export async function cachedDisplayRead<T>(key: string, load: () => Promise<T>): Promise<T> {
  const mode = displayScope.getStore();
  if (!mode) return load();

  try {
    await syncFor(key, mode !== 'cached');
  } catch {
    return load(); // cannot confirm the cache is current, so read the live chain
  }
  const now = Date.now();
  if (mode === 'cached' || mode === 'synced') {
    const existing = cache.get(key);
    if (existing && existing.until > now) {
      existing.hits = (existing.hits ?? 0) + 1;
      cache.delete(key);
      cache.set(key, existing);
      return structuredClone(existing.value as T);
    }
    if (existing) cache.delete(key);

    const pending = inflight.get(key);
    if (pending) return structuredClone((await pending) as T);
  }

  return structuredClone(await fill(key, load));
}

/** Reads once, shares the pending read with concurrent callers, and caches the result. */
function fill<T>(key: string, load: () => Promise<T>): Promise<T> {
  overtaken.delete(key);
  const promise = load().then((result) => {
    if (overtaken.delete(key)) return result;
    cache.delete(key);
    cache.set(key, {
      value: structuredClone(result),
      until: Date.now() + TTL_MS,
      hits: 0,
      load,
      ...identifiersOf(key, result),
    });
    while (cache.size > MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    scheduleSave();
    return result;
  });
  inflight.set(key, promise);
  const settle = () => {
    if (inflight.get(key) === promise) inflight.delete(key);
  };
  promise.then(settle, settle);
  return promise;
}
