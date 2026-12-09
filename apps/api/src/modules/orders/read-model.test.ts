import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DisplaySnapshots } from './display-snapshots.js';
import { extractLogIdentifiers, OrderSummaryReader } from './order-summaries.js';
import type { OrdersGateway } from './orders.gateway.js';
import {
  applyIndexUpdate,
  clearReadModel,
  configureReadModelStore,
  READ_MODEL_LIMITS,
  ReadModelGateway,
} from './read-model.js';

const order = `0x${'a1'.repeat(32)}`;
const other = `0x${'b2'.repeat(32)}`;
const batch = `0x${'c3'.repeat(32)}`;

function fakeGateway() {
  const state: Record<string, unknown> = {
    [`getOrder:${order}`]: { status: '1', batchId: batch },
    [`getOrder:${other}`]: { status: '1' },
    [`getBatch:${batch}`]: { available: '10' },
    policy: '1',
  };
  const read = vi.fn(async (_contract: string, method: string, args: unknown[] = []) =>
    structuredClone(state[args.length ? `${method}:${args[0]}` : method]),
  );
  return {
    state,
    read,
    inner: {
      chainId: 11155111,
      address: `0x${'1'.repeat(40)}`,
      read,
      events: vi.fn(async () => []),
      prepare: vi.fn(),
      syncEvents: vi.fn(async () => {}),
    },
  };
}

const scan = (topics: string[], data = '0x') =>
  applyIndexUpdate({
    key: 'k',
    kind: 'scan',
    block: 100,
    logs: [
      {
        address: '0x0',
        blockNumber: 100,
        blockHash: '0x',
        transactionHash: '0x',
        transactionIndex: 0,
        index: 0,
        data,
        topics: [`0x${'00'.repeat(32)}`, ...topics],
        removed: false,
      },
    ],
  });

afterEach(() => {
  clearReadModel();
  configureReadModelStore(undefined);
});

