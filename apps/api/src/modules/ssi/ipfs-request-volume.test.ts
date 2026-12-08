import { afterEach, expect, it, vi } from 'vitest';
import { createCipheriv } from 'node:crypto';
import {
  ENVELOPE_CACHE_LIMITS,
  IpfsEncryptedCredentialStore,
  MAX_ENVELOPE_RESPONSE_BYTES,
} from './encrypted-credential.store.js';
import { timeOrderRead } from '../blockchain/read-timing.js';

const cid = (index: number) =>
  'b' +
  'a'.repeat(55) +
  index.toString(2).padStart(8, '0').replaceAll('0', 'a').replaceAll('1', 'b');
const envelope = (large = false) => ({
  algorithm: 'aes-256-gcm',
  version: 1,
  iv: Buffer.alloc(12).toString('base64'),
  authTag: Buffer.alloc(16).toString('base64'),
  ciphertext: large ? 'A'.repeat(800_000) : 'AA==',
});

function sharedStores() {
  const cache = new Map();
  const store = () =>
    new IpfsEncryptedCredentialStore(
      Buffer.alloc(32, 9),
      'https://pin.invalid',
      'fixture',
      'https://gateway.invalid',
      cache,
    );
  return { cache, store };
}

it('shares quota cooldowns across instances and CIDs, retains cached ciphertext and recovers after Retry-After', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { store } = sharedStores();
  const download = vi
    .fn()
    .mockResolvedValueOnce(new Response(JSON.stringify(envelope())))
    .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '120' } }))
    .mockImplementation(async () => new Response(JSON.stringify(envelope())));
  vi.stubGlobal('fetch', download);
  await store().retrieveEnvelope(cid(1));
  await expect(store().retrieveEnvelope(cid(2))).rejects.toMatchObject({
    code: 'IPFS_RATE_LIMITED',
    retryAfterMs: 120_000,
  });
  await store().retrieveEnvelope(cid(1));
  await expect(store().retrieveEnvelope(cid(3))).rejects.toMatchObject({
    code: 'IPFS_RATE_LIMITED',
  });
  expect(download).toHaveBeenCalledTimes(2);
  vi.setSystemTime(Date.now() + 120_001);
  await store().retrieveEnvelope(cid(2));
  expect(download).toHaveBeenCalledTimes(3);
});

it('bounds parallel downloads and prevents queued requests from storming a quota-limited gateway', async () => {
  const { store } = sharedStores();
  const download = vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    return new Response('', { status: 429 });
  });
  vi.stubGlobal('fetch', download);
  const results = await Promise.allSettled(
    Array.from({ length: 30 }, (_, index) => store().retrieveEnvelope(cid(index))),
  );
  expect(results.every((result) => result.status === 'rejected')).toBe(true);
  expect(download).toHaveBeenCalledTimes(2);
  expect(store().retrievalMetrics()).toMatchObject({ pending: 0, entries: 0, quotaBlocked: 28 });
});

it.each(['bad-header', '999999999999999999999', new Date(Date.now() + 90_000).toUTCString()])(
  'bounds and honours recoverable Retry-After %s',
  async (header) => {
    const { store } = sharedStores();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 429, headers: { 'Retry-After': header } })),
    );
    await expect(store().retrieveEnvelope(cid(1))).rejects.toMatchObject({
      code: 'IPFS_RATE_LIMITED',
      retryAfterMs: expect.any(Number),
    });
    try {
      await store().retrieveEnvelope(cid(2));
    } catch (error: any) {
      expect(error.retryAfterMs).toBeGreaterThan(0);
      expect(error.retryAfterMs).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
    }
  },
);

it('bounds queue waiting and permits a later retry without creating duplicate downloads', async () => {
  vi.useFakeTimers();
  const { store } = sharedStores();
  const completions: Array<(response: Response) => void> = [];
  const download = vi.fn(() => new Promise<Response>((resolve) => completions.push(resolve)));
  vi.stubGlobal('fetch', download);
  const first = store().retrieveEnvelope(cid(1));
  const second = store().retrieveEnvelope(cid(2));
  const queued = store()
    .retrieveEnvelope(cid(3))
    .catch((error) => error);
  await vi.advanceTimersByTimeAsync(10_001);
  expect(await queued).toMatchObject({ code: 'IPFS_BUSY' });
  expect(download).toHaveBeenCalledTimes(2);
  for (const complete of completions) complete(new Response(JSON.stringify(envelope())));
  await Promise.all([first, second]);
  download.mockImplementation(async () => new Response(JSON.stringify(envelope())));
  await store().retrieveEnvelope(cid(3));
  expect(download).toHaveBeenCalledTimes(3);
});

