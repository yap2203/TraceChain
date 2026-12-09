import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  onEventIndexUpdate,
  type EventIndexUpdate,
  type StoredLog,
} from '../blockchain/contract-events.js';
import { tipReadBlock } from '../blockchain/read-timing.js';
import type { ChainRecord, OrdersGateway } from './orders.gateway.js';

/**
 * Local read model for order pages: public contract view results kept in memory (and in one
 * JSON file) and dropped only when a newly confirmed event names one of their identifiers.
 * Private payloads never pass through here; writes and checks always read the live chain.
 */

// shortcut: on-chain views that change with time alone (no event) can lag up to this; lower it if one does.
const MAX_AGE_MS = 10 * 60_000;
const SYNC_INTERVAL_MS = 5_000;
const FORCED_SYNC_MIN_INTERVAL_MS = 1_000;
const SAVE_DELAY_MS = 1_000;

export const READ_MODEL_LIMITS = {
  maxAgeMs: MAX_AGE_MS,
  maxEntries: 15_000,
} as const;

interface Entry {
  value: unknown;
  at: number;
  /** Identifier words (32-byte hex) in the call arguments; none means any new event drops it. */
  args: string[];
  /** bytes32 identifiers in the result, so a dropped transfer also drops reads about its batch. */
  results: string[];
}

const entries = new Map<string, Entry>();
const indexBlocks: Record<string, number> = {};
let epoch = 0;
let storeFile: string | undefined;
let scope: string | undefined;
let saveTimer: NodeJS.Timeout | undefined;

onEventIndexUpdate(applyIndexUpdate);

/** Loads the saved read model; call once at startup, before any event index is opened. */
export function configureReadModelStore(directory: string | undefined) {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  storeFile = directory ? join(directory, 'read-model', 'orders.json') : undefined;
  if (!storeFile) return;
  let bytes: Buffer;
  try {
    bytes = readFileSync(storeFile);
  } catch {
    // Missing files rebuild from the chain.
    return;
  }
  if (bytes.length === 0 || bytes.toString('utf8').trim().length === 0) {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    preserveCorruptReadModel(storeFile, bytes);
    return;
  }
  if (!isPersistedReadModel(parsed)) {
    preserveCorruptReadModel(storeFile, bytes);
    return;
  }
  scope = parsed.scope;
  Object.assign(indexBlocks, parsed.indexBlocks);
  for (const [key, entry] of parsed.entries) entries.set(key, entry);
  if (pruneEntries()) scheduleSave();
}

