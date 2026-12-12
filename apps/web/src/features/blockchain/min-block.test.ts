import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authRequestScope, resetAuthRequestScope } from '../auth/auth-request-scope';
import { deduplicatedRead, clearReadCache } from '../workspaces/shared/read-cache';
import {
  gatedFetch,
  hasProvisionalRecords,
  indexCaughtUpEpoch,
  subscribeIndexCaughtUp,
  isIndexLagging,
  pendingMinBlock,
  recordConfirmedBlock,
} from './min-block';

const updating = (retryAfter = '3') =>
  new Response(
    JSON.stringify({ code: 'INDEX_UPDATING', message: 'x', indexedBlock: 1, minimumBlock: 9 }),
    { status: 409, headers: { 'Retry-After': retryAfter } },
  );
const ok = (indexed: string | null = '1000') =>
  new Response('{}', { status: 200, headers: indexed ? { 'X-Index-Block': indexed } : {} });
const headerOf = (fetch: ReturnType<typeof vi.fn>, call: number) =>
  new Headers((fetch.mock.calls[call][1] as RequestInit).headers).get('X-Min-Block');

let fetch: ReturnType<typeof vi.fn>;
beforeEach(() => {
  resetAuthRequestScope();
  clearReadCache();
  fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('recordConfirmedBlock', () => {
  it('keeps the highest block per scope', () => {
    const scope = authRequestScope();
    recordConfirmedBlock(10);
    recordConfirmedBlock(7);
    recordConfirmedBlock(undefined);
    recordConfirmedBlock(0);
    expect(pendingMinBlock()).toBe(10);
    resetAuthRequestScope();
    expect(pendingMinBlock()).toBeUndefined();
    expect(pendingMinBlock(scope)).toBe(10);
  });

  it('drops cached reads of the scope so a pre-write result is not served', async () => {
    const scope = authRequestScope();
    const load = vi.fn().mockResolvedValueOnce('old').mockResolvedValueOnce('new');
    expect(await deduplicatedRead(scope, 'k', load, { ttlMs: 60_000 })).toBe('old');
    expect(await deduplicatedRead(scope, 'k', load, { ttlMs: 60_000 })).toBe('old');
    recordConfirmedBlock(5);
    expect(await deduplicatedRead(scope, 'k', load, { ttlMs: 60_000 })).toBe('new');
  });

  it('does not cache a read that was started before the block was recorded', async () => {
    const scope = authRequestScope();
    let finish!: (value: string) => void;
    const stale = deduplicatedRead(
      scope,
      'k',
      () => new Promise<string>((resolve) => (finish = resolve)),
      { ttlMs: 60_000 },
    );
    recordConfirmedBlock(5);
    finish('old');
    await stale;
    const load = vi.fn().mockResolvedValue('new');
    expect(await deduplicatedRead(scope, 'k', load, { ttlMs: 60_000 })).toBe('new');
  });
});

describe('gatedFetch', () => {
  it('sends the header on GET only, and only when a block is pending', async () => {
    fetch.mockImplementation(async () => ok());
    await gatedFetch('/a', {});
    expect(fetch.mock.calls[0][1]).toEqual({});
    recordConfirmedBlock(12);
    await gatedFetch('/a', { method: 'POST', body: '{}' });
    await gatedFetch('/a', { method: 'PATCH' });
    expect(pendingMinBlock()).toBe(12);
    await gatedFetch('/a', { headers: { 'Content-Type': 'application/json' } });
    expect(headerOf(fetch, 1)).toBeNull();
    expect(headerOf(fetch, 2)).toBeNull();
    expect(headerOf(fetch, 3)).toBe('12');
    expect(new Headers(fetch.mock.calls[3][1].headers).get('Content-Type')).toBe(
      'application/json',
    );
  });

  it('clears the pending block after a 200, so later reads carry no header', async () => {
    fetch.mockImplementation(async () => ok());
    recordConfirmedBlock(12);
    await gatedFetch('/a');
    expect(pendingMinBlock()).toBeUndefined();
    await gatedFetch('/a');
    expect(headerOf(fetch, 1)).toBeNull();
  });

  it('keeps a newer block recorded while the request was in flight', async () => {
    fetch.mockImplementation(async () => {
      recordConfirmedBlock(20);
      return ok();
    });
    recordConfirmedBlock(12);
    await gatedFetch('/a');
    expect(pendingMinBlock()).toBe(20);
  });

  it('waits for Retry-After on INDEX_UPDATING and retries until the index catches up', async () => {
    vi.useFakeTimers();
    fetch
      .mockResolvedValueOnce(updating('3'))
      .mockResolvedValueOnce(updating('3'))
      .mockResolvedValueOnce(ok());
    recordConfirmedBlock(9);
    const result = gatedFetch('/a');
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await result).status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(headerOf(fetch, 2)).toBe('9');
    expect(pendingMinBlock()).toBeUndefined();
  });

  it('defaults to 3 seconds without a usable Retry-After', async () => {
    vi.useFakeTimers();
    fetch.mockResolvedValueOnce(updating('soon')).mockResolvedValueOnce(ok());
    recordConfirmedBlock(9);
    const result = gatedFetch('/a');
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).status).toBe(200);
  });

  it('keeps the block pending when a 200 does not prove the index reached it', async () => {
    fetch.mockImplementation(async () => ok(null));
    recordConfirmedBlock(12);
    await gatedFetch('/a');
    expect(pendingMinBlock()).toBe(12);
    fetch.mockImplementation(async () => ok('11'));
    await gatedFetch('/a');
    expect(pendingMinBlock()).toBe(12);
  });

  it('after the budget serves a plain read, keeps the block pending, and stops waiting on later reads', async () => {
    vi.useFakeTimers();
    fetch.mockImplementation(async (_url, init) =>
      new Headers(init?.headers).get('X-Min-Block') ? updating() : ok(null),
    );
    recordConfirmedBlock(9);
    const result = gatedFetch('/a');
    await vi.advanceTimersByTimeAsync(61_000);
    expect((await result).status).toBe(200);
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(22);
    // The watcher's probes carry the header on purpose; the read's own last call is the plain one.
    const readerCalls = fetch.mock.calls.flatMap((call, index) =>
      /index-block/.test(call[0]) ? [] : [index],
    );
    expect(headerOf(fetch, readerCalls[readerCalls.length - 1]!)).toBeNull();
    expect(pendingMinBlock()).toBe(9);
    expect(isIndexLagging()).toBe(true);
    // Later reads try once and never wait again, and still return data rather than an error.
    const before = fetch.mock.calls.length;
    expect((await gatedFetch('/b')).status).toBe(200);
    expect(
      fetch.mock.calls.slice(before).filter((call) => !/index-block/.test(call[0])).length,
    ).toBe(2);
    // The index catches up: the first proven read clears the flag.
    fetch.mockImplementation(async () => ok('9'));
    await gatedFetch('/c');
    expect(pendingMinBlock()).toBeUndefined();
    expect(isIndexLagging()).toBe(false);
  });

  it('keeps watching after the budget and signals the page once the index proves the block', async () => {
    vi.useFakeTimers();
    let proven = false;
    fetch.mockImplementation(async (_url, init) =>
      new Headers(init?.headers).get('X-Min-Block') ? (proven ? ok('9') : updating()) : ok(null),
    );
    const caughtUp = vi.fn();
    const stop = subscribeIndexCaughtUp(caughtUp);
    const epoch = indexCaughtUpEpoch();
    recordConfirmedBlock(9);
    const result = gatedFetch('/a');
    await vi.advanceTimersByTimeAsync(61_000);
    await result;
    expect(isIndexLagging()).toBe(true);
    // Still behind: one watcher keeps asking, never a second one, and the page is not signalled yet.
    await gatedFetch('/b');
    const watchCalls = () =>
      fetch.mock.calls.filter((call) => /index-block/.test(call[0])).length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(watchCalls()).toBeGreaterThan(0);
    expect(watchCalls()).toBeLessThanOrEqual(8);
    expect(caughtUp).not.toHaveBeenCalled();
    proven = true;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(indexCaughtUpEpoch()).toBe(epoch + 1);
    expect(caughtUp).toHaveBeenCalledTimes(1);
    expect(pendingMinBlock()).toBeUndefined();
    expect(isIndexLagging()).toBe(false);
    stop();
  });

  it('stops waiting when the caller aborts', async () => {
    vi.useFakeTimers();
    fetch.mockImplementation(async () => updating());
    recordConfirmedBlock(9);
    const controller = new AbortController();
    const result = gatedFetch('/a', { signal: controller.signal }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(((await result) as Error).name).toBe('AbortError');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('returns other 409 responses untouched', async () => {
    const other = new Response(JSON.stringify({ error: { code: 'OTHER' } }), { status: 409 });
    fetch.mockResolvedValueOnce(other);
    recordConfirmedBlock(9);
    const response = await gatedFetch('/a');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: { code: 'OTHER' } });
    expect(pendingMinBlock()).toBe(9);
  });
});

