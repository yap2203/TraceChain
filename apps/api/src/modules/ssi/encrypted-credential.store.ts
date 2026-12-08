import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { countRead, measureRead } from '../blockchain/read-timing.js';
import {
  uploadFilebaseEnvelope,
  type FilebaseUploadConfiguration,
} from './filebase-ipfs-upload.js';

export interface EncryptedCredentialPayload {
  algorithm: 'aes-256-gcm';
  authTag: string;
  ciphertext: string;
  iv: string;
  version: 1;
}

export interface StoredEncryptedCredential {
  cid: string;
  payload: EncryptedCredentialPayload;
}
export class CredentialRetrievalError extends Error {
  constructor(
    public code: string,
    message: string,
    public httpStatus?: number,
    public retryAfterMs?: number,
  ) {
    super(message);
  }
}

export interface CredentialContentStore {
  invalidateEnvelope?(cid: string): void | Promise<void>;
  retrieveEnvelope?(cid: string): Promise<EncryptedCredentialPayload>;
  retrieveAndDecrypt?(cid: string): Promise<string>;
  decrypt(payload: EncryptedCredentialPayload): Promise<string>;
  encryptAndStore(
    serializedCredential: string,
    credentialId: string,
  ): Promise<StoredEncryptedCredential>;
}

export type EncryptedEnvelopeCache = Map<
  string,
  { value: Promise<EncryptedCredentialPayload>; until: number; bytes?: number }
>;
export const MAX_ENVELOPE_RESPONSE_BYTES = 24 * 1024 * 1024;
export const ENVELOPE_CACHE_LIMITS = {
  ttlMs: 24 * 60 * 60 * 1000,
  entries: 512,
  bytes: 64 * 1024 * 1024,
  entryBytes: 16 * 1024 * 1024,
} as const;
export const UPLOAD_DEDUP_LIMITS = {
  ttlMs: 30 * 60 * 1000,
  entries: 256,
} as const;

const ENVELOPE_SAVE_DELAY_MS = 1_000;
const sharedEnvelopeCache: EncryptedEnvelopeCache = new Map();
const sharedCidByPlaintextHash = new Map<
  string,
  { cid: string; payload: EncryptedCredentialPayload; until: number }
>();
let envelopeStoreFile: string | undefined;
let envelopeSaveTimer: NodeJS.Timeout | undefined;

export function sharedIpfsEnvelopeCache(): EncryptedEnvelopeCache {
  return sharedEnvelopeCache;
}

export function clearIpfsEnvelopeCache() {
  sharedEnvelopeCache.clear();
  sharedCidByPlaintextHash.clear();
  if (envelopeSaveTimer) {
    clearTimeout(envelopeSaveTimer);
    envelopeSaveTimer = undefined;
  }
  scheduleEnvelopeCacheSave();
}

export function configureIpfsEnvelopeCacheStore(directory: string | undefined) {
  if (envelopeSaveTimer) {
    clearTimeout(envelopeSaveTimer);
    envelopeSaveTimer = undefined;
  }
  envelopeStoreFile = directory ? join(directory, 'cache', 'ipfs-envelopes.json') : undefined;
  if (!envelopeStoreFile) return;
  let bytes: Buffer;
  try {
    bytes = readFileSync(envelopeStoreFile);
  } catch {
    return;
  }
  if (bytes.length === 0 || bytes.toString('utf8').trim().length === 0) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    preserveCorruptEnvelopeCache(envelopeStoreFile, bytes);
    return;
  }
  if (!isPersistedEnvelopeCache(parsed)) {
    preserveCorruptEnvelopeCache(envelopeStoreFile, bytes);
    return;
  }
  const now = Date.now();
  sharedEnvelopeCache.clear();
  sharedCidByPlaintextHash.clear();
  let total = 0;
  for (const [key, item] of parsed.entries) {
    if (item.until <= now || item.bytes > ENVELOPE_CACHE_LIMITS.entryBytes) continue;
    sharedEnvelopeCache.set(key, {
      value: Promise.resolve(item.payload),
      until: item.until,
      bytes: item.bytes,
    });
    total += item.bytes;
  }
  for (const [key, entry] of sharedEnvelopeCache) {
    if (
      sharedEnvelopeCache.size <= ENVELOPE_CACHE_LIMITS.entries &&
      total <= ENVELOPE_CACHE_LIMITS.bytes
    )
      break;
    sharedEnvelopeCache.delete(key);
    total -= entry.bytes ?? 0;
  }
  if (Array.isArray(parsed.cidIndex)) {
    for (const [plaintextKey, entry] of parsed.cidIndex) {
      if (entry.until > now) {
        sharedCidByPlaintextHash.set(plaintextKey, entry);
      }
    }
  }
}

