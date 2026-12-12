const MAX_CACHE_ENTRIES = 128;
const DEFAULT_TTL_MS = import.meta.env.MODE === 'test' ? 0 : 5_000;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const inFlight = new Map<string, Promise<unknown>>();
const cached = new Map<string, CacheEntry<unknown>>();

const lastWriteAt = new Map<string, number>();
const AFTER_WRITE_WINDOW_MS = 10 * 60_000;

/** Records that this session wrote something, so its next list reads ask the server for live data. */
export function noteWrite(scope: string) {
  lastWriteAt.set(scope, Date.now());
}

/** `path` with `refresh=sync`, while the session is within a few minutes of its own write. */
export function refreshAfterWrite(scope: string, path: string) {
  const at = lastWriteAt.get(scope);
  if (at === undefined || Date.now() - at > AFTER_WRITE_WINDOW_MS || /[?&]refresh=/.test(path))
    return path;
  return path + (path.includes('?') ? '&' : '?') + 'refresh=sync';
}

/** `1` (rebuild everything) for a manual refresh; `sync` when the session wrote in the last minute, as events already invalidate what the write touched. */
export function forcedRefresh(scope: string): '1' | 'sync' {
  const at = lastWriteAt.get(scope);
  return at !== undefined && Date.now() - at < 60_000 ? 'sync' : '1';
}

export function clearReadCache() {
  inFlight.clear();
  cached.clear();
}

/** Drops entries of one scope, or (with `exceptKeyPrefixes`) of every scope except keys starting with those prefixes. */
export function invalidateReadCache(scope?: string, exceptKeyPrefixes: string[] = []) {
  if (!scope && !exceptKeyPrefixes.length) {
    clearReadCache();
    return;
  }
  const prefix = scope ? `${scope}|` : undefined;
  const matches = (key: string) =>
    (!prefix || key.startsWith(prefix)) &&
    !exceptKeyPrefixes.some((keep) => key.slice(key.indexOf('|') + 1).startsWith(keep));
  for (const key of inFlight.keys()) if (matches(key)) inFlight.delete(key);
  for (const key of cached.keys()) if (matches(key)) cached.delete(key);
}

export async function deduplicatedRead<T>(
  scope: string,
  key: string,
  load: () => Promise<T>,
  options: { ttlMs?: number; force?: boolean } = {},
): Promise<T> {
  const fullKey = `${scope}|${key}`;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  if (!options.force && ttlMs > 0) {
    const entry = cached.get(fullKey);
    if (entry && entry.expiresAt > Date.now()) {
      cached.delete(fullKey);
      cached.set(fullKey, entry);
      return entry.value as T;
    }
    if (entry) cached.delete(fullKey);
  }
  const existing = inFlight.get(fullKey);
  if (existing) return existing as Promise<T>;

  const operation = load().then((result) => {
    // An invalidated read may be pre-write: serve it to its own callers, never cache it.
    if (ttlMs > 0 && inFlight.get(fullKey) === operation) {
      cached.delete(fullKey);
      cached.set(fullKey, { value: result, expiresAt: Date.now() + ttlMs });
      if (cached.size > MAX_CACHE_ENTRIES) {
        const oldest = cached.keys().next().value;
        if (oldest !== undefined) cached.delete(oldest);
      }
    }
    return result;
  });
  inFlight.set(fullKey, operation);
  try {
    return await operation;
  } finally {
    if (inFlight.get(fullKey) === operation) inFlight.delete(fullKey);
  }
}
