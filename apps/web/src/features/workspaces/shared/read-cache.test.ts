import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearReadCache, deduplicatedRead, invalidateReadCache } from './read-cache';

describe('shared frontend read-cache', () => {
  afterEach(() => {
    clearReadCache();
    vi.useRealTimers();
  });

  it('deduplicates concurrent in-flight reads for the same scope and key', async () => {
    const load = vi.fn(async () => ({ count: 3 }));
    const [a, b] = await Promise.all([
      deduplicatedRead('scope-a', '/orders', load),
      deduplicatedRead('scope-a', '/orders', load),
    ]);
    expect(a).toEqual({ count: 3 });
    expect(b).toEqual({ count: 3 });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('caches reads within TTL, isolates scopes, and supports force/invalidation', async () => {
    vi.useFakeTimers();
    let seq = 0;
    const load = vi.fn(async () => ({ seq: ++seq }));

    expect(await deduplicatedRead('scope-a', '/batches', load, { ttlMs: 5_000 })).toEqual({
      seq: 1,
    });
    expect(await deduplicatedRead('scope-a', '/batches', load, { ttlMs: 5_000 })).toEqual({
      seq: 1,
    });
    expect(load).toHaveBeenCalledTimes(1);

    // Different scope does not share cache.
    expect(await deduplicatedRead('scope-b', '/batches', load, { ttlMs: 5_000 })).toEqual({
      seq: 2,
    });
    expect(load).toHaveBeenCalledTimes(2);

    // Force bypasses TTL cache.
    expect(
      await deduplicatedRead('scope-a', '/batches', load, { ttlMs: 5_000, force: true }),
    ).toEqual({ seq: 3 });
    expect(load).toHaveBeenCalledTimes(3);

    // Invalidation clears only matching scope.
    invalidateReadCache('scope-a');
    expect(await deduplicatedRead('scope-a', '/batches', load, { ttlMs: 5_000 })).toEqual({
      seq: 4,
    });
    expect(await deduplicatedRead('scope-b', '/batches', load, { ttlMs: 5_000 })).toEqual({
      seq: 2,
    });
    expect(load).toHaveBeenCalledTimes(4);

    // TTL expiration triggers fresh load.
    vi.advanceTimersByTime(5_001);
    expect(await deduplicatedRead('scope-b', '/batches', load, { ttlMs: 5_000 })).toEqual({
      seq: 5,
    });
    expect(load).toHaveBeenCalledTimes(5);
  });
});