async function flushEnvelopeCacheNow() {
  if (!envelopeStoreFile) return;
  const file = envelopeStoreFile;
  const now = Date.now();
  const entries: Array<
    [string, { payload: EncryptedCredentialPayload; until: number; bytes: number }]
  > = [];
  for (const [key, entry] of sharedEnvelopeCache) {
    if (entry.until <= now) continue;
    const payload = await entry.value.catch(() => undefined);
    if (!payload) continue;
    entries.push([
      key,
      {
        payload,
        until: entry.until,
        bytes: entry.bytes ?? Buffer.byteLength(JSON.stringify(payload)),
      },
    ]);
  }
  const cidIndex = [...sharedCidByPlaintextHash.entries()].filter(([, entry]) => entry.until > now);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(temporary, JSON.stringify({ version: 1, entries, cidIndex }), {
      encoding: 'utf8',
      flush: true,
      mode: 0o600,
    });
    renameSync(temporary, file);
  } catch {
    try {
      unlinkSync(temporary);
    } catch {
      // Best-effort cleanup of temp file.
    }
  }
}

export async function flushIpfsEnvelopeCache() {
  if (envelopeSaveTimer) {
    clearTimeout(envelopeSaveTimer);
    envelopeSaveTimer = undefined;
  }
  await flushEnvelopeCacheNow();
}

function scheduleEnvelopeCacheSave() {
  if (!envelopeStoreFile || envelopeSaveTimer) return;
  envelopeSaveTimer = setTimeout(() => {
    envelopeSaveTimer = undefined;
    void flushEnvelopeCacheNow();
  }, ENVELOPE_SAVE_DELAY_MS);
  envelopeSaveTimer.unref?.();
}