function preserveCorruptReadModel(filePath: string, bytes: Buffer) {
  const backupPath = `${filePath}.corrupt-${Date.now()}-${randomUUID()}.bak`;
  const temporary = `${backupPath}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, bytes, { flag: 'wx', flush: true, mode: 0o600 });
    renameSync(temporary, backupPath);
  } catch {
    try {
      unlinkSync(temporary);
    } catch {
      // Best-effort cleanup of temp file.
    }
  }
}

interface PersistedReadModel {
  version: 1;
  scope: string;
  indexBlocks: Record<string, number>;
  entries: [string, Entry][];
}

function isPersistedReadModel(value: unknown): value is PersistedReadModel {
  if (!isRecord(value) || value.version !== 1 || typeof value.scope !== 'string') return false;
  if (!isRecord(value.indexBlocks)) return false;
  if (
    !Object.values(value.indexBlocks).every(
      (block) => typeof block === 'number' && Number.isSafeInteger(block),
    )
  )
    return false;
  if (!Array.isArray(value.entries)) return false;
  return value.entries.every(
    (item) =>
      Array.isArray(item) &&
      item.length === 2 &&
      typeof item[0] === 'string' &&
      isReadModelEntry(item[1]),
  );
}

function isReadModelEntry(value: unknown): value is Entry {
  return (
    isRecord(value) &&
    typeof value.at === 'number' &&
    Number.isFinite(value.at) &&
    Array.isArray(value.args) &&
    value.args.every((arg) => typeof arg === 'string') &&
    Array.isArray(value.results) &&
    value.results.every((res) => typeof res === 'string')
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function pruneReadModel(now = Date.now()) {
  return pruneEntries(now);
}

function pruneEntries(now = Date.now()) {
  let removed = false;
  for (const [key, entry] of entries) {
    if (now - entry.at >= READ_MODEL_LIMITS.maxAgeMs) {
      entries.delete(key);
      removed = true;
    }
  }
  while (entries.size > READ_MODEL_LIMITS.maxEntries) {
    const oldestKey = entries.keys().next().value;
    if (oldestKey === undefined) break;
    entries.delete(oldestKey);
    removed = true;
  }
  return removed;
}

export function clearReadModel() {
  entries.clear();
  for (const key of Object.keys(indexBlocks)) delete indexBlocks[key];
  epoch++;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  scheduleSave();
}

/** Exported for tests; production updates arrive from the event index listener. */
export function applyIndexUpdate({ key, kind, block, logs }: EventIndexUpdate) {
  if (kind === 'reset') {
    entries.clear();
    epoch++;
    delete indexBlocks[key];
    return scheduleSave();
  }
  const known = indexBlocks[key];
  indexBlocks[key] = block;
  if (kind === 'restore') {
    // Entries saved before this index was ever seen cannot be checked against it.
    if (known === undefined) {
      if (entries.size) {
        entries.clear();
        epoch++;
      }
      return scheduleSave();
    }
    logs = logs.filter((log) => log.blockNumber > known);
  }
  if (logs.length) invalidate(logs);
  scheduleSave();
}

function invalidate(logs: readonly StoredLog[]) {
  epoch++; // reads still in flight may predate these events, so they are not stored
  const words = new Set<string>();
  for (const log of logs) {
    for (const topic of log.topics.slice(1)) words.add(topic.toLowerCase());
    for (let at = 2; at + 64 <= log.data.length; at += 64)
      words.add(`0x${log.data.slice(at, at + 64).toLowerCase()}`);
  }
  const related = new Set<string>();
  for (const [key, entry] of entries)
    if (!entry.args.length || entry.args.some((word) => words.has(word))) {
      entries.delete(key);
      for (const word of entry.results) related.add(word);
    }
  for (const [key, entry] of entries)
    if (entry.args.some((word) => related.has(word))) entries.delete(key);
}

function scheduleSave() {
  if (!storeFile || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    const file = storeFile!;
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      pruneEntries();
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(
        temporary,
        JSON.stringify({ version: 1, scope, indexBlocks, entries: [...entries] }),
        { encoding: 'utf8', flush: true, mode: 0o600 },
      );
      renameSync(temporary, file);
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // Best-effort cleanup of temp file.
      }
      // A failed save only costs re-reading after the next restart.
    }
  }, SAVE_DELAY_MS);
  saveTimer.unref?.();
}

function identifier(value: unknown) {
  if (typeof value !== 'string') return undefined;
  if (/^0x[0-9a-fA-F]{64}$/.test(value)) return value.toLowerCase();
  if (/^0x[0-9a-fA-F]{40}$/.test(value))
    return `0x${'0'.repeat(24)}${value.slice(2).toLowerCase()}`;
  return undefined;
}

function resultIdentifiers(value: unknown, found = new Set<string>()) {
  if (typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value))
    found.add(value.toLowerCase());
  else if (value && typeof value === 'object')
    for (const child of Object.values(value)) resultIdentifiers(child, found);
  return found;
}

type Mode = 'cached' | 'refresh';

/** Wraps the live gateway; only reads inside display() use the read model. */
export class ReadModelGateway implements OrdersGateway {
  private mode = new AsyncLocalStorage<Mode>();
  private inflight = new Map<string, Promise<unknown>>();
  private synced?: { at: number; promise?: Promise<void> };
  /** After a failed catch-up, no new scan starts until `until`; the wait doubles per consecutive failure. */
  private syncFailure?: { until: number; streak: number; error: unknown };

  constructor(private inner: OrdersGateway & { syncEvents(): Promise<void> }) {
    const current = `${inner.chainId}:${inner.address.toLowerCase()}`;
    if (scope !== current) {
      if (scope !== undefined) clearReadModel();
      scope = current;
    }
  }
  async credentialRegistryLinked() {
    return (await this.inner.credentialRegistryLinked?.()) ?? false;
  }
  get chainId() {
    return this.inner.chainId;
  }
  get address() {
    return this.inner.address;
  }
  assertDeployment() {
    return this.inner.assertDeployment?.() ?? Promise.resolve();
  }
  hasContract(name: string) {
    return this.inner.hasContract?.(name) ?? false;
  }
  actionIndexBlock() {
    return this.inner.actionIndexBlock?.();
  }
  /** Throttled and deduplicated catch-up, so repeated gate retries never pile up scans. */
  syncEvents() {
    return this.sync(true);
  }
  receiptEvent(contract: string, event: string, transactionHash: string) {
    return (
      this.inner.receiptEvent?.(contract, event, transactionHash) ?? Promise.resolve(undefined)
    );
  }
  events(contract: string, event: string, indexed?: unknown[]): Promise<ChainRecord[]> {
    return indexed
      ? this.inner.events(contract, event, indexed)
      : this.inner.events(contract, event);
  }
  prepare(actor: string, contract: string, method: string, args: unknown[], signal?: AbortSignal) {
    return signal
      ? this.inner.prepare(actor, contract, method, args, signal)
      : this.inner.prepare(actor, contract, method, args);
  }

  encode(contract: string, method: string, args: unknown[]) {
    return this.inner.encode(contract, method, args);
  }

  /**
   * `refresh: true` re-reads everything live. `'sync'` only forces the event index up to date (at most once a
   * second) and still serves entries the new events did not invalidate: enough to see a just-confirmed write
   * without re-reading every unrelated record.
   */
  async display<T>(build: () => Promise<T>, refresh: boolean | 'sync' = false): Promise<T> {
    if (tipReadBlock() !== undefined) return build();
    try {
      // A plain page read never waits on the 5 s event catch-up once an earlier one succeeded: the sync runs
      // behind it, and results the new events touch are dropped when it lands. Forced reads still wait.
      const hadSync = this.synced !== undefined && !this.synced.promise;
      const catchUp = this.sync(refresh !== false);
      if (refresh === false && hadSync) void catchUp.catch(() => undefined);
      else await catchUp;
    } catch {
      return build(); // cannot confirm the cache is current, so read the live chain
    }
    return this.mode.run(refresh === true ? 'refresh' : 'cached', build);
  }

  private sync(refresh = false) {
    if (this.synced?.promise) return this.synced.promise;
    // Repeated callers (gate retries from every tab) must not re-hit a provider that just failed.
    if (this.syncFailure && Date.now() < this.syncFailure.until)
      return Promise.reject(this.syncFailure.error);
    const minInterval = refresh ? FORCED_SYNC_MIN_INTERVAL_MS : SYNC_INTERVAL_MS;
    if (!this.synced || Date.now() - this.synced.at >= minInterval) {
      const promise = this.inner.syncEvents();
      this.synced = { at: Date.now(), promise };
      void promise.then(
        () => {
          this.syncFailure = undefined;
          if (this.synced?.promise === promise)
            this.synced = { at: Date.now(), promise: undefined };
        },
        (error: unknown) => {
          const streak = (this.syncFailure?.streak ?? 0) + 1;
          this.syncFailure = {
            until: Date.now() + Math.min(30_000, 2_000 * 2 ** (streak - 1)),
            streak,
            error,
          };
          if (this.synced?.promise === promise) this.synced = undefined;
        },
      );
      return promise;
    }
    return Promise.resolve();
  }

  async read(contract: string, method: string, args: unknown[] = []) {
    const mode = this.mode.getStore();
    if (!mode) return this.inner.read(contract, method, args);
    const key = `${contract}.${method}:${JSON.stringify(args, (_, value) =>
      typeof value === 'bigint' ? value.toString() : value,
    )}`;
    const entry = entries.get(key);
    if (mode === 'cached' && entry) {
      if (Date.now() - entry.at < READ_MODEL_LIMITS.maxAgeMs) {
        // Refresh LRU recency so actively used entries survive size-cap eviction.
        entries.delete(key);
        entries.set(key, entry);
        return structuredClone(entry.value);
      }
      entries.delete(key);
    }
    let pending = mode === 'cached' ? this.inflight.get(key) : undefined;
    if (!pending) {
      const started = epoch;
      const read = this.inner.read(contract, method, args).then((value) => {
        if (started === epoch) {
          entries.delete(key);
          entries.set(key, {
            value,
            at: Date.now(),
            args: args.map(identifier).filter((word): word is string => !!word),
            results: [...resultIdentifiers(value)],
          });
          pruneEntries();
          scheduleSave();
        }
        return value;
      });
      pending = read;
      this.inflight.set(key, read);
      void read.then(
        () => this.inflight.get(key) === read && this.inflight.delete(key),
        () => this.inflight.get(key) === read && this.inflight.delete(key),
      );
    }
    return structuredClone(await pending);
  }
}