describe('tip reads (provisional records)', () => {
  const tip = (body: string, block = '9') =>
    new Response(body, {
      status: 200,
      headers: { 'X-Read-Source': 'tip', 'X-Read-Block': block },
    });

  it('serves a tip at once, keeps the block pending and flags the record provisional', async () => {
    fetch.mockResolvedValue(tip('{"v":"new"}'));
    recordConfirmedBlock(9);
    const response = await gatedFetch('/offers/1?refresh=1');
    expect(await response.json()).toEqual({ v: 'new' });
    expect(fetch).toHaveBeenCalledTimes(1); // no 409 wait
    expect(pendingMinBlock()).toBe(9);
    expect(hasProvisionalRecords()).toBe(true);
  });

  it('never lets an older indexed answer replace the tip, even with a different refresh flag', async () => {
    recordConfirmedBlock(9);
    fetch.mockResolvedValueOnce(tip('{"v":"new"}'));
    await gatedFetch('/offers/1?refresh=1');
    fetch.mockResolvedValueOnce(
      new Response('{"v":"stale"}', { headers: { 'X-Index-Block': '8' } }),
    );
    const later = await gatedFetch('/offers/1');
    expect(await later.json()).toEqual({ v: 'new' });
    expect(later.headers.get('X-Read-Source')).toBe('tip');
    expect(hasProvisionalRecords()).toBe(true);
  });

  it('replaces the tip with the confirmed read once the index proves the block, even if it differs', async () => {
    recordConfirmedBlock(9);
    fetch.mockResolvedValueOnce(tip('{"v":"new"}'));
    await gatedFetch('/offers/1');
    fetch.mockResolvedValueOnce(
      new Response('{"v":"reorged"}', { headers: { 'X-Index-Block': '12' } }),
    );
    const confirmed = await gatedFetch('/offers/1');
    expect(await confirmed.json()).toEqual({ v: 'reorged' });
    expect(hasProvisionalRecords()).toBe(false);
    expect(pendingMinBlock()).toBeUndefined();
  });

  it('keeps the newest tip when an older one arrives later', async () => {
    recordConfirmedBlock(9);
    fetch.mockResolvedValueOnce(tip('{"v":"b10"}', '10'));
    await gatedFetch('/offers/1');
    fetch.mockResolvedValueOnce(tip('{"v":"b9"}', '9'));
    await gatedFetch('/offers/1');
    fetch.mockResolvedValueOnce(new Response('{"v":"x"}'));
    expect(await (await gatedFetch('/offers/1')).json()).toEqual({ v: 'b10' });
  });
});