function preserveCorruptEnvelopeCache(filePath: string, bytes: Buffer) {
  const backupPath = `${filePath}.corrupt-${Date.now()}-${randomUUID()}.bak`;
  const temporary = `${backupPath}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, bytes, { flag: 'wx', flush: true, mode: 0o600 });
    renameSync(temporary, backupPath);
  } catch {
    try {
      unlinkSync(temporary);
    } catch {
      // Best-effort cleanup.
    }
  }
}

function isValidEnvelopePayload(payload: unknown): payload is EncryptedCredentialPayload {
  const record = payload as Record<string, unknown> | null;
  return (
    !!record &&
    typeof record === 'object' &&
    record.version === 1 &&
    record.algorithm === 'aes-256-gcm' &&
    typeof record.iv === 'string' &&
    typeof record.authTag === 'string' &&
    typeof record.ciphertext === 'string'
  );
}

function isPersistedEnvelopeCache(value: unknown): value is {
  version: 1;
  entries: Array<[string, { payload: EncryptedCredentialPayload; until: number; bytes: number }]>;
  cidIndex?: Array<[string, { cid: string; payload: EncryptedCredentialPayload; until: number }]>;
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.entries)) return false;
  if (
    record.cidIndex !== undefined &&
    (!Array.isArray(record.cidIndex) ||
      !record.cidIndex.every((pair) => {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') return false;
        const item = pair[1] as Record<string, unknown> | null;
        return (
          !!item &&
          typeof item === 'object' &&
          !Array.isArray(item) &&
          typeof item.cid === 'string' &&
          typeof item.until === 'number' &&
          Number.isFinite(item.until) &&
          isValidEnvelopePayload(item.payload)
        );
      }))
  ) {
    return false;
  }
  return record.entries.every((item) => {
    if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string') return false;
    const entry = item[1] as Record<string, unknown> | null;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    if (typeof entry.until !== 'number' || !Number.isFinite(entry.until)) return false;
    if (typeof entry.bytes !== 'number' || !Number.isFinite(entry.bytes)) return false;
    return isValidEnvelopePayload(entry.payload);
  });
}

type DownloadState = {
  active: number;
  queue: Array<() => void>;
  pending: Map<string, Promise<EncryptedCredentialPayload>>;
  uploads: Map<string, { value: Promise<StoredEncryptedCredential>; until: number }>;
  cooldowns: Map<string, number>;
  metrics: {
    downloads: number;
    hits: number;
    deduplicated: number;
    uploadDeduplicated: number;
    quotaBlocked: number;
    evictions: number;
  };
};
// App-scoped, shared even when the runtime creates a short-lived store per operation.
// No decrypted records, keys, URLs or authorization decisions are retained here.
const downloadStates = new WeakMap<EncryptedEnvelopeCache, DownloadState>();
function downloadState(cache: EncryptedEnvelopeCache) {
  let state = downloadStates.get(cache);
  if (!state) {
    state = {
      active: 0,
      queue: [],
      pending: new Map(),
      uploads: new Map(),
      cooldowns: new Map(),
      metrics: {
        downloads: 0,
        hits: 0,
        deduplicated: 0,
        uploadDeduplicated: 0,
        quotaBlocked: 0,
        evictions: 0,
      },
    };
    downloadStates.set(cache, state);
  }
  return state;
}
const PLAINTEXT_MEMO_TTL_MS = 15_000;
const PLAINTEXT_MEMO_MAX_ENTRIES = 256;
const PLAINTEXT_MEMO_MAX_CHARS = 262_144;

export class IpfsEncryptedCredentialStore implements CredentialContentStore {
  // Immutable encrypted envelopes are cached. Authorization and hash/context checks remain in
  // their callers on every access. Decrypted text is memoized only briefly in this instance's
  // memory (never on disk, no authorization grants) so repeated warm reads skip AES-GCM work.
  private readonly envelopeReads: EncryptedEnvelopeCache;
  private readonly plaintextMemo = new Map<string, { text: string; until: number }>();
  private readonly cidIndex: Map<
    string,
    { cid: string; payload: EncryptedCredentialPayload; until: number }
  >;
  private readonly cacheScope: string;
  private readonly downloads: DownloadState;
  constructor(
    private readonly encryptionKey: Buffer,
    private readonly pinningApiUrl: string,
    private readonly pinningToken: string,
    private readonly gatewayUrl = 'https://gateway.pinata.cloud/ipfs',
    cache?: EncryptedEnvelopeCache,
    private readonly filebase?: FilebaseUploadConfiguration,
  ) {
    if (encryptionKey.length !== 32) throw new Error('Credential encryption key must be 32 bytes.');
    this.envelopeReads = cache ?? new Map();
    this.cidIndex =
      this.envelopeReads === sharedEnvelopeCache ? sharedCidByPlaintextHash : new Map();
    this.downloads = downloadState(this.envelopeReads);
    this.cacheScope = createHash('sha256')
      .update(encryptionKey)
      .update(JSON.stringify([gatewayUrl, pinningApiUrl, pinningToken, filebase]))
      .digest('hex');
  }

  async retrieveAndDecrypt(reference: string) {
    const memoKey = reference.replace(/^ipfs:\/\//, '');
    const memo = this.plaintextMemo.get(memoKey);
    if (memo && memo.until > Date.now()) return memo.text;
    this.plaintextMemo.delete(memoKey);
    const payload = await this.retrieveEnvelope(reference);
    try {
      const text = await this.decrypt(payload);
      if (text.length <= PLAINTEXT_MEMO_MAX_CHARS) {
        this.plaintextMemo.set(memoKey, { text, until: Date.now() + PLAINTEXT_MEMO_TTL_MS });
        while (this.plaintextMemo.size > PLAINTEXT_MEMO_MAX_ENTRIES) {
          const oldest = this.plaintextMemo.keys().next().value;
          if (oldest === undefined) break;
          this.plaintextMemo.delete(oldest);
        }
      }
      return text;
    } catch (error) {
      this.invalidateEnvelope(reference);
      throw error;
    }
  }

  invalidateEnvelope(reference: string) {
    const cid = reference.replace(/^ipfs:\/\//, '');
    this.plaintextMemo.delete(cid);
    // An invalidated CID must not be handed out again by the in-flight upload deduplication.
    this.downloads.uploads.clear();
    this.envelopeReads.delete(`${this.cacheScope}:${cid}`);
    for (const [plaintextKey, mapped] of this.cidIndex) {
      if (mapped.cid === cid && plaintextKey.startsWith(`${this.cacheScope}:`)) {
        this.cidIndex.delete(plaintextKey);
      }
    }
    if (this.envelopeReads === sharedEnvelopeCache) scheduleEnvelopeCacheSave();
  }

  /** Aggregate operational counters only; never includes content or identifiers. */
  retrievalMetrics() {
    return {
      ...this.downloads.metrics,
      entries: this.envelopeReads.size,
      pending: this.downloads.pending.size,
      bytes: [...this.envelopeReads.values()].reduce((sum, entry) => sum + (entry.bytes ?? 0), 0),
    };
  }

  async retrieveEnvelope(reference: string) {
    const cid = reference.replace(/^ipfs:\/\//, '');
    if (!/^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{20,})$/.test(cid))
      throw new Error('Invalid encrypted credential CID.');
    const cacheKey = `${this.cacheScope}:${cid}`;
    for (const [key, entry] of this.envelopeReads) {
      if (entry.until <= Date.now()) this.envelopeReads.delete(key);
    }
    const existing = this.envelopeReads.get(cacheKey);
    if (existing) {
      this.downloads.metrics.hits++;
      countRead('ipfsHits');
      this.envelopeReads.delete(cacheKey);
      this.envelopeReads.set(cacheKey, existing);
      return structuredClone(await existing.value);
    }
    const inFlight = this.downloads.pending.get(cacheKey);
    if (inFlight) {
      this.downloads.metrics.deduplicated++;
      countRead('ipfsDeduplicated');
      return structuredClone(await inFlight);
    }
    this.assertGatewayReady();
    if (this.downloads.pending.size >= 128)
      throw new CredentialRetrievalError(
        'IPFS_BUSY',
        'Content retrieval is busy. Please retry shortly.',
        503,
      );
    const pending = measureRead(
      'ipfs',
      () =>
        new Promise<EncryptedCredentialPayload>((resolve, reject) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const run = () => {
            clearTimeout(timer);
            this.downloads.active++;
            this.downloadEnvelope(cid)
              .then(resolve, reject)
              .finally(() => {
                this.downloads.active--;
                this.downloads.queue.shift()?.();
              });
          };
          if (this.downloads.active < 2) run();
          else {
            this.downloads.queue.push(run);
            timer = setTimeout(() => {
              const index = this.downloads.queue.indexOf(run);
              if (index >= 0) this.downloads.queue.splice(index, 1);
              reject(
                new CredentialRetrievalError(
                  'IPFS_BUSY',
                  'Content retrieval is busy. Please retry shortly.',
                  503,
                ),
              );
            }, 10_000);
          }
        }),
    );
    this.downloads.pending.set(cacheKey, pending);
    try {
      const result = await pending;
      this.recordCachedEnvelope(cid, result);
      return structuredClone(result);
    } finally {
      this.downloads.pending.delete(cacheKey);
    }
  }

  private assertGatewayReady() {
    const until = this.downloads.cooldowns.get(this.cacheScope) ?? 0;
    if (until > Date.now()) {
      this.downloads.metrics.quotaBlocked++;
      countRead('ipfsBlocked');
      throw new CredentialRetrievalError(
        'IPFS_RATE_LIMITED',
        'Content retrieval is temporarily limited by the storage provider. Retry after the cooldown.',
        429,
        until - Date.now(),
      );
    }
    this.downloads.cooldowns.delete(this.cacheScope);
  }

  private async downloadEnvelope(cid: string) {
    this.assertGatewayReady();
    countRead('ipfs');
    this.downloads.metrics.downloads++;
    let response: Response;
    try {
      response = await fetch(`${this.gatewayUrl.replace(/\/$/, '')}/${encodeURIComponent(cid)}`, {
        signal: AbortSignal.timeout(20000),
        redirect: 'error',
      });
    } catch {
      throw new CredentialRetrievalError(
        'IPFS_NETWORK_UNAVAILABLE',
        'The IPFS gateway is unreachable or timed out.',
      );
    }
    if (!response.ok) {
      const header = response.headers.get('Retry-After');
      const seconds = header === null ? NaN : Number(header);
      const retryMs =
        header === null
          ? 0
          : Number.isFinite(seconds)
            ? Math.max(0, seconds * 1000)
            : Math.max(0, Date.parse(header) - Date.now());
      if (
        response.status === 429 ||
        response.status === 402 ||
        (response.status === 503 && retryMs > 0)
      ) {
        const delay = Math.min(
          24 * 60 * 60 * 1000,
          Number.isFinite(retryMs) && retryMs > 0 ? retryMs : 60_000,
        );
        // Cooldowns are finite, configuration-scoped and shared across CIDs/callers.
        this.downloads.cooldowns.set(
          this.cacheScope,
          Math.max(this.downloads.cooldowns.get(this.cacheScope) ?? 0, Date.now() + delay),
        );
        if (this.downloads.cooldowns.size > 32)
          this.downloads.cooldowns.delete(this.downloads.cooldowns.keys().next().value!);
        throw new CredentialRetrievalError(
          'IPFS_RATE_LIMITED',
          'Content retrieval is temporarily limited by the storage provider. Retry after the cooldown.',
          response.status,
          delay,
        );
      }
      throw new CredentialRetrievalError(
        'IPFS_HTTP_UNAVAILABLE',
        'The pinned credential could not be retrieved from IPFS.',
        response.status,
      );
    }
    const contentLengthHeader = response.headers.get('content-length');
    const declaredBytes = contentLengthHeader === null ? NaN : Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_ENVELOPE_RESPONSE_BYTES) {
      await response.body?.cancel?.().catch(() => {});
      throw new CredentialRetrievalError(
        'IPFS_RESPONSE_TOO_LARGE',
        'The pinned content exceeds the maximum allowed size.',
        413,
      );
    }
    let rawText: string;
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_ENVELOPE_RESPONSE_BYTES) {
            await reader.cancel().catch(() => {});
            throw new CredentialRetrievalError(
              'IPFS_RESPONSE_TOO_LARGE',
              'The pinned content exceeds the maximum allowed size.',
              413,
            );
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      rawText = Buffer.concat(chunks, totalBytes).toString('utf8');
    } else {
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.byteLength > MAX_ENVELOPE_RESPONSE_BYTES)
        throw new CredentialRetrievalError(
          'IPFS_RESPONSE_TOO_LARGE',
          'The pinned content exceeds the maximum allowed size.',
          413,
        );
      rawText = buffer.toString('utf8');
    }
    const payload = JSON.parse(rawText) as EncryptedCredentialPayload;
    if (
      !payload ||
      payload.algorithm !== 'aes-256-gcm' ||
      payload.version !== 1 ||
      Buffer.from(payload.iv ?? '', 'base64').length !== 12 ||
      Buffer.from(payload.authTag ?? '', 'base64').length !== 16 ||
      typeof payload.ciphertext !== 'string'
    )
      throw new Error('The pinned encrypted credential envelope is invalid.');
    return {
      algorithm: payload.algorithm,
      version: payload.version,
      iv: payload.iv,
      authTag: payload.authTag,
      ciphertext: payload.ciphertext,
    };
  }

  private recordCachedEnvelope(cid: string, payload: EncryptedCredentialPayload) {
    const cacheKey = `${this.cacheScope}:${cid}`;
    const bytes = Buffer.byteLength(JSON.stringify(payload));
    if (bytes <= ENVELOPE_CACHE_LIMITS.entryBytes) {
      this.envelopeReads.set(cacheKey, {
        value: Promise.resolve(payload),
        until: Date.now() + ENVELOPE_CACHE_LIMITS.ttlMs,
        bytes,
      });
      let total = this.retrievalMetrics().bytes;
      for (const [key, entry] of this.envelopeReads) {
        if (
          this.envelopeReads.size <= ENVELOPE_CACHE_LIMITS.entries &&
          total <= ENVELOPE_CACHE_LIMITS.bytes
        )
          break;
        this.envelopeReads.delete(key);
        total -= entry.bytes ?? 0;
        this.downloads.metrics.evictions++;
      }
      if (this.envelopeReads === sharedEnvelopeCache) scheduleEnvelopeCacheSave();
    }
  }

  async encryptAndStore(serializedCredential: string, credentialId: string) {
    const plaintextKey = `${this.cacheScope}:${createHash('sha256').update(serializedCredential).digest('hex')}`;
    const known = this.cidIndex.get(plaintextKey);
    if (known && known.until > Date.now()) {
      return { cid: known.cid, payload: structuredClone(known.payload) };
    }
    if (known) this.cidIndex.delete(plaintextKey);
    const dedupKey = createHash('sha256')
      .update(this.cacheScope)
      .update('\0')
      .update(serializedCredential)
      .digest('hex');
    const now = Date.now();
    const existing = this.downloads.uploads.get(dedupKey);
    if (existing) {
      if (existing.until > now) {
        this.downloads.metrics.uploadDeduplicated++;
        return existing.value;
      }
      this.downloads.uploads.delete(dedupKey);
    }

    const work = (async (): Promise<StoredEncryptedCredential> => {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);
      const ciphertext = Buffer.concat([
        cipher.update(serializedCredential, 'utf8'),
        cipher.final(),
      ]);
      const payload: EncryptedCredentialPayload = {
        algorithm: 'aes-256-gcm',
        authTag: cipher.getAuthTag().toString('base64'),
        ciphertext: ciphertext.toString('base64'),
        iv: iv.toString('base64'),
        version: 1,
      };
      if (this.filebase) {
        const cid = await uploadFilebaseEnvelope(JSON.stringify(payload), this.filebase);
        return { cid, payload };
      }
      const form = new FormData();
      form.append(
        'file',
        new Blob([JSON.stringify(payload)], { type: 'application/json' }),
        `${credentialId.replace(/[^a-zA-Z0-9_-]/g, '_')}.encrypted.json`,
      );
      const response = await fetch(this.pinningApiUrl, {
        signal: AbortSignal.timeout(60000),
        body: form,
        headers: { Authorization: `Bearer ${this.pinningToken}` },
        method: 'POST',
      });
      if (!response.ok)
        throw new Error(`Encrypted credential pinning failed with HTTP ${response.status}.`);
      const result = (await response.json()) as Record<string, unknown>;
      const cid = result.IpfsHash ?? result.cid ?? result.Hash;
      if (typeof cid !== 'string' || !cid)
        throw new Error('The pinning provider did not return an IPFS CID.');
      return { cid, payload };
    })();

    const pending = work
      .then((stored) => {
        // Persisted plaintext-hash -> CID index so identical content is not uploaded again.
        if (Buffer.byteLength(JSON.stringify(stored.payload)) <= ENVELOPE_CACHE_LIMITS.entryBytes) {
          this.cidIndex.set(plaintextKey, {
            cid: stored.cid,
            payload: stored.payload,
            until: Date.now() + ENVELOPE_CACHE_LIMITS.ttlMs,
          });
          while (this.cidIndex.size > ENVELOPE_CACHE_LIMITS.entries) {
            const oldest = this.cidIndex.keys().next().value;
            if (!oldest) break;
            this.cidIndex.delete(oldest);
          }
          if (this.envelopeReads === sharedEnvelopeCache) scheduleEnvelopeCacheSave();
        }
        return stored;
      })
      .catch((error) => {
        const current = this.downloads.uploads.get(dedupKey);
        if (current?.value === pending) this.downloads.uploads.delete(dedupKey);
        throw error;
      });
    this.downloads.uploads.set(dedupKey, {
      value: pending,
      until: now + UPLOAD_DEDUP_LIMITS.ttlMs,
    });
    if (this.downloads.uploads.size > UPLOAD_DEDUP_LIMITS.entries) {
      const oldest = this.downloads.uploads.keys().next().value;
      if (oldest) this.downloads.uploads.delete(oldest);
    }
    return pending;
  }

  async decrypt(payload: EncryptedCredentialPayload) {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.encryptionKey,
      Buffer.from(payload.iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(payload.authTag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(payload.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  }
}
