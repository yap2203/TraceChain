import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Interface, zeroPadValue, type BaseContract, type EventLog } from 'ethers';
import {
  configureEventIndexStore,
  queryContractEvents,
  queryTipContractEvents,
  syncContractEvents,
  confirmedEventIndexBlock,
  warmContractEventIndexes,
  eventIndexReadiness,
} from './contract-events.js';
import { runTipRead } from './read-timing.js';

const abi = new Interface([
  'event Supplied(address indexed supplier, uint256 amount)',
  'event Noted(uint256 value)',
]);
const supplierA = '0x1000000000000000000000000000000000000001';
const supplierB = '0x2000000000000000000000000000000000000002';
const suppliedTopic = abi.getEvent('Supplied')!.topicHash;
const notedTopic = abi.getEvent('Noted')!.topicHash;
const supplierAFilter = { topics: [suppliedTopic, zeroPadValue(supplierA, 32)] };
const notedFilter = { topics: [notedTopic] };

function encoded(name: 'Supplied' | 'Noted', values: unknown[], block: number, index: number) {
  const { data, topics } = abi.encodeEventLog(abi.getEvent(name)!, values);
  return {
    address: '0x00000000000000000000000000000000000000aa',
    blockNumber: block,
    blockHash: `0x${block.toString(16).padStart(64, '0')}`,
    transactionHash: `0x${(block * 10 + index).toString(16).padStart(64, '0')}`,
    transactionIndex: 0,
    index,
    data,
    topics,
    removed: false,
  };
}

function fixture(deployedAt = 12_000, chainId = 11155111n) {
  let tip = 24_005;
  let hashVersion = 1;
  // Each page holds one log per supplier plus one unrelated event.
  // Recorded as ['*', from, to] per scanned range; the provider receives one multi-address filter.
  const queryFilter = vi.fn(async (_filter: unknown, from: number, to: number) => {
    if (to - from + 1 > 10_000) throw new Error('RPC range exceeded');
    return [
      encoded('Supplied', [supplierA, from], from, 0),
      encoded('Supplied', [supplierB, from], from, 1),
      encoded('Noted', [to], to, 2),
    ];
  });
  const provider = {
    getBlockNumber: vi.fn(async () => tip),
    getNetwork: vi.fn(async () => ({ chainId })),
    getBlock: vi.fn(async (block: number) => ({ hash: `hash-${hashVersion}-${block}` })),
    getCode: vi.fn(async (_address: string, block: number) =>
      block >= deployedAt ? '0x1234' : '0x',
    ),
    getLogs: vi.fn(async (filter: { fromBlock: number; toBlock: number }) =>
      queryFilter('*', filter.fromBlock, filter.toBlock),
    ),
  };
  const contract = {
    runner: { provider },
    interface: abi,
    getAddress: async () => '0x00000000000000000000000000000000000000aa',
    queryFilter,
  } as unknown as BaseContract;
  return {
    provider,
    contract,
    queryFilter,
    setTip: (value: number) => {
      tip = value;
    },
    reorg: () => {
      hashVersion += 1;
    },
  };
}

