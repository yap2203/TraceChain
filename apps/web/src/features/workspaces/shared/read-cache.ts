const MAX_CACHE_ENTRIES = 128;
const DEFAULT_TTL_MS = import.meta.env.MODE === 'test' ? 0 : 5_000;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const inFlight = new Map<string, Promise<unknown>>();
const cached = new Map<string, CacheEntry<unknown>>();

export function clearReadCache() {
  inFlight.clear();
  cached.clear();
}

export function invalidateReadCache(scope?: string) {
  if (!scope) {
    clearReadCache();
    return;
  }
  const prefix = `${scope}|`;
  for (const key of inFlight.keys()) {
    if (key.startsWith(prefix)) inFlight.delete(key);
  }
  for (const key of cached.keys()) {
    if (key.startsWith(prefix)) cached.delete(key);
  }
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
    if (ttlMs > 0) {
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