it('evicts failed AES authentication instead of poisoning later retrievals', async () => {
  const { store, cache } = sharedStores();
  const cipher = createCipheriv('aes-256-gcm', Buffer.alloc(32, 9), Buffer.alloc(12));
  const ciphertext = Buffer.concat([
    cipher.update('fixture-only private evidence'),
    cipher.final(),
  ]).toString('base64');
  const payload = { ...envelope(), ciphertext, authTag: cipher.getAuthTag().toString('base64') };
  const download = vi
    .fn()
    .mockResolvedValueOnce(new Response(JSON.stringify(envelope())))
    .mockResolvedValueOnce(new Response(JSON.stringify(payload)));
  vi.stubGlobal('fetch', download);
  await expect(store().retrieveAndDecrypt(cid(1))).rejects.toThrow();
  expect(cache.size).toBe(0);
  expect(await store().retrieveAndDecrypt(cid(1))).toBe('fixture-only private evidence');
  expect(await store().retrieveAndDecrypt(cid(1))).toBe('fixture-only private evidence');
  expect(download).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(await [...cache.values()][0].value)).not.toContain('private evidence');
  store().invalidateEnvelope(cid(1));
  expect(cache.size).toBe(0);
});

it('bounds completed entries and retains recently used immutable envelopes', async () => {
  const { store } = sharedStores();
  const download = vi.fn(async () => new Response(JSON.stringify(envelope())));
  vi.stubGlobal('fetch', download);
  for (let i = 0; i < ENVELOPE_CACHE_LIMITS.entries; i++) await store().retrieveEnvelope(cid(i));
  await store().retrieveEnvelope(cid(0));
  await store().retrieveEnvelope(cid(512));
  expect(store().retrievalMetrics()).toMatchObject({ entries: 512, evictions: 1 });
  await store().retrieveEnvelope(cid(0));
  expect(download).toHaveBeenCalledTimes(513);
  await store().retrieveEnvelope(cid(1));
  expect(download).toHaveBeenCalledTimes(514);
});

it('keeps an in-flight download deduplicated while completed cache entries are evicted', async () => {
  const { store } = sharedStores();
  let finish!: (response: Response) => void;
  const download = vi.fn(async (url: string) =>
    url.endsWith(cid(0))
      ? new Promise<Response>((resolve) => {
          finish = resolve;
        })
      : new Response(JSON.stringify(envelope())),
  );
  vi.stubGlobal('fetch', download);
  const pending = store().retrieveEnvelope(cid(0));
  for (let i = 1; i <= 513; i++) await store().retrieveEnvelope(cid(i));
  const shared = store().retrieveEnvelope(cid(0));
  expect(download).toHaveBeenCalledTimes(514);
  finish(new Response(JSON.stringify(envelope())));
  expect(await pending).toEqual(await shared);
  expect(store().retrievalMetrics().deduplicated).toBe(1);
});

it('bounds ciphertext bytes and does not retain an oversized entry', async () => {
  const { store } = sharedStores();
  const payload = { ...envelope(), ciphertext: 'A'.repeat(10 * 1024 * 1024) };
  const download = vi.fn(async () => new Response(JSON.stringify(payload)));
  vi.stubGlobal('fetch', download);
  for (let i = 0; i < 7; i++) await store().retrieveEnvelope(cid(i));
  expect(store().retrievalMetrics().bytes).toBeLessThanOrEqual(ENVELOPE_CACHE_LIMITS.bytes);
  expect(store().retrievalMetrics().evictions).toBe(1);
  payload.ciphertext = 'A'.repeat(ENVELOPE_CACHE_LIMITS.entryBytes + 1);
  await store().retrieveEnvelope(cid(20));
  await store().retrieveEnvelope(cid(20));
  expect(download).toHaveBeenCalledTimes(9);
}, 20_000);

