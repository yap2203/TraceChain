import { createCipheriv } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  clearIpfsEnvelopeCache,
  configureIpfsEnvelopeCacheStore,
  ENVELOPE_CACHE_LIMITS,
  flushIpfsEnvelopeCache,
  IpfsEncryptedCredentialStore,
  sharedIpfsEnvelopeCache,
} from './encrypted-credential.store.js';
const cid = 'b' + 'a'.repeat(58);
it('profiles repeated per-operation stores (synthetic IPFS latency, no live RPC)', async () => {
  const payload = {
    algorithm: 'aes-256-gcm',
    version: 1,
    iv: Buffer.alloc(12).toString('base64'),
    authTag: Buffer.alloc(16).toString('base64'),
    ciphertext: 'AA==',
  };
  const fetch = vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return new Response(JSON.stringify(payload));
  });
  vi.stubGlobal('fetch', fetch);
  const cache = new Map();
  for (const phase of ['first', 'repeat']) {
    const start = performance.now(),
      before = fetch.mock.calls.length;
    await Promise.all(
      Array.from({ length: 3 }, () =>
        new IpfsEncryptedCredentialStore(
          Buffer.alloc(32, 8),
          'https://pin.test',
          'synthetic',
          'https://gateway.test',
          cache,
        ).retrieveEnvelope(cid),
      ),
    );
    console.info('Per-operation IPFS shared cache', {
      phase,
      ms: Math.round(performance.now() - start),
      downloads: fetch.mock.calls.length - before,
    });
  }
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('isolates shared ciphertext caches by key and gateway and expires them without caching failures', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const cache = new Map();
  const payload = {
    algorithm: 'aes-256-gcm',
    version: 1,
    iv: Buffer.alloc(12).toString('base64'),
    authTag: Buffer.alloc(16).toString('base64'),
    ciphertext: 'AA==',
  };
  const fetch = vi.fn(async () => new Response(JSON.stringify(payload)));
  vi.stubGlobal('fetch', fetch);
  const store = (key = 1, gateway = 'https://gateway.test') =>
    new IpfsEncryptedCredentialStore(
      Buffer.alloc(32, key),
      'https://pin.test',
      'synthetic',
      gateway,
      cache,
    );
  await store().retrieveEnvelope(cid);
  await store().retrieveEnvelope(cid);
  expect(fetch).toHaveBeenCalledTimes(1);
  await store(2).retrieveEnvelope(cid);
  await store(1, 'https://other-gateway.test').retrieveEnvelope(cid);
  expect(fetch).toHaveBeenCalledTimes(3);
  // Cache contains only encrypted bytes. Authentication/decryption is still performed every time.
  await expect(store().retrieveAndDecrypt(cid)).rejects.toThrow();
  vi.setSystemTime(Date.now() + ENVELOPE_CACHE_LIMITS.ttlMs + 1);
  fetch.mockResolvedValueOnce(new Response('', { status: 503 }));
  await expect(store().retrieveEnvelope(cid)).rejects.toThrow();
  await store().retrieveEnvelope(cid);
  expect(fetch).toHaveBeenCalledTimes(5);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it('deduplicates concurrent encrypted downloads without retaining plaintext or caching failed fetches', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  let complete!: (response: Response) => void;
  const payload = {
    algorithm: 'aes-256-gcm',
    version: 1,
    iv: Buffer.alloc(12).toString('base64'),
    authTag: Buffer.alloc(16).toString('base64'),
    ciphertext: 'AA==',
  };
  const fetch = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    )
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValue(new Response(JSON.stringify(payload)));
  vi.stubGlobal('fetch', fetch);
  const store = new IpfsEncryptedCredentialStore(
    Buffer.alloc(32, 9),
    'https://pin.invalid',
    'token',
  );
  const a = store.retrieveEnvelope(cid),
    b = store.retrieveEnvelope(cid);
  expect(fetch).toHaveBeenCalledTimes(1);
  complete(new Response(JSON.stringify(payload)));
  const [first, second] = await Promise.all([a, b]);
  expect(first).toEqual(second);
  expect(first).not.toBe(second);
  expect(await store.retrieveEnvelope(cid)).toEqual(payload);
  expect(fetch).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + ENVELOPE_CACHE_LIMITS.ttlMs + 1);
  await expect(store.retrieveEnvelope(cid)).rejects.toThrow('could not be retrieved');
  expect(await store.retrieveEnvelope(cid)).toEqual(payload);
  expect(fetch).toHaveBeenCalledTimes(3);
});
it('retrieves pinned encrypted bytes with a restored backend key and rejects wrong keys or modified ciphertext', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  let pinned = '';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, init) => {
      if (init?.method === 'POST') {
        pinned = await ((init.body as FormData).get('file') as Blob).text();
        return new Response(JSON.stringify({ IpfsHash: cid }));
      }
      return new Response(pinned);
    }),
  );
  const keys = Buffer.alloc(32, 9);
  const store = new IpfsEncryptedCredentialStore(
    keys,
    'https://pin.invalid',
    'token',
    'https://gateway.invalid/ipfs',
  );
  await store.encryptAndStore('TEST-SIGNED-VC-CONTENT', 'test');
  expect(pinned).not.toContain('TEST-SIGNED');
  const recovered = new IpfsEncryptedCredentialStore(
    Buffer.from(keys),
    'https://pin.invalid',
    'token',
    'https://gateway.invalid/ipfs',
  );
  expect(await recovered.retrieveAndDecrypt(cid)).toBe('TEST-SIGNED-VC-CONTENT');
  await expect(
    new IpfsEncryptedCredentialStore(
      Buffer.alloc(32, 2),
      'https://pin.invalid',
      'token',
    ).retrieveAndDecrypt(cid),
  ).rejects.toThrow();
  const payload = JSON.parse(pinned);
  payload.ciphertext = 'AAAA';
  pinned = JSON.stringify(payload);
  vi.setSystemTime(Date.now() + ENVELOPE_CACHE_LIMITS.ttlMs + 1);
  await expect(recovered.retrieveAndDecrypt(cid)).rejects.toThrow();
});
it('fails explicitly on unavailable gateways, malformed envelopes and non-CID references', async () => {
  const store = new IpfsEncryptedCredentialStore(
    Buffer.alloc(32, 9),
    'https://pin.invalid',
    'token',
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('', { status: 503 })),
  );
  await expect(store.retrieveAndDecrypt(cid)).rejects.toThrow('could not be retrieved');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}')),
  );
  await expect(store.retrieveAndDecrypt(cid)).rejects.toThrow('envelope');
  await expect(store.retrieveAndDecrypt('https://attacker.invalid/secret')).rejects.toThrow('CID');
});

