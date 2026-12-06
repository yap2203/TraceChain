import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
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
export class IpfsEncryptedCredentialStore implements CredentialContentStore {
  // Immutable encrypted envelopes only. Authorization, decryption and hash/context checks
  // remain in their callers on every access; no plaintext or authorization grants are cached.
  private readonly envelopeReads: EncryptedEnvelopeCache;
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
    this.downloads = downloadState(this.envelopeReads);
    this.cacheScope = createHash('sha256')
      .update(encryptionKey)
      .update(JSON.stringify([gatewayUrl, pinningApiUrl, pinningToken, filebase]))
      .digest('hex');
  }

  async retrieveAndDecrypt(reference: string) {
    const payload = await this.retrieveEnvelope(reference);
    try {
      return await this.decrypt(payload);
    } catch (error) {
      this.invalidateEnvelope(reference);
      throw error;
    }
  }

  invalidateEnvelope(reference: string) {
    this.envelopeReads.delete(`${this.cacheScope}:${reference.replace(/^ipfs:\/\//, '')}`);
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
      const bytes = Buffer.byteLength(JSON.stringify(result));
      if (bytes <= ENVELOPE_CACHE_LIMITS.entryBytes) {
        this.envelopeReads.set(cacheKey, {
          value: Promise.resolve(result),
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
      }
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
    const payload = (await response.json()) as EncryptedCredentialPayload;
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

  async encryptAndStore(serializedCredential: string, credentialId: string) {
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

    const pending = work.catch((error) => {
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
