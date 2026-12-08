import { expect, it, vi } from 'vitest';
import { clearReadCache, deduplicatedRead, invalidateReadCache } from './read-cache';

it('keeps entries whose key starts with an excepted prefix and drops the rest in every scope', async () => {
  clearReadCache();
  const keep = vi.fn(async () => 'k');
  const drop = vi.fn(async () => 'd');
  const ttl = { ttlMs: 60_000 };
  await deduplicatedRead('a', 'product-traceability:x', keep, ttl);
  await deduplicatedRead('b', 'orders:/state', drop, ttl);
  invalidateReadCache(undefined, ['product-traceability:']);
  await deduplicatedRead('a', 'product-traceability:x', keep, ttl);
  await deduplicatedRead('b', 'orders:/state', drop, ttl);
  expect(keep).toHaveBeenCalledTimes(1);
  expect(drop).toHaveBeenCalledTimes(2);
});

it("asks for refresh=sync only within ten minutes of this session's own write", async () => {
  const { noteWrite, refreshAfterWrite } = await import('./read-cache');
  vi.useFakeTimers();
  try {
    expect(refreshAfterWrite('s1', '/list')).toBe('/list');
    noteWrite('s1');
    expect(refreshAfterWrite('s1', '/list')).toBe('/list?refresh=sync');
    expect(refreshAfterWrite('s1', '/list?page=2')).toBe('/list?page=2&refresh=sync');
    expect(refreshAfterWrite('s1', '/list?refresh=1')).toBe('/list?refresh=1');
    expect(refreshAfterWrite('s2', '/list')).toBe('/list');
    vi.advanceTimersByTime(10 * 60_000 + 1);
    expect(refreshAfterWrite('s1', '/list')).toBe('/list');
  } finally {
    vi.useRealTimers();
  }
});