describe('Tip read record discovery', () => {
  beforeEach(() => {
    vi.stubEnv('CHAIN_EVENT_START_BLOCK', '24000');
    vi.stubEnv('CHAIN_EVENT_CONFIRMATIONS', '2');
    vi.stubEnv('CHAIN_EVENT_HEAD_CACHE_MS', '0');
  });
  afterEach(() => vi.unstubAllEnvs());
  const blocks = (logs: unknown[]) => (logs as EventLog[]).map((log) => log.blockNumber);

  it('adds newest-block logs only inside a tip read and never stores them', async () => {
    const f = fixture();
    await queryContractEvents(f.contract, supplierAFilter);
    const seen = await runTipRead(24_005, async () => [
      await queryTipContractEvents(f.contract, supplierAFilter),
      await queryTipContractEvents(f.contract, notedFilter),
    ]);
    expect(blocks(seen[0]!)).toEqual([24_000, 24_004]);
    // The newest blocks are opt-in: a plain query stays confirmed-only even inside a tip read.
    expect(
      blocks(await runTipRead(24_005, () => queryContractEvents(f.contract, supplierAFilter))),
    ).toEqual([24_000]);
    // One tail scan serves every filter of the request.
    expect(f.provider.getLogs.mock.calls.map(([x]) => [x.fromBlock, x.toBlock])).toEqual([
      [24_000, 24_003],
      [24_004, 24_005],
    ]);
    expect(blocks(await queryTipContractEvents(f.contract, supplierAFilter))).toEqual([24_000]);
    expect(blocks(await queryContractEvents(f.contract, supplierAFilter))).toEqual([24_000]);
  });
  it('bounds the tail and falls back to confirmed history when it cannot be read', async () => {
    const f = fixture();
    await queryContractEvents(f.contract, supplierAFilter);
    await runTipRead(30_000, () => queryTipContractEvents(f.contract, supplierAFilter));
    expect(f.provider.getLogs.mock.calls.at(-1)![0]).toMatchObject({
      fromBlock: 24_004,
      toBlock: 24_067,
    });
    f.provider.getLogs.mockRejectedValueOnce(new Error('unavailable'));
    const logs = await runTipRead(24_005, () =>
      queryTipContractEvents(f.contract, supplierAFilter),
    );
    expect(blocks(logs)).toEqual([24_000]);
  });
});