it('reports outbound downloads, hits and concurrent sharing without sensitive identifiers', async () => {
  const { store } = sharedStores();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(envelope()))),
  );
  const result = await timeOrderRead(async () => {
    await Promise.all([store().retrieveEnvelope(cid(1)), store().retrieveEnvelope(cid(1))]);
    await store().retrieveEnvelope(cid(1));
  });
  expect(result.header).toContain('ipfs;desc="1 downloads"');
  expect(result.header).toContain('ipfs_cache;desc="1 hits 1 shared 0 blocked"');
  expect(result.header).not.toMatch(/fixture|gateway.invalid|pin.invalid/);
  expect(result.header).not.toContain(cid(1));
});

it('rejects oversized streamed IPFS responses before parsing JSON and allows valid large retries', async () => {
  const { store } = sharedStores();
  const parseSpy = vi.spyOn(JSON, 'parse');
  const oversizedStream = (withFalseLength = false) => {
    const chunk = new Uint8Array(4 * 1024 * 1024).fill(65);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > MAX_ENVELOPE_RESPONSE_BYTES + chunk.byteLength) {
          controller.close();
          return;
        }
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    return new Response(stream, {
      status: 200,
      ...(withFalseLength ? { headers: { 'Content-Length': '128' } } : {}),
    });
  };
  const validLarge = {
    ...envelope(),
    ciphertext: 'A'.repeat(17 * 1024 * 1024),
  };
  const download = vi
    .fn()
    .mockResolvedValueOnce(oversizedStream(false))
    .mockResolvedValueOnce(oversizedStream(true))
    .mockResolvedValueOnce(new Response(JSON.stringify(validLarge)));
  vi.stubGlobal('fetch', download);

  parseSpy.mockClear();
  await expect(store().retrieveEnvelope(cid(30))).rejects.toMatchObject({
    code: 'IPFS_RESPONSE_TOO_LARGE',
    httpStatus: 413,
  });
  expect(parseSpy).not.toHaveBeenCalled();

  await expect(store().retrieveEnvelope(cid(31))).rejects.toMatchObject({
    code: 'IPFS_RESPONSE_TOO_LARGE',
    httpStatus: 413,
  });
  expect(parseSpy).not.toHaveBeenCalled();

  const recovered = await store().retrieveEnvelope(cid(32));
  expect(recovered.ciphertext.length).toBe(17 * 1024 * 1024);
  expect(download).toHaveBeenCalledTimes(3);
  parseSpy.mockRestore();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('measures gateway requests for lists, details, refresh, images, sessions and quota failures using fixtures', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const cache = new Map();
  const store = () =>
    new IpfsEncryptedCredentialStore(
      Buffer.alloc(32, 9),
      'https://pin.invalid',
      'fixture',
      'https://gateway.invalid',
      cache,
    );
  const download = vi.fn(
    async (url: string) => new Response(JSON.stringify(envelope(url.endsWith(cid(20))))),
  );
  vi.stubGlobal('fetch', download);
  const measurements: Record<string, number> = {};
  async function phase(name: string, work: () => Promise<unknown>) {
    const before = download.mock.calls.length;
    await work();
    measurements[name] = download.mock.calls.length - before;
  }
  await phase('initialList', () =>
    Promise.all([1, 2, 3].map((n) => store().retrieveEnvelope(cid(n)))),
  );
  vi.setSystemTime(Date.now() + 31_000);
  await phase('revisitAndDetails', () =>
    Promise.all([1, 2, 3, 1].map((n) => store().retrieveEnvelope(cid(n)))),
  );
  await phase('repeatedRefresh', async () => {
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(Date.now() + 31_000);
      await Promise.all([1, 2, 3].map((n) => store().retrieveEnvelope(cid(n))));
    }
  });
  await phase('imageThreeVisits', async () => {
    for (let i = 0; i < 3; i++) await store().retrieveEnvelope(cid(20));
  });
  await phase('twoSessionsSameEvidence', async () => {
    await store().retrieveEnvelope(cid(30));
    vi.setSystemTime(Date.now() + 31_000);
    await store().retrieveEnvelope(cid(30));
  });
  download.mockImplementation(
    async () => new Response('', { status: 429, headers: { 'Retry-After': '60' } }),
  );
  await phase('tenQuotaRequests', async () => {
    for (let i = 40; i < 50; i++)
      await store()
        .retrieveEnvelope(cid(i))
        .catch(() => undefined);
  });
  console.info('Mock gateway request counts (no live service)', measurements);
  expect(measurements).toEqual({
    initialList: 3,
    revisitAndDetails: 0,
    repeatedRefresh: 0,
    imageThreeVisits: 1,
    twoSessionsSameEvidence: 1,
    tenQuotaRequests: 1,
  });
});
