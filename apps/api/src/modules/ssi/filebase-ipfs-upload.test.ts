import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { afterEach, expect, it, vi } from 'vitest';
import { uploadFilebaseEnvelope } from './filebase-ipfs-upload.js';
import { IpfsEncryptedCredentialStore } from './encrypted-credential.store.js';

const configuration = {
  accessKeyId: 'fixture-access',
  secretAccessKey: 'fixture-secret',
  bucket: 'tracechain-ipfs',
};
const cid = 'b' + 'a'.repeat(58);
function client(
  responses: Array<{ status?: number; headers?: Record<string, string>; body?: string }>,
) {
  const requests: any[] = [];
  const destroy = vi.fn();
  const handle = vi.fn(async (request) => {
    requests.push(request);
    const response = responses.shift();
    if (!response) throw new Error('Unexpected extra storage request');
    return {
      response: {
        statusCode: response.status ?? 200,
        headers: response.headers ?? {},
        body: new TextEncoder().encode(response.body ?? ''),
      },
    };
  });
  const sdk = new S3Client({
    endpoint: 'https://s3.filebase.com',
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: configuration,
    maxAttempts: 1,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    requestHandler: { handle, destroy },
  });
  return { sdk, requests, handle, destroy };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('signs an IPFS-tier PUT with SigV4 access keys and returns the actual upload CID without an extra HEAD', async () => {
  const f = client([{ headers: { 'x-amz-meta-cid': cid } }]);
  expect(await uploadFilebaseEnvelope('{"ciphertext":"fixture"}', configuration, f.sdk)).toBe(cid);
  expect(f.handle).toHaveBeenCalledOnce();
  const request = f.requests[0];
  expect(request.hostname).toBe('s3.filebase.com');
  expect(request.path).toMatch(/^\/tracechain-ipfs\/tracechain\/[a-f0-9]{64}\.encrypted\.json$/);
  expect(request.method).toBe('PUT');
  expect(request.headers.authorization).toContain('AWS4-HMAC-SHA256');
  expect(request.headers.authorization).toContain('fixture-access/');
  expect(request.headers.authorization).toContain('/us-east-1/s3/aws4_request');
  expect(request.headers.authorization).not.toContain('fixture-secret');
  expect(request.headers['x-amz-security-token']).toBeUndefined();
  expect(request.headers['x-amz-sdk-checksum-algorithm']).toBeUndefined();
  expect(f.destroy).toHaveBeenCalledOnce();
});

it('uses one metadata-only HEAD if the upload response omits the CID header', async () => {
  const f = client([{}, { headers: { 'x-amz-meta-cid': cid } }]);
  expect(await uploadFilebaseEnvelope('{}', configuration, f.sdk)).toBe(cid);
  expect(f.requests.map((request) => request.method)).toEqual(['PUT', 'HEAD']);
  expect(f.requests[0].path).toBe(f.requests[1].path);
  expect(f.destroy).toHaveBeenCalledOnce();
});

it.each([undefined, 'ordinary-s3-etag', 'https://s3.filebase.io/bucket/object'])(
  'rejects absent/invalid IPFS metadata (%s), never substituting an ETag, object key or S3 URL',
  async (value) => {
    const headers: Record<string, string> = { etag: '"fixture-etag"' };
    if (value) headers['x-amz-meta-cid'] = value;
    const f = client([{ headers }, { headers }]);
    await expect(uploadFilebaseEnvelope('{}', configuration, f.sdk)).rejects.toMatchObject({
      code: 'FILEBASE_IPFS_CID_MISSING',
    });
    expect(f.destroy).toHaveBeenCalledOnce();
  },
);

it.each([
  [403, 'FILEBASE_ACCESS_DENIED'],
  [429, 'FILEBASE_UPLOAD_LIMITED'],
  [503, 'FILEBASE_UPLOAD_UNAVAILABLE'],
])('sanitizes HTTP %s failures without automatic upload retries', async (status, code) => {
  const f = client([
    {
      status: status as number,
      body: '<Error><Code>AccessDenied</Code><Message>fixture-secret sensitive-provider-body</Message></Error>',
    },
  ]);
  const error = await uploadFilebaseEnvelope('{}', configuration, f.sdk).catch((reason) => reason);
  expect(error.code).toBe(code);
  expect(error.message).not.toMatch(/fixture-secret|sensitive-provider-body/);
  expect(f.handle).toHaveBeenCalledOnce();
  expect(f.destroy).toHaveBeenCalledOnce();
});

it('does not replay a successful PUT when its CID lookup fails', async () => {
  const f = client([{}, { status: 503 }]);
  await expect(uploadFilebaseEnvelope('{}', configuration, f.sdk)).rejects.toMatchObject({
    code: 'FILEBASE_UPLOAD_UNAVAILABLE',
  });
  expect(f.requests.map((request) => request.method)).toEqual(['PUT', 'HEAD']);
  expect(f.destroy).toHaveBeenCalledOnce();
});

it('aborts timed-out uploads, reports a safe error and releases the client', async () => {
  const controller = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  const destroy = vi.fn();
  const handle = vi.fn(
    (_request, options) =>
      new Promise<{ response: never }>((_resolve, reject) => {
        options.abortSignal.addEventListener(
          'abort',
          () => reject(new Error('sensitive transport detail')),
          { once: true },
        );
        controller.abort();
      }),
  );
  const sdk = new S3Client({
    endpoint: 'https://s3.filebase.com',
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: configuration,
    maxAttempts: 1,
    requestHandler: { handle, destroy },
  });
  const error = await uploadFilebaseEnvelope('{}', configuration, sdk).catch((reason) => reason);
  expect(AbortSignal.timeout).toHaveBeenCalledWith(60_000);
  expect(error.code).toBe('FILEBASE_UPLOAD_UNAVAILABLE');
  expect(error.message).not.toContain('sensitive transport detail');
  expect(handle).toHaveBeenCalledOnce();
  expect(destroy).toHaveBeenCalledOnce();
});

it('supports existing CIDv0 values without rewriting them', async () => {
  const original = 'Qm' + 'a'.repeat(44);
  const f = client([{ headers: { 'x-amz-meta-cid': original } }]);
  expect(await uploadFilebaseEnvelope('{}', configuration, f.sdk)).toBe(original);
});

it('uploads only the unchanged AES-GCM envelope and still downloads, authenticates and caches by CID', async () => {
  let encrypted = '';
  vi.spyOn(S3Client.prototype, 'send').mockImplementation(async (command: any) => {
    if (command instanceof PutObjectCommand)
      encrypted = Buffer.from(command.input.Body as Uint8Array).toString('utf8');
    return { $metadata: {}, Metadata: { cid } };
  });
  const download = vi.fn(async () => new Response(encrypted));
  vi.stubGlobal('fetch', download);
  const cache = new Map();
  const store = () =>
    new IpfsEncryptedCredentialStore(
      Buffer.alloc(32, 9),
      '',
      '',
      'https://ipfs.filebase.io/ipfs',
      cache,
      configuration,
    );
  const stored = await store().encryptAndStore(
    'fixture private evidence',
    'company-sensitive-name',
  );
  expect(stored.cid).toBe(cid);
  expect(JSON.parse(encrypted)).toEqual(stored.payload);
  expect(encrypted).not.toContain('private evidence');
  expect(encrypted).not.toContain('company-sensitive-name');
  expect(download).not.toHaveBeenCalled(); // Pin/readback validation is not faked by seeding the cache.
  expect(await store().retrieveAndDecrypt(stored.cid)).toBe('fixture private evidence');
  expect(await store().retrieveAndDecrypt(stored.cid)).toBe('fixture private evidence');
  expect(download).toHaveBeenCalledOnce();
});

it('deduplicates repeated and concurrent identical uploads across store instances without faking readback or poisoning failed retries', async () => {
  let putCalls = 0;
  let shouldFail = true;
  let lastBody = '';
  vi.spyOn(S3Client.prototype, 'send').mockImplementation(async (command: any) => {
    if (command instanceof PutObjectCommand) {
      putCalls++;
      if (shouldFail) {
        throw Object.assign(new Error('transient error'), { $metadata: { httpStatusCode: 503 } });
      }
      lastBody = Buffer.from(command.input.Body as Uint8Array).toString('utf8');
    }
    return { $metadata: {}, Metadata: { cid } };
  });
  const download = vi.fn(async () => new Response(lastBody));
  vi.stubGlobal('fetch', download);
  const cache = new Map();
  const makeStore = (key = Buffer.alloc(32, 9), cfg = configuration) =>
    new IpfsEncryptedCredentialStore(key, '', '', 'https://ipfs.filebase.io/ipfs', cache, cfg);

  // 1. Failed upload is NOT cached; retry succeeds
  await expect(makeStore().encryptAndStore('same-payload', 'rec-1')).rejects.toMatchObject({
    code: 'FILEBASE_UPLOAD_UNAVAILABLE',
  });
  shouldFail = false;

  // 2. Concurrent & sequential identical uploads across separate store instances hit 1 PutObjectCommand
  const [first, second] = await Promise.all([
    makeStore().encryptAndStore('same-payload', 'rec-1'),
    makeStore().encryptAndStore('same-payload', 'rec-2'),
  ]);
  const third = await makeStore().encryptAndStore('same-payload', 'rec-3');
  expect(putCalls).toBe(2); // 1 failed + 1 succeeded
  expect(first).toEqual(second);
  expect(third).toEqual(first);
  expect(makeStore().retrievalMetrics().uploadDeduplicated).toBe(2);

  // 3. Different plaintext or different encryption key / bucket are NOT deduplicated
  await makeStore().encryptAndStore('different-payload', 'rec-4');
  await makeStore(Buffer.alloc(32, 7)).encryptAndStore('same-payload', 'rec-5');
  await makeStore(Buffer.alloc(32, 9), {
    ...configuration,
    bucket: 'other-bucket',
  }).encryptAndStore('same-payload', 'rec-6');
  expect(putCalls).toBe(5);

  // 4. Readback verification still performs a real gateway download
  expect(download).not.toHaveBeenCalled();
  expect(await makeStore().retrieveAndDecrypt(first.cid)).toBe('same-payload');
  expect(download).toHaveBeenCalledOnce();
});