describe('Public chain event pagination', () => {
  it('exposes only verified confirmed progress without another RPC call', async () => {
    const f = fixture();
    expect(confirmedEventIndexBlock(f.provider as any)).toBeUndefined();
    await queryContractEvents(f.contract, supplierAFilter);
    const requests = f.provider.getBlockNumber.mock.calls.length;
    expect(confirmedEventIndexBlock(f.provider as any)).toBe(24005);
    expect(f.provider.getBlockNumber).toHaveBeenCalledTimes(requests);
  });
  beforeEach(() => {
    vi.stubEnv('CHAIN_EVENT_START_BLOCK', '');
    vi.stubEnv('CHAIN_EVENT_CONFIRMATIONS', '0');
    vi.stubEnv('CHAIN_EVENT_HEAD_CACHE_MS', '0');
  });
  afterEach(() => vi.unstubAllEnvs());
  it('uses a configured deployment lower bound without historical code reads', async () => {
    vi.stubEnv('CHAIN_EVENT_START_BLOCK', '12000');
    const f = fixture();
    await queryContractEvents(f.contract, supplierAFilter);
    expect(f.provider.getCode).not.toHaveBeenCalled();
    expect(f.queryFilter.mock.calls[0]).toEqual(['*', 12_000, 16_999]);
  });
  it.each(['abc', '-1', '999999999999999999', '25000'])(
    'rejects an invalid start block: %s',
    async (value) => {
      vi.stubEnv('CHAIN_EVENT_START_BLOCK', value);
      const f = fixture();
      await expect(queryContractEvents(f.contract, supplierAFilter)).rejects.toThrow(
        'CHAIN_EVENT_START_BLOCK',
      );
      expect(f.queryFilter).not.toHaveBeenCalled();
    },
  );
  it('starts at creation, reads every block once in bounded pages and filters by topic', async () => {
    const f = fixture();
    const logs = (await queryContractEvents(f.contract, supplierAFilter)) as EventLog[];
    expect(f.queryFilter.mock.calls).toEqual([
      ['*', 12_000, 16_999],
      ['*', 17_000, 21_999],
      ['*', 22_000, 24_005],
    ]);
    expect(logs).toHaveLength(3);
    expect(logs.map((log) => log.args.supplier)).toEqual([supplierA, supplierA, supplierA]);
    expect(logs.map((log) => Number(log.args.amount))).toEqual([12_000, 17_000, 22_000]);
    expect(logs[0].eventName).toBe('Supplied');
  });
  it('resumes after a failed log page without rescanning completed pages', async () => {
    vi.stubEnv('CHAIN_EVENT_START_BLOCK', '12000');
    const f = fixture();
    const read = f.provider.getLogs.getMockImplementation()!;
    let fail = true;
    f.provider.getLogs.mockImplementation(async (filter) => {
      if (filter.fromBlock === 22000 && fail) {
        fail = false;
        throw new Error('All configured RPC providers are temporarily unavailable.');
      }
      return read(filter);
    });
    await expect(queryContractEvents(f.contract, supplierAFilter)).rejects.toThrow('unavailable');
    const logs = await queryContractEvents(f.contract, supplierAFilter);
    expect(logs).toHaveLength(3);
    expect(f.provider.getLogs.mock.calls.map(([filter]) => filter.fromBlock)).toEqual([
      12000, 17000, 22000, 22000,
    ]);
  });
  it('shares one contract scan across event types and filters', async () => {
    vi.stubEnv('CHAIN_EVENT_START_BLOCK', '12000');
    const f = fixture();
    await queryContractEvents(f.contract, supplierAFilter);
    const scans = f.queryFilter.mock.calls.length;
    const noted = (await queryContractEvents(f.contract, notedFilter)) as EventLog[];
    expect(f.queryFilter).toHaveBeenCalledTimes(scans);
    expect(noted.map((log) => Number(log.args.value))).toEqual([16_999, 21_999, 24_005]);
  });
  it('lets concurrent callers share a single refresh', async () => {
    vi.stubEnv('CHAIN_EVENT_START_BLOCK', '12000');
    const f = fixture();
    const [first, second] = await Promise.all([
      queryContractEvents(f.contract, supplierAFilter),
      queryContractEvents(f.contract, notedFilter),
    ]);
    expect(f.queryFilter).toHaveBeenCalledTimes(3);
    expect(first).toHaveLength(3);
    expect(second).toHaveLength(3);
  });
  it('caches creation lookup, but fetches new events on subsequent reads', async () => {
    const f = fixture();
    await queryContractEvents(f.contract, supplierAFilter);
    const calls = f.provider.getCode.mock.calls.length;
    f.setTip(25_000);
    await queryContractEvents(f.contract, supplierAFilter);
    expect(f.provider.getCode).toHaveBeenCalledTimes(calls);
    expect(f.queryFilter.mock.calls.at(-1)).toEqual(['*', 24_006, 25_000]);
  });
  it('propagates failed log reads instead of returning an empty inventory', async () => {
    const f = fixture();
    f.queryFilter.mockRejectedValueOnce(new Error('RPC unavailable'));
    await expect(queryContractEvents(f.contract, supplierAFilter)).rejects.toThrow(
      'RPC unavailable',
    );
  });
  it('retries a failed deployment lookup', async () => {
    const f = fixture();
    f.provider.getCode.mockRejectedValueOnce(new Error('RPC unavailable'));
    await expect(queryContractEvents(f.contract, supplierAFilter)).rejects.toThrow(
      'RPC unavailable',
    );
    await expect(queryContractEvents(f.contract, supplierAFilter)).resolves.toHaveLength(3);
  });
  it('rejects missing contracts', async () => {
    const f = fixture(30_000);
    await expect(queryContractEvents(f.contract, supplierAFilter)).rejects.toThrow('not deployed');
    expect(f.queryFilter).not.toHaveBeenCalled();
  });
  it('reads local chains from genesis without cached creation lookups after resets', async () => {
    const f = fixture(12_000, 31337n);
    await queryContractEvents(f.contract, supplierAFilter);
    f.setTip(4);
    await queryContractEvents(f.contract, supplierAFilter);
    expect(f.queryFilter.mock.calls.at(-1)).toEqual(['*', 0, 4]);
    expect(f.provider.getCode).not.toHaveBeenCalled();
  });
  it('reads only newly confirmed blocks after the initial index build', async () => {
    vi.stubEnv('CHAIN_EVENT_START_BLOCK', '12000');
    vi.stubEnv('CHAIN_EVENT_CONFIRMATIONS', '2');
    const f = fixture();
    await queryContractEvents(f.contract, supplierAFilter);
    expect(f.queryFilter.mock.calls.at(-1)).toEqual(['*', 22_000, 24_003]);
    f.setTip(24_008);
    await queryContractEvents(f.contract, supplierAFilter);
    expect(f.queryFilter.mock.calls.at(-1)).toEqual(['*', 24_004, 24_006]);
  });
  it('rebuilds the complete index when the confirmed checkpoint changes', async () => {
    vi.stubEnv('CHAIN_EVENT_START_BLOCK', '12000');
    const f = fixture();
    await queryContractEvents(f.contract, supplierAFilter);
    f.reorg();
    await queryContractEvents(f.contract, supplierAFilter);
    expect(f.queryFilter.mock.calls.at(-3)).toEqual(['*', 12_000, 16_999]);
  });
});