it('persists encrypted envelopes across restarts and backs up corrupt cache files cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tc-ipfs-persist-'));
  try {
    configureIpfsEnvelopeCacheStore(dir);
    clearIpfsEnvelopeCache();
    let pinned = '';
    const fetchMock = vi.fn(async (_url, init?: RequestInit) => {
      if (init?.method === 'POST') {
        pinned = await ((init.body as FormData).get('file') as Blob).text();
        return new Response(JSON.stringify({ IpfsHash: cid }));
      }
      return new Response(pinned);
    });
    vi.stubGlobal('fetch', fetchMock);
    const key = Buffer.alloc(32, 7);
    const storeA = new IpfsEncryptedCredentialStore(
      key,
      'https://pin.invalid',
      'token',
      'https://gateway.invalid/ipfs',
      sharedIpfsEnvelopeCache(),
    );
    await storeA.encryptAndStore('PERSISTENT-CACHE-VC', 'id-1');
    expect(await storeA.retrieveAndDecrypt(cid)).toBe('PERSISTENT-CACHE-VC');
    await flushIpfsEnvelopeCache();
    const downloadsBeforeRestart = fetchMock.mock.calls.filter(
      ([, init]) => !init?.method || init.method === 'GET',
    ).length;
    expect(downloadsBeforeRestart).toBe(1);

    // Simulate process restart: clear memory cache, reload from disk.
    sharedIpfsEnvelopeCache().clear();
    configureIpfsEnvelopeCacheStore(dir);
    const storeB = new IpfsEncryptedCredentialStore(
      key,
      'https://pin.invalid',
      'token',
      'https://gateway.invalid/ipfs',
      sharedIpfsEnvelopeCache(),
    );
    expect(await storeB.retrieveAndDecrypt(cid)).toBe('PERSISTENT-CACHE-VC');
    const downloadsAfterRestart = fetchMock.mock.calls.filter(
      ([, init]) => !init?.method || init.method === 'GET',
    ).length;
    expect(downloadsAfterRestart).toBe(1);

    // Corrupt cache file is backed up and does not break subsequent reads.
    const cacheFile = join(dir, 'cache', 'ipfs-envelopes.json');
    await mkdir(join(dir, 'cache'), { recursive: true });
    await writeFile(cacheFile, '{corrupt-cache');
    sharedIpfsEnvelopeCache().clear();
    configureIpfsEnvelopeCacheStore(dir);
    const files = await readdir(join(dir, 'cache'));
    const backup = files.find((name) => name.endsWith('.bak'));
    expect(backup).toBeDefined();
    expect(await readFile(join(dir, 'cache', backup!), 'utf8')).toBe('{corrupt-cache');
  } finally {
    clearIpfsEnvelopeCache();
    configureIpfsEnvelopeCacheStore(undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

it('reuses existing CID when encrypting identical content and clears mapping on invalidateEnvelope', async () => {
  let uploadCount = 0;
  const fetchMock = vi.fn(async (_url, init?: RequestInit) => {
    if (init?.method === 'POST') {
      uploadCount++;
      const assignedCid = uploadCount === 1 ? cid : 'b' + 'b'.repeat(58);
      return new Response(JSON.stringify({ IpfsHash: assignedCid }));
    }
    return new Response('', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  const store = new IpfsEncryptedCredentialStore(
    Buffer.alloc(32, 11),
    'https://pin.invalid',
    'token',
    'https://gateway.invalid/ipfs',
  );
  const first = await store.encryptAndStore('IDENTICAL-PAYLOAD', 'ref-1');
  const second = await store.encryptAndStore('IDENTICAL-PAYLOAD', 'ref-2');
  expect(uploadCount).toBe(1);
  expect(second.cid).toBe(first.cid);
  expect(second.payload).toEqual(first.payload);
  expect(second.payload).not.toBe(first.payload);

  store.invalidateEnvelope(first.cid);
  const third = await store.encryptAndStore('IDENTICAL-PAYLOAD', 'ref-3');
  expect(uploadCount).toBe(2);
  expect(third.cid).not.toBe(first.cid);
});

it('memoizes decrypted text briefly in memory and drops it on invalidation or expiry', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const key = Buffer.alloc(32, 9);
  const iv = Buffer.alloc(12, 1);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update('MEMO-TEXT', 'utf8'), cipher.final()]);
  const payload = {
    algorithm: 'aes-256-gcm',
    version: 1,
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
  const fetch = vi.fn(async () => new Response(JSON.stringify(payload)));
  vi.stubGlobal('fetch', fetch);
  const store = new IpfsEncryptedCredentialStore(
    key,
    'https://pin.test',
    'synthetic',
    'https://gateway.test',
    new Map(),
  );
  const decrypt = vi.spyOn(store, 'decrypt');
  expect(await store.retrieveAndDecrypt(cid)).toBe('MEMO-TEXT');
  expect(await store.retrieveAndDecrypt(cid)).toBe('MEMO-TEXT');
  expect(decrypt).toHaveBeenCalledTimes(1);
  store.invalidateEnvelope(cid);
  expect(await store.retrieveAndDecrypt(cid)).toBe('MEMO-TEXT');
  expect(decrypt).toHaveBeenCalledTimes(2);
  vi.setSystemTime(Date.now() + 16_000);
  await store.retrieveAndDecrypt(cid);
  expect(decrypt).toHaveBeenCalledTimes(3);
});
