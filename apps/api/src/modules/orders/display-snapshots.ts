import { tipReadBlock } from '../blockchain/read-timing.js';

export interface ReadModelState {
  updatedAt: string;
  stale: boolean;
  refreshing: boolean;
  refreshFailed: boolean;
}

/** Bounded, process-local display data. Callers must authorize before every read.
 * Never use these snapshots for action preflight, proof verification or stock allocation.
 */
export class DisplaySnapshots<T> {
  private entries = new Map<
    string,
    {
      value?: T;
      updatedAt?: number;
      pending?: Promise<T>;
      retryAt?: number;
      failed?: boolean;
    }
  >();

  constructor(
    private freshMs = 5_000,
    private maxAgeMs = 120_000,
  ) {}

  keys(): string[] {
    return [...this.entries.keys()];
  }

  invalidate(predicate?: (key: string) => boolean) {
    if (!predicate) {
      this.entries.clear();
      return;
    }
    for (const key of this.entries.keys()) {
      if (predicate(key)) this.entries.delete(key);
    }
  }

  invalidateWhere(predicate: (key: string, value: T | undefined) => boolean) {
    for (const [key, entry] of this.entries) {
      if (predicate(key, entry.value)) this.entries.delete(key);
    }
  }

  updateEntry(key: string, updater: (current: T) => T): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.value === undefined) return false;
    entry.value = structuredClone(updater(structuredClone(entry.value)));
    entry.updatedAt = Date.now();
    return true;
  }

  async get(key: string, load: () => Promise<T>, force = false) {
    if (tipReadBlock() !== undefined)
      return {
        value: await load(),
        readModel: {
          updatedAt: new Date().toISOString(),
          stale: false,
          refreshing: false,
          refreshFailed: false,
        } satisfies ReadModelState,
      };
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {};
      this.entries.set(key, entry);
      if (this.entries.size > 64) this.entries.delete(this.entries.keys().next().value!);
    }
    const age = entry.updatedAt === undefined ? Infinity : Date.now() - entry.updatedAt;
    const usable = entry.value !== undefined && age >= 0 && age < this.maxAgeMs;
    const start = () => {
      if (!entry.pending) {
        // Promise.resolve also captures synchronous loader failures.
        const pending = Promise.resolve().then(load);
        entry.pending = pending;
        void pending.then(
          (value) => {
            entry.value = structuredClone(value);
            entry.updatedAt = Date.now();
            entry.failed = false;
            entry.retryAt = undefined;
            entry.pending = undefined;
          },
          () => {
            entry.failed = true;
            entry.retryAt = Date.now() + this.freshMs;
            entry.pending = undefined;
          },
        );
      }
      return entry.pending;
    };
    // A forced read must not join a build that began before the caller's change.
    if (force && entry.pending) await entry.pending.catch(() => undefined);
    if (force || !usable) await start();
    else if (age >= this.freshMs && (entry.retryAt ?? 0) <= Date.now()) void start();
    return {
      value: structuredClone(entry.value!),
      readModel: {
        updatedAt: new Date(entry.updatedAt!).toISOString(),
        stale: Date.now() - entry.updatedAt! >= this.freshMs,
        refreshing: !!entry.pending,
        refreshFailed: !!entry.failed,
      } satisfies ReadModelState,
    };
  }
}