describe('Shared multi-contract scan', () => {
  const second = '0x00000000000000000000000000000000000000bb';
  beforeEach(() => {
    vi.stubEnv('CHAIN_EVENT_START_BLOCK', '24000');
    vi.stubEnv('CHAIN_EVENT_CONFIRMATIONS', '0');
  });
  afterEach(() => vi.unstubAllEnvs());
  function twoContracts() {
    const f = fixture();
    const other = {
      ...(f.contract as unknown as Record<string, unknown>),
      getAddress: async () => second,
    } as unknown as BaseContract;
    // Logs for both addresses arrive in one response and must be split by address.
    f.provider.getLogs.mockImplementation(async (filter: any) => {
      await f.queryFilter('*', filter.fromBlock, filter.toBlock);
      return [
        { ...encoded('Noted', [1], filter.toBlock, 0) },
        { ...encoded('Noted', [2], filter.toBlock, 1), address: second },
      ];
    });
    return { f, other };
  }

  it('advances every contract with one log request per new range', async () => {
    vi.stubEnv('CHAIN_EVENT_HEAD_CACHE_MS', '0');
    const { f, other } = twoContracts();
    await Promise.all([
      queryContractEvents(f.contract, notedFilter),
      queryContractEvents(other, notedFilter),
    ]);
    const before = f.provider.getLogs.mock.calls.length;
    f.setTip(24_010);
    const [a, b] = (await Promise.all([
      queryContractEvents(f.contract, notedFilter),
      queryContractEvents(other, notedFilter),
    ])) as EventLog[][];
    expect(f.provider.getLogs.mock.calls.length - before).toBe(1);
    expect(f.provider.getLogs.mock.calls.at(-1)![0]).toMatchObject({
      address: ['0x00000000000000000000000000000000000000aa', second],
      fromBlock: 24_006,
      toBlock: 24_010,
    });
    expect(a.map((log) => Number(log.args.value))).toEqual([1, 1]);
    expect(b.map((log) => Number(log.args.value))).toEqual([2, 2]);
  });

  it('asks for the chain head once per short window instead of once per contract', async () => {
    const { f, other } = twoContracts();
    await queryContractEvents(f.contract, notedFilter);
    await queryContractEvents(other, notedFilter);
    await queryContractEvents(f.contract, notedFilter);
    expect(f.provider.getBlockNumber).toHaveBeenCalledTimes(1);
  });

  it.each(['query returned more than 10000 results', 'block range exceeds limit'])(
    'halves a rejected range: %s',
    async (message) => {
      vi.stubEnv('CHAIN_EVENT_HEAD_CACHE_MS', '0');
      const f = fixture();
      f.provider.getLogs
        .mockRejectedValueOnce(new Error(message))
        .mockImplementation(async (filter: any) =>
          f.queryFilter('*', filter.fromBlock, filter.toBlock),
        );
      await queryContractEvents(f.contract, notedFilter);
      expect(f.queryFilter.mock.calls).toEqual([
        ['*', 24_000, 24_002],
        ['*', 24_003, 24_005],
      ]);
    },
  );
});