describe('ReadModelGateway', () => {
  it('serves repeat page reads from memory and keeps action reads live', async () => {
    const { inner, read } = fakeGateway();
    const gateway = new ReadModelGateway(inner);
    const page = () => gateway.display(() => gateway.read('orders', 'getOrder', [order]));
    expect(await page()).toEqual({ status: '1', batchId: batch });
    const copy = (await page()) as Record<string, unknown>;
    copy.status = 'mutated';
    expect(await page()).toEqual({ status: '1', batchId: batch });
    expect(read).toHaveBeenCalledTimes(1);
    await gateway.read('orders', 'getOrder', [order]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('sync mode forces the event sync but still serves entries no event invalidated, unlike refresh', async () => {
    vi.useFakeTimers();
    try {
      const { inner, read } = fakeGateway();
      const gateway = new ReadModelGateway(inner);
      const page = (mode?: boolean | 'sync') =>
        gateway.display(() => gateway.read('orders', 'getOrder', [order]), mode);
      await page();
      expect(read).toHaveBeenCalledTimes(1);
      expect(inner.syncEvents).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_500); // past the forced-sync interval, inside the normal one
      await page('sync');
      expect(inner.syncEvents).toHaveBeenCalledTimes(2); // the index was caught up
      expect(read).toHaveBeenCalledTimes(1); // and the cached record was served

      await vi.advanceTimersByTimeAsync(1_500);
      await page(true);
      expect(read).toHaveBeenCalledTimes(2); // refresh re-reads live
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-reads only what a confirmed event names, plus records linked by its result', async () => {
    const { inner, read, state } = fakeGateway();
    const gateway = new ReadModelGateway(inner);
    const reads = () =>
      gateway.display(() =>
        Promise.all([
          gateway.read('orders', 'getOrder', [order]),
          gateway.read('orders', 'getOrder', [other]),
          gateway.read('ingredients', 'getBatch', [batch]),
          gateway.read('orders', 'policy'),
        ]),
      );
    await reads();
    expect(read).toHaveBeenCalledTimes(4);
    state[`getOrder:${order}`] = { status: '2', batchId: batch };
    scan([order]);
    const [changed, untouched] = await reads();
    expect(changed).toEqual({ status: '2', batchId: batch });
    expect(untouched).toEqual({ status: '1' });
    // order, its batch and the no-argument policy flag are re-read; the other order is not.
    expect(read).toHaveBeenCalledTimes(7);
    expect(
      read.mock.calls.slice(4).filter((call) => call[1] === 'getOrder' && call[2]?.[0] === other),
    ).toHaveLength(0);
  });

  it('matches identifiers carried in event data, not only indexed topics', async () => {
    const { inner, read } = fakeGateway();
    const gateway = new ReadModelGateway(inner);
    const page = () => gateway.display(() => gateway.read('orders', 'getOrder', [other]));
    await page();
    scan([], `0x${'00'.repeat(32)}${other.slice(2)}`);
    await page();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('falls back to live reads when events cannot be synced, and refresh bypasses the cache', async () => {
    const { inner, read } = fakeGateway();
    const gateway = new ReadModelGateway(inner);
    const page = (refresh = false) =>
      gateway.display(() => gateway.read('orders', 'getOrder', [order]), refresh);
    await page();
    await page(true);
    expect(read).toHaveBeenCalledTimes(2);
    inner.syncEvents.mockRejectedValueOnce(new Error('rpc down'));
    const failing = new ReadModelGateway(inner);
    await failing.display(() => failing.read('orders', 'getOrder', [order]));
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('drops saved entries for events confirmed while the API was stopped', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'read-model-'));
    vi.useFakeTimers();
    try {
      configureReadModelStore(directory);
      const { inner, read } = fakeGateway();
      const gateway = new ReadModelGateway(inner);
      applyIndexUpdate({ key: 'k', kind: 'scan', block: 100, logs: [] });
      const both = (target: ReadModelGateway) =>
        target.display(() =>
          Promise.all([
            target.read('orders', 'getOrder', [order]),
            target.read('orders', 'getOrder', [other]),
          ]),
        );
      await both(gateway);
      await vi.advanceTimersByTimeAsync(1_500);
      // Simulate a restart: drop memory without overwriting the saved file.
      configureReadModelStore(undefined);
      clearReadModel();
      configureReadModelStore(directory);
      const restarted = new ReadModelGateway(inner);
      applyIndexUpdate({
        key: 'k',
        kind: 'restore',
        block: 120,
        logs: [
          {
            address: '0x0',
            blockNumber: 110,
            blockHash: '0x',
            transactionHash: '0x',
            transactionIndex: 0,
            index: 0,
            data: '0x',
            topics: [`0x${'00'.repeat(32)}`, order],
            removed: false,
          },
        ],
      });
      await both(restarted);
      // The untouched order comes from disk; only the one named by the missed event is re-read.
      expect(read).toHaveBeenCalledTimes(3);
      expect(read.mock.calls[2][2]).toEqual([order]);
    } finally {
      vi.useRealTimers();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('deduplicates concurrent syncs and allows forced sync after 1s without waiting 5s', async () => {
    vi.useFakeTimers();
    try {
      const { inner } = fakeGateway();
      const gateway = new ReadModelGateway(inner);
      await gateway.display(() => gateway.read('orders', 'getOrder', [order]), false);
      expect(inner.syncEvents).toHaveBeenCalledTimes(1);
      // Within 1s, even forced refresh reuses the recent sync.
      await gateway.display(() => gateway.read('orders', 'getOrder', [order]), true);
      expect(inner.syncEvents).toHaveBeenCalledTimes(1);
      // After 1.1s (<5s), forced refresh syncs again, while normal cached read does not.
      await vi.advanceTimersByTimeAsync(1_100);
      await gateway.display(() => gateway.read('orders', 'getOrder', [order]), false);
      expect(inner.syncEvents).toHaveBeenCalledTimes(1);
      await gateway.display(() => gateway.read('orders', 'getOrder', [order]), true);
      expect(inner.syncEvents).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates cached location reads on LocationUpdated while preserving unrelated entries', async () => {
    const location = `0x${'d4'.repeat(32)}`;
    const unrelated = `0x${'e5'.repeat(32)}`;
    const { inner, read } = fakeGateway();
    const gateway = new ReadModelGateway(inner);
    await gateway.display(
      () =>
        Promise.all([
          gateway.read('orders', 'locationDetailsCid', [location]),
          gateway.read('orders', 'locationDetailsCid', [unrelated]),
        ]),
      false,
    );
    expect(read).toHaveBeenCalledTimes(2);

    // LocationUpdated(bytes32 indexed location, bytes32 detailsHash) puts location in topics[1].
    scan([location]);
    await gateway.display(
      () =>
        Promise.all([
          gateway.read('orders', 'locationDetailsCid', [location]),
          gateway.read('orders', 'locationDetailsCid', [unrelated]),
        ]),
      false,
    );
    expect(read).toHaveBeenCalledTimes(3);
    expect(read.mock.calls[2][2]).toEqual([location]);
  });

  it('prunes expired entries, bounds size with LRU eviction, recovers active entries on restart, and bounds saved JSON', async () => {
    vi.useFakeTimers();
    const directory = mkdtempSync(join(tmpdir(), 'tracechain-read-model-lru-'));
    try {
      configureReadModelStore(directory);
      const { inner, read } = fakeGateway();
      const gateway = new ReadModelGateway(inner);

      // Seed an entry that will expire, and another that will be refreshed (LRU).
      const expiringId = `0x${'11'.repeat(32)}`;
      const hotId = `0x${'22'.repeat(32)}`;
      await gateway.display(() => gateway.read('orders', 'getOrder', [expiringId]), false);
      await vi.advanceTimersByTimeAsync(READ_MODEL_LIMITS.maxAgeMs - 60_000);
      await gateway.display(() => gateway.read('orders', 'getOrder', [hotId]), false);

      // Advance past expiringId TTL, then fill beyond maxEntries while touching hotId.
      await vi.advanceTimersByTimeAsync(61_000);
      await gateway.display(() => gateway.read('orders', 'getOrder', [hotId]), false);
      const readsBeforeGrow = read.mock.calls.length;
      const totalUnique = READ_MODEL_LIMITS.maxEntries + 500;
      await gateway.display(async () => {
        for (let i = 0; i < totalUnique; i++) {
          const idHex = `0x${i.toString(16).padStart(64, '0')}`;
          await gateway.read('orders', 'getOrder', [idHex]);
        }
      }, false);
      // Touch hotId again: if it stayed near the tail or was refreshed, verify bounded size.
      await vi.advanceTimersByTimeAsync(1_100);
      const saved = JSON.parse(readFileSync(join(directory, 'read-model', 'orders.json'), 'utf8'));
      expect(saved.entries.length).toBeLessThanOrEqual(READ_MODEL_LIMITS.maxEntries);
      expect(saved.entries.some(([k]: [string]) => k.includes(expiringId))).toBe(false);

      // Restart recovery restores persisted entries without re-reading the chain.
      configureReadModelStore(directory);
      const restarted = new ReadModelGateway(inner);
      const newestId = `0x${(totalUnique - 1).toString(16).padStart(64, '0')}`;
      const callsBeforeRestart = read.mock.calls.length;
      await restarted.display(() => restarted.read('orders', 'getOrder', [newestId]), false);
      expect(read.mock.calls.length).toBe(callsBeforeRestart);

      // Measure memory & saved JSON size for 2,500 unique reads.
      const savedBytes = readFileSync(join(directory, 'read-model', 'orders.json')).byteLength;
      console.info(
        JSON.stringify({
          benchmark: 'read-model-bounded-2500',
          uniqueReads: totalUnique,
          retainedEntries: saved.entries.length,
          savedBytes,
          heapUsedMb: Math.round((process.memoryUsage().heapUsed / 1024 / 1024) * 10) / 10,
          callsAdded: read.mock.calls.length - readsBeforeGrow,
        }),
      );
    } finally {
      vi.useRealTimers();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it('rebuilds cleanly from the chain when read-model cache is empty without creating a backup', async () => {
    vi.useFakeTimers();
    const directory = mkdtempSync(join(tmpdir(), 'read-model-empty-'));
    try {
      mkdirSync(join(directory, 'read-model'), { recursive: true });
      const filePath = join(directory, 'read-model', 'orders.json');
      writeFileSync(filePath, Buffer.alloc(0));

      configureReadModelStore(directory);
      const backups = readdirSync(join(directory, 'read-model')).filter((name) =>
        name.endsWith('.bak'),
      );
      expect(backups).toHaveLength(0);

      const { inner, read } = fakeGateway();
      const gateway = new ReadModelGateway(inner);
      await expect(
        gateway.display(() => gateway.read('orders', 'getOrder', [order])),
      ).resolves.toEqual({ status: '1', batchId: batch });
      expect(read).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_100);
      const rebuilt = JSON.parse(readFileSync(filePath, 'utf8'));
      expect(rebuilt.version).toBe(1);
      expect(rebuilt.entries).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['malformed', Buffer.from('{truncated')],
    ['invalid-shape', Buffer.from(JSON.stringify({ version: 1, scope: 123, entries: 'bad' }))],
  ])(
    'preserves %s read-model cache bytes in a backup and rebuilds from the chain',
    async (_label, corruptBytes) => {
      vi.useFakeTimers();
      const directory = mkdtempSync(join(tmpdir(), 'read-model-corrupt-'));
      try {
        mkdirSync(join(directory, 'read-model'), { recursive: true });
        const filePath = join(directory, 'read-model', 'orders.json');
        writeFileSync(filePath, corruptBytes);

        configureReadModelStore(directory);
        const backups = readdirSync(join(directory, 'read-model')).filter((name) =>
          name.endsWith('.bak'),
        );
        expect(backups).toHaveLength(1);
        expect(readFileSync(join(directory, 'read-model', backups[0]!))).toEqual(corruptBytes);

        const { inner, read } = fakeGateway();
        const gateway = new ReadModelGateway(inner);
        await expect(
          gateway.display(() => gateway.read('orders', 'getOrder', [order])),
        ).resolves.toEqual({ status: '1', batchId: batch });
        expect(read).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1_100);
        const rebuilt = JSON.parse(readFileSync(filePath, 'utf8'));
        expect(rebuilt.version).toBe(1);
        expect(rebuilt.entries).toHaveLength(1);
      } finally {
        vi.useRealTimers();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('supports targeted DisplaySnapshots invalidation and incremental OrderSummaryReader row patching', async () => {
    const snapshots = new DisplaySnapshots<{ status: string; actor: string }>();
    await snapshots.get('11155111:0xapp:0xalice:MANUFACTURER', async () => ({
      status: 'OPEN',
      actor: 'alice',
    }));
    await snapshots.get('11155111:0xapp:0xbob:SUPPLIER', async () => ({
      status: 'OPEN',
      actor: 'bob',
    }));

    expect(
      snapshots.updateEntry('11155111:0xapp:0xalice:MANUFACTURER', (current) => ({
        ...current,
        status: 'APPROVED',
      })),
    ).toBe(true);
    const aliceUpdated = await snapshots.get('11155111:0xapp:0xalice:MANUFACTURER', async () => {
      throw new Error('should not rebuild');
    });
    expect(aliceUpdated.value.status).toBe('APPROVED');

    const aliceTopic = `0x000000000000000000000000${'a'.repeat(40)}`;
    const bobKey = '11155111:0xapp:0xbob:SUPPLIER';
    const { addresses, words } = extractLogIdentifiers([
      { topics: ['0x' + '0'.repeat(64), aliceTopic], data: order },
    ]);
    expect(addresses.has(`0x${'a'.repeat(40)}`)).toBe(true);
    expect(words.has(order.toLowerCase())).toBe(true);

    snapshots.invalidateWhere((key) => key.includes('0xalice'));
    expect(snapshots.keys()).toEqual([bobKey]);

    const gateway = {
      chainId: 11155111,
      address: `0x${'1'.repeat(40)}`,
      read: vi.fn(),
      queryEvents: vi.fn(async () => [{ args: { orderId: order } }]),
      readOrder: vi.fn(),
    } as unknown as OrdersGateway;
    const reader = new OrderSummaryReader(gateway);
    const actor = `0x${'2'.repeat(40)}`;
    // Seed snapshot directly via private snapshots helper using actions/list mock path or updateEntry:
    const seededSnapshots = (
      reader as unknown as {
        snapshots: DisplaySnapshots<Array<{ orderId: string; status: string }>>;
      }
    ).snapshots;
    await seededSnapshots.get(
      `11155111:${'0x' + '1'.repeat(40)}:${actor}:MANUFACTURER`,
      async () => [
        { orderId: order, status: '1' },
        { orderId: other, status: '1' },
      ],
    );
    const patchedCount = reader.applyOrderPatch(order, (row) => ({ ...row, status: '2' }));
    expect(patchedCount).toBe(1);
    const afterPatch = await seededSnapshots.get(
      `11155111:${'0x' + '1'.repeat(40)}:${actor}:MANUFACTURER`,
      async () => {
        throw new Error('should not rebuild');
      },
    );
    expect(afterPatch.value).toEqual([
      { orderId: order, status: '2' },
      { orderId: other, status: '1' },
    ]);
  });

  it('forwards receiptEvent and actionIndexBlock through ReadModelGateway', async () => {
    const { inner } = fakeGateway();
    const receiptEvent = vi.fn(async () => ({ location: order, company: other }));
    const actionIndexBlock = vi.fn(() => 42);
    const gateway = new ReadModelGateway({
      ...inner,
      receiptEvent,
      actionIndexBlock,
    });

    expect(gateway.actionIndexBlock()).toBe(42);
    expect(actionIndexBlock).toHaveBeenCalledTimes(1);

    const decoded = await gateway.receiptEvent('orders', 'LocationRegistered', '0xtx');
    expect(decoded).toEqual({ location: order, company: other });
    expect(receiptEvent).toHaveBeenCalledWith('orders', 'LocationRegistered', '0xtx');
  });
});
