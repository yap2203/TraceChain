import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EventIndexUpdate } from './contract-events.js';

const listeners = vi.hoisted(() => [] as Array<(update: EventIndexUpdate) => void>);
vi.mock('./contract-events.js', async (original) => ({
  ...(await original<typeof import('./contract-events.js')>()),
  onEventIndexUpdate: (listener: (update: EventIndexUpdate) => void) => {
    listeners.push(listener);
    return () => undefined;
  },
}));

const {
  cachedDisplayRead,
  clearDisplayReadCache,
  configureDisplayReadCacheStore,
  flushDisplayReadCache,
  registerDisplayEventSync,
  withDisplayReadScope,
} = await import('./display-read-cache.js');
const word = (value: number) => `0x${value.toString(16).padStart(64, '0')}`;
const scan = (...topics: string[]): EventIndexUpdate => ({
  key: 'k',
  kind: 'scan',
  block: 1,
  logs: [{ topics, data: '0x' } as never],
});

describe('display-read-cache (CQRS display/write separation)', () => {
  afterEach(() => {
    clearDisplayReadCache();
  });

  it('always executes live reads outside withDisplayReadScope', async () => {
    let calls = 0;
    const load = vi.fn(async () => ({ count: ++calls }));

    const first = await cachedDisplayRead('chain:addr:getBatch:1', load);
    const second = await cachedDisplayRead('chain:addr:getBatch:1', load);

    expect(first).toEqual({ count: 1 });
    expect(second).toEqual({ count: 2 });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('caches reads and deduplicates concurrent calls inside withDisplayReadScope', async () => {
    let calls = 0;
    const load = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { count: ++calls };
    });

    const [a, b] = await withDisplayReadScope(() =>
      Promise.all([
        cachedDisplayRead('chain:addr:getBatch:2', load),
        cachedDisplayRead('chain:addr:getBatch:2', load),
      ]),
    );
    expect(a).toEqual({ count: 1 });
    expect(b).toEqual({ count: 1 });
    expect(a).not.toBe(b);
    expect(load).toHaveBeenCalledTimes(1);

    const third = await withDisplayReadScope(() =>
      cachedDisplayRead('chain:addr:getBatch:2', load),
    );
    expect(third).toEqual({ count: 1 });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('bypasses cache on refresh=true and clears on clearDisplayReadCache()', async () => {
    let calls = 0;
    const load = vi.fn(async () => ({ count: ++calls }));

    await withDisplayReadScope(() => cachedDisplayRead('chain:addr:getBatch:3', load));
    const refreshed = await withDisplayReadScope(
      () => cachedDisplayRead('chain:addr:getBatch:3', load),
      true,
    );
    expect(refreshed).toEqual({ count: 2 });
    expect(load).toHaveBeenCalledTimes(2);

    clearDisplayReadCache();
    const afterClear = await withDisplayReadScope(() =>
      cachedDisplayRead('chain:addr:getBatch:3', load),
    );
    expect(afterClear).toEqual({ count: 3 });
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('drops only entries that a new event identifies, plus unscoped reads', async () => {
    const load = vi.fn(async () => ({ ok: true }));
    const read = (key: string) => withDisplayReadScope(() => cachedDisplayRead(key, load));
    await read(`1:0xabc:getBatch:${word(1)}`);
    await read(`1:0xabc:getBatch:${word(2)}`);
    await read('1:0xabc:list');
    expect(load).toHaveBeenCalledTimes(3);

    for (const listener of listeners) listener(scan(word(1)));
    await read(`1:0xabc:getBatch:${word(2)}`);
    expect(load).toHaveBeenCalledTimes(3);
    await read(`1:0xabc:getBatch:${word(1)}`);
    await read('1:0xabc:list');
    expect(load).toHaveBeenCalledTimes(5);

    for (const listener of listeners) listener({ ...scan(), logs: [{ topics: [] } as never] });
    await read(`1:0xabc:getBatch:${word(2)}`);
    expect(load).toHaveBeenCalledTimes(6);
  });

  it('restores saved entries (including bigint values) after a restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'display-cache-'));
    try {
      configureDisplayReadCacheStore(directory);
      const key = `11155111:0xabc:getTransfer:${word(5)}`;
      await withDisplayReadScope(() => cachedDisplayRead(key, async () => ({ quantity: 7n })));
      await flushDisplayReadCache();
      expect(await readFile(join(directory, 'read-model', 'display.json'), 'utf8')).toContain(
        '__bigint',
      );

      // Empty memory without touching the saved file, as a restart does.
      clearDisplayReadCache();
      configureDisplayReadCacheStore(directory);
      const load = vi.fn(async () => ({ quantity: 0n }));
      expect(await withDisplayReadScope(() => cachedDisplayRead(key, load))).toEqual({
        quantity: 7n,
      });
      expect(load).not.toHaveBeenCalled();
    } finally {
      configureDisplayReadCacheStore(undefined);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('syncs the matching contract before serving cached views and goes live if it fails', async () => {
    const sync = vi.fn(async () => undefined);
    registerDisplayEventSync('77:0xsync:', sync);
    const load = vi.fn(async () => ({ ok: true }));
    const read = (key: string, refresh = false) =>
      withDisplayReadScope(() => cachedDisplayRead(key, load), refresh);

    await read('77:0xsync:getBatch:a');
    await read('77:0xsync:getBatch:a');
    expect(sync).toHaveBeenCalledTimes(1); // throttled
    await read('77:0xother:getBatch:a');
    expect(sync).toHaveBeenCalledTimes(1); // other contracts never trigger it

    const failing = vi.fn(async () => {
      throw new Error('rpc down');
    });
    registerDisplayEventSync('88:0xbad:', failing);
    await read('88:0xbad:getBatch:a');
    await read('88:0xbad:getBatch:a', true);
    expect(load).toHaveBeenCalledTimes(4); // 77 first, 0xother, then both 88 reads live
  });

  it('re-reads only recently read entries after an event, and readers see the fresh value', async () => {
    let version = 1;
    const load = vi.fn(async () => ({ version }));
    const read = (key: string) => withDisplayReadScope(() => cachedDisplayRead(key, load));
    const hot = `1:0xabc:getBatch:${word(11)}`;
    const cold = `1:0xabc:getBatch:${word(12)}`;
    await read(hot);
    await read(hot); // a second read marks it as in use
    await read(cold);
    expect(load).toHaveBeenCalledTimes(2);

    version = 2;
    for (const listener of listeners) listener(scan(word(11), word(12)));
    expect(load).toHaveBeenCalledTimes(3); // only the hot entry is re-read ahead
    expect(await read(hot)).toEqual({ version: 2 });
    expect(load).toHaveBeenCalledTimes(3); // served from the refreshed entry
    expect(await read(cold)).toEqual({ version: 2 }); // cold entry reloads on demand
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('does not cache a refresh that a newer event overtook', async () => {
    let version = 1;
    let release: (() => void) | undefined;
    const load = vi.fn(async () => {
      const seen = version;
      if (seen === 2) await new Promise<void>((resolve) => (release = resolve));
      return { version: seen };
    });
    const read = (key: string) => withDisplayReadScope(() => cachedDisplayRead(key, load));
    const key = `1:0xabc:getBatch:${word(21)}`;
    await read(key);
    await read(key);

    version = 2;
    for (const listener of listeners) listener(scan(word(21))); // starts a slow refresh
    version = 3;
    for (const listener of listeners) listener(scan(word(21))); // overtakes it
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await read(key)).toEqual({ version: 3 });
  });
});