describe('Persisted contract event index', () => {
  let directory: string;
  beforeEach(async () => {
    vi.stubEnv('CHAIN_EVENT_START_BLOCK', '12000');
    vi.stubEnv('CHAIN_EVENT_CONFIRMATIONS', '0');
    vi.stubEnv('CHAIN_EVENT_HEAD_CACHE_MS', '0');
    directory = await mkdtemp(join(tmpdir(), 'tracechain-events-'));
    configureEventIndexStore(directory);
  });
  afterEach(async () => {
    configureEventIndexStore(undefined);
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });
  const savedFile = () =>
    join(
      directory,
      'event-index',
      '11155111-0x00000000000000000000000000000000000000aa-12000.json',
    );

  it('restores a saved index after a restart without rescanning history', async () => {
    const initial = fixture();
    await queryContractEvents(initial.contract, supplierAFilter);
    await (
      await syncContractEvents(initial.contract)
    ).saving;
    await vi.waitFor(() => expect(existsSync(savedFile())).toBe(true));
    const restarted = fixture();
    const logs = (await queryContractEvents(restarted.contract, supplierAFilter)) as EventLog[];
    expect(restarted.queryFilter).not.toHaveBeenCalled();
    expect(logs.map((log) => log.args.supplier)).toEqual([supplierA, supplierA, supplierA]);
  });
  it('rebuilds a saved index whose checkpoint no longer matches the chain', async () => {
    const initial = fixture();
    await queryContractEvents(initial.contract, supplierAFilter);
    await (
      await syncContractEvents(initial.contract)
    ).saving;
    await vi.waitFor(() => expect(existsSync(savedFile())).toBe(true));
    const restarted = fixture();
    restarted.reorg();
    await queryContractEvents(restarted.contract, supplierAFilter);
    await (
      await syncContractEvents(restarted.contract)
    ).saving;
    expect(restarted.queryFilter.mock.calls[0]).toEqual(['*', 12_000, 16_999]);
  });
  it('backs up a corrupt event index before rebuilding it from chain logs', async () => {
    await mkdir(join(directory, 'event-index'), { recursive: true });
    await writeFile(savedFile(), '{truncated');
    const restarted = fixture();
    const logs = (await queryContractEvents(restarted.contract, supplierAFilter)) as EventLog[];

    expect(logs).toHaveLength(3);
    expect(restarted.queryFilter).toHaveBeenCalled();
    const files = await readdir(join(directory, 'event-index'));
    const backup = files.find((name) => name.endsWith('.bak'));
    expect(backup).toBeDefined();
    await expect(readFile(join(directory, 'event-index', backup!))).resolves.toEqual(
      Buffer.from('{truncated'),
    );
    expect(JSON.parse(await readFile(savedFile(), 'utf8')).version).toBe(1);
  });

  it('never persists local development chains', async () => {
    await queryContractEvents(fixture(12_000, 31337n).contract, supplierAFilter);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(existsSync(join(directory, 'event-index'))).toBe(false);
  });

  it('warms configured contracts in one multi-address scan, coalesces concurrent reads and reports readiness', async () => {
    const f = fixture(12_000);
    const addr1 = '0x00000000000000000000000000000000000000aa';
    const addr2 = '0x00000000000000000000000000000000000000bb';
    let releaseLogs!: (value: unknown[]) => void;
    const origGetLogs = f.provider.getLogs;
    let calls = 0;
    f.provider.getLogs = vi.fn(async (filter: { address?: string | string[] }) => {
      calls++;
      if (calls === 1) {
        return new Promise((resolve) => {
          releaseLogs = resolve;
        }) as Promise<any>;
      }
      return origGetLogs(filter as any);
    }) as any;

    const secondContract = {
      ...f.contract,
      getAddress: async () => addr2,
    } as unknown as BaseContract;

    const warming = warmContractEventIndexes(f.provider as any, [addr1, addr2, addr1]);
    await vi.waitFor(() => expect(calls).toBe(1));
    expect(eventIndexReadiness(f.provider as any)).toMatchObject({
      ready: false,
      syncing: true,
      indexedContracts: 2,
    });
    const concurrentRead = queryContractEvents(secondContract, supplierAFilter);
    releaseLogs([]);
    const warmed = await Promise.all([warming, concurrentRead]);
    await Promise.all(warmed[0].map((index) => index.saving));

    // Both contracts warmed together in one 3-page multi-address pass (no separate second-contract scan).
    expect((f.provider.getLogs as any).mock.calls[0][0].address).toEqual([addr1, addr2]);
    expect(calls).toBe(3);
    expect(eventIndexReadiness(f.provider as any)).toMatchObject({
      ready: true,
      syncing: false,
      indexedContracts: 2,
      confirmedBlock: 24_005,
    });
  });

  it('restores non-local index from disk with 0 getCode calls and scans only new blocks incrementally', async () => {
    vi.stubEnv('CHAIN_EVENT_START_BLOCK', '');
    const first = fixture(12_000, 11155111n);
    const initialLogs = (await queryContractEvents(first.contract, supplierAFilter)) as EventLog[];
    expect(initialLogs).toHaveLength(3);
    const getCodeCallsBeforeRestart = first.provider.getCode.mock.calls.length;
    expect(getCodeCallsBeforeRestart).toBeGreaterThan(0);

    // Wait for background disk save to settle.
    await new Promise((resolve) => setTimeout(resolve, 60));

    // Simulate process restart at a slightly higher block head: should restore from disk with 0 getCode calls.
    const restarted = fixture(12_000, 11155111n);
    restarted.provider.getBlockNumber.mockResolvedValue(24_012);
    const restoredLogs = (await queryContractEvents(
      restarted.contract,
      supplierAFilter,
    )) as EventLog[];
    expect(restoredLogs).toHaveLength(4);
    expect(restarted.provider.getCode).not.toHaveBeenCalled();
    // Only the newly confirmed tail range should be queried (not from block 12_000).
    for (const call of restarted.queryFilter.mock.calls) {
      expect(call[1]).toBeGreaterThan(24_000);
    }
  });

  it('falls back from multi-address getLogs to per-address getLogs on -32603 internal error', async () => {
    const f = fixture(12_000);
    const addr1 = '0x00000000000000000000000000000000000000aa';
    const addr2 = '0x00000000000000000000000000000000000000bb';
    const origGetLogs = f.provider.getLogs;
    const addressArgs: Array<string | string[] | undefined> = [];
    f.provider.getLogs = vi.fn(async (filter: { address?: string | string[] }) => {
      addressArgs.push(filter.address);
      if (Array.isArray(filter.address)) {
        throw Object.assign(new Error('could not coalesce error'), {
          code: 'UNKNOWN_ERROR',
          error: { code: -32603, message: 'Internal error' },
        });
      }
      return origGetLogs(filter as any);
    }) as any;

    const warmed = await warmContractEventIndexes(f.provider as any, [addr1, addr2]);
    await Promise.all(warmed.map((index) => index.saving));

    expect(addressArgs[0]).toEqual([addr1, addr2]);
    expect(addressArgs).toContain(addr1);
    expect(addressArgs).toContain(addr2);
    expect(eventIndexReadiness(f.provider as any)).toMatchObject({
      ready: true,
      indexedContracts: 2,
      confirmedBlock: 24_005,
    });
  });
});
