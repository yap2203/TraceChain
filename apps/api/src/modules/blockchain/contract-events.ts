import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readJsonCache, withJsonFileWrite, writeJsonAtomically } from '../storage/json-cache.js';
import { EventLog, Log, type BaseContract, type Provider } from 'ethers';
import { countRead, measureRead, tipReadContext } from './read-timing.js';
import { isRpcInternalError, isRpcLogRangeError } from './rpc-provider.js';

const DEFAULT_PAGE_SIZE = 5_000;
const deploymentBlocks = new WeakMap<Provider, Map<string, Promise<number>>>();
const scanners = new WeakMap<Provider, ProviderScanner>();
const warnedUnsetStartBlock = new Set<string>();
/** Read-only confirmed watermark of the existing verified indexes; never starts an RPC call. */
export function confirmedEventIndexBlock(provider: Provider): number | undefined {
  const indexes = [...(scanners.get(provider)?.indexes.values() ?? [])];
  if (!indexes.length || indexes.some((index) => !index.ready || !index.verified)) return undefined;
  return Math.min(...indexes.map((index) => index.lastProcessedBlock));
}

/** All contract indexes on one provider advance together through one multi-address log scan. */
interface ProviderScanner {
  indexes: Map<string, ContractIndex>;
  head?: { at: number; value: Promise<number> };
  scan?: Promise<void>;
}

/** Plain, JSON-safe copy of a confirmed log; public chain data only. */
export interface StoredLog {
  address: string;
  blockNumber: number;
  blockHash: string;
  transactionHash: string;
  transactionIndex: number;
  index: number;
  data: string;
  topics: string[];
  removed: boolean;
}

/** One index per contract: every event type shares the same paged scan. */
interface ContractIndex {
  address: string;
  key: string;
  local: boolean;
  ready: boolean;
  /** False after a disk restore until its checkpoint is re-checked against the chain. */
  verified: boolean;
  checkpointHash?: string;
  fromBlock: number;
  lastProcessedBlock: number;
  logs: StoredLog[];
  restored?: Promise<void>;
  saving?: Promise<void>;
}

let storeDirectory: string | undefined;

/** scan: newly confirmed logs; restore: the whole index loaded from disk; reset: history dropped. */
export interface EventIndexUpdate {
  key: string;
  kind: 'scan' | 'restore' | 'reset';
  block: number;
  logs: readonly StoredLog[];
}
const indexListeners = new Set<(update: EventIndexUpdate) => void>();

/** bytes32 words and 20-byte addresses named by logs, for targeted cache invalidation. */
export function extractLogIdentifiers(
  logs: ReadonlyArray<{ topics?: readonly string[]; data?: string }>,
) {
  const words = new Set<string>();
  const addresses = new Set<string>();
  for (const log of logs) {
    for (const topic of log.topics ?? []) {
      const clean = topic.toLowerCase();
      if (/^0x[0-9a-f]{64}$/.test(clean)) {
        words.add(clean);
        if (clean.startsWith('0x000000000000000000000000')) {
          addresses.add(`0x${clean.slice(26)}`);
        }
      }
    }
    if (typeof log.data === 'string' && /^0x[0-9a-f]{64,}$/i.test(log.data)) {
      const hex = log.data.slice(2).toLowerCase();
      for (let offset = 0; offset + 64 <= hex.length; offset += 64) {
        const word = `0x${hex.slice(offset, offset + 64)}`;
        words.add(word);
        if (word.startsWith('0x000000000000000000000000')) {
          addresses.add(`0x${word.slice(26)}`);
        }
      }
    }
  }
  return { words, addresses };
}

/** Lets read caches drop entries that newly confirmed events touch. */
export function onEventIndexUpdate(listener: (update: EventIndexUpdate) => void) {
  indexListeners.add(listener);
  return () => indexListeners.delete(listener);
}

function notifyIndex(update: EventIndexUpdate) {
  for (const listener of indexListeners)
    try {
      listener(update);
    } catch {
      // A failing cache listener must never break the event index itself.
    }
}

/** Enables the on-disk index so API restarts do not rescan history. Unset keeps it in memory. */
export function configureEventIndexStore(directory: string | undefined) {
  storeDirectory = directory;
}

/**
 * Read complete confirmed event history through an incremental per-contract index.
 * All filters on a contract share one scan; matching happens locally on the stored topics.
 */
export async function queryContractEvents(
  contract: BaseContract,
  event: Parameters<BaseContract['queryFilter']>[0],
) {
  const index = await syncContractEvents(contract);
  return matchingEvents(contract, contract.runner!.provider!, index.logs, await topicFilter(event));
}

/** Widest newest-block range a tip read scans past the index; the min-block gate allows no more. */
const MAX_TIP_TAIL_BLOCKS = 64;

/**
 * `queryContractEvents`, plus the logs up to the receipt block of a tip read, so a record created by the
 * caller's own confirmed write can be found. Opt in per call site: only record discovery may see blocks
 * shallower than the confirmation depth, never permission or login checks. The extra logs are not stored,
 * persisted or announced to index listeners.
 */
export async function queryTipContractEvents(
  contract: BaseContract,
  event: Parameters<BaseContract['queryFilter']>[0],
) {
  const index = await syncContractEvents(contract);
  const provider = contract.runner!.provider!;
  const tip = tipReadContext();
  let logs = index.logs;
  const from = index.lastProcessedBlock + 1;
  if (tip && tip.block >= from) {
    let tail = tip.tails.get(index.key) as Promise<StoredLog[]> | undefined;
    if (!tail) {
      const to = Math.min(tip.block, from + MAX_TIP_TAIL_BLOCKS - 1);
      // On an RPC error the answer is the confirmed history, as before.
      tail = readLogRange(provider, [index.address], from, to).catch(() => []);
      tip.tails.set(index.key, tail);
    }
    logs = deduplicateLogs([...logs, ...(await tail)]);
  }
  return matchingEvents(contract, provider, logs, await topicFilter(event));
}

/** Read-only readiness summary of the existing event indexes; never starts an RPC call. */
export function eventIndexReadiness(provider: Provider) {
  const scanner = scanners.get(provider);
  const indexes = [...(scanner?.indexes.values() ?? [])];
  return {
    ready:
      indexes.length > 0 &&
      indexes.every((index) => index.ready && index.verified) &&
      !scanner?.scan,
    syncing: Boolean(scanner?.scan) || indexes.some((index) => !index.ready),
    indexedContracts: indexes.length,
    confirmedBlock: confirmedEventIndexBlock(provider),
  };
}

/**
 * Registers all configured contracts together and warms their confirmed event indexes
 * in one coalesced multi-address scan. Concurrent requests join the same scan.
 */
export async function warmContractEventIndexes(provider: Provider, addresses: readonly string[]) {
  const unique = [...new Set(addresses.map((address) => address.trim()).filter(Boolean))];
  if (!unique.length) return [];
  let scanner = scanners.get(provider);
  if (!scanner) scanners.set(provider, (scanner = { indexes: new Map() }));
  const { confirmedHead, indexes } = await registerIndexes(provider, scanner, unique);
  while (indexes.some((index) => !current(index, confirmedHead))) {
    if (!scanner.scan) {
      const operation: Promise<void> = scanAll(provider, scanner, confirmedHead).finally(() =>
        clearScan(scanner, operation),
      );
      scanner.scan = operation;
    }
    await scanner.scan;
  }
  return indexes;
}

async function registerIndexes(
  provider: Provider,
  scanner: ProviderScanner,
  addresses: readonly string[],
) {
  const network = await provider.getNetwork();
  const local = network.chainId === 31_337n;
  const rawHead = await latestBlockNumber(provider, scanner, local);
  const confirmations = local ? 0 : integerEnvironment('CHAIN_EVENT_CONFIRMATIONS', 2, 0, 1_000);
  const confirmedHead = Math.max(0, rawHead - confirmations);
  const indexes = await Promise.all(
    addresses.map(async (rawAddress) => {
      const address = rawAddress.toLowerCase();
      const fromBlock = await eventStartBlock(
        provider,
        network.chainId,
        address,
        rawHead,
        confirmedHead,
        local,
      );
      const key = `${network.chainId}-${address}-${fromBlock}`;
      let index = scanner.indexes.get(key);
      if (!index) {
        const created: ContractIndex = {
          address,
          key,
          local,
          ready: false,
          verified: true,
          fromBlock,
          lastProcessedBlock: fromBlock - 1,
          logs: [],
        };
        created.restored = (
          !local && storeDirectory ? restoreIndex(created, key, storeDirectory) : Promise.resolve()
        ).then(() => {
          created.ready = true;
        });
        scanner.indexes.set(key, (index = created));
      }
      await index.restored;
      return index;
    }),
  );
  return { confirmedHead, indexes };
}

/** Brings a contract's index up to the confirmed head without decoding any events. */
export async function syncContractEvents(contract: BaseContract) {
  const provider = contract.runner?.provider;
  if (!provider) throw new Error('A blockchain provider is required to read contract events.');
  let scanner = scanners.get(provider);
  if (!scanner) scanners.set(provider, (scanner = { indexes: new Map() }));
  const address = await contract.getAddress();
  const { confirmedHead, indexes } = await registerIndexes(provider, scanner, [address]);
  const index = indexes[0]!;
  // Join a running scan when there is one; otherwise start a scan covering every ready index.
  while (!current(index, confirmedHead)) {
    if (!scanner.scan) {
      const operation: Promise<void> = scanAll(provider, scanner, confirmedHead).finally(() =>
        clearScan(scanner, operation),
      );
      scanner.scan = operation;
    }
    await scanner.scan;
  }
  return index;
}

/** Local chains can restart below the index, so they must match the head exactly. */
function current(index: ContractIndex, confirmedHead: number) {
  if (!index.verified) return false;
  return index.local
    ? index.lastProcessedBlock === confirmedHead
    : index.lastProcessedBlock >= Math.max(confirmedHead, index.fromBlock - 1);
}

function clearScan(scanner: ProviderScanner, operation: Promise<void>) {
  if (scanner.scan === operation) scanner.scan = undefined;
}

/** One head lookup serves every contract for a short window, so a page build asks once. */
async function latestBlockNumber(provider: Provider, scanner: ProviderScanner, local: boolean) {
  const ttl = local ? 0 : integerEnvironment('CHAIN_EVENT_HEAD_CACHE_MS', 3_000, 0, 60_000);
  if (ttl && scanner.head && Date.now() - scanner.head.at < ttl) return scanner.head.value;
  const transport = provider as Provider & {
    send?: (method: string, params: unknown[]) => Promise<unknown>;
  };
  const value = transport.send
    ? transport.send('eth_blockNumber', []).then((raw) => Number(BigInt(String(raw))))
    : provider.getBlockNumber();
  const head = { at: Date.now(), value };
  scanner.head = head;
  void value.catch(() => {
    if (scanner.head === head) scanner.head = undefined;
  });
  return value;
}

async function scanAll(provider: Provider, scanner: ProviderScanner, confirmedHead: number) {
  const members = [...scanner.indexes.values()].filter(
    (index) => index.ready && !current(index, confirmedHead),
  );
  const reset = (index: ContractIndex) => {
    resetIndex(index);
    notifyIndex({ key: index.key, kind: 'reset', block: index.lastProcessedBlock, logs: [] });
  };
  for (const index of members) if (confirmedHead < index.lastProcessedBlock) reset(index);
  // Indexes scanned together share a checkpoint, so one block lookup verifies all of them.
  const checkpoints = new Map<number, Promise<string | null | undefined>>();
  for (const index of members)
    if (index.lastProcessedBlock >= index.fromBlock && index.checkpointHash)
      if (!checkpoints.has(index.lastProcessedBlock))
        checkpoints.set(
          index.lastProcessedBlock,
          provider.getBlock(index.lastProcessedBlock).then((block) => block?.hash),
        );
  for (const index of members)
    if (index.lastProcessedBlock >= index.fromBlock && index.checkpointHash) {
      const hash = await checkpoints.get(index.lastProcessedBlock);
      if (!hash || hash !== index.checkpointHash) reset(index);
    }
  for (const index of members) index.verified = true;
  // Indexes at the same position share one multi-address scan; a newly seen one catches up alone.
  const groups = new Map<number, ContractIndex[]>();
  for (const index of members) {
    const start = Math.max(index.fromBlock, index.lastProcessedBlock + 1);
    if (start > confirmedHead) continue;
    groups.set(start, [...(groups.get(start) ?? []), index]);
  }
  if (!groups.size) return;
  const pageSize = integerEnvironment('CHAIN_EVENT_PAGE_SIZE', DEFAULT_PAGE_SIZE, 1, 100_000);
  // Commit each complete page so a later outage does not discard successful catch-up work.
  for (const [start, indexes] of groups) {
    for (let from = start; from <= confirmedHead; from += pageSize) {
      const to = Math.min(confirmedHead, from + pageSize - 1);
      const [logs, checkpoint] = await Promise.all([
        readLogRange(
          provider,
          indexes.map((index) => index.address),
          from,
          to,
        ),
        provider.getBlock(to),
      ]);
      if (!checkpoint?.hash && !indexes[0]!.local)
        throw new Error('The RPC provider did not return a confirmed block hash.');
      for (const index of indexes) {
        const additions = logs.filter((log) => log.address.toLowerCase() === index.address);
        index.logs = deduplicateLogs([...index.logs, ...additions]);
        index.lastProcessedBlock = to;
        index.checkpointHash = checkpoint?.hash ?? `local:${to}`;
        notifyIndex({ key: index.key, kind: 'scan', block: to, logs: additions });
        if (!index.local && storeDirectory) await persistIndex(index, index.key, storeDirectory);
      }
    }
  }
}

/** Halves a range the provider rejects for returning too many results. */
async function readLogRange(
  provider: Provider,
  addresses: string[],
  from: number,
  to: number,
): Promise<StoredLog[]> {
  countRead('scans');
  try {
    const page = await measureRead('scans', () =>
      provider.getLogs({
        address: addresses.length === 1 ? addresses[0] : addresses,
        fromBlock: from,
        toBlock: to,
      }),
    );
    return page.map(storedLog);
  } catch (cause) {
    if (addresses.length > 1 && isRpcInternalError(cause)) {
      const combined: StoredLog[] = [];
      for (const address of addresses) {
        combined.push(...(await readLogRange(provider, [address], from, to)));
      }
      return deduplicateLogs(combined);
    }
    if (to <= from || !isRpcLogRangeError(cause)) throw cause;
    const middle = Math.floor((from + to) / 2);
    return [
      ...(await readLogRange(provider, addresses, from, middle)),
      ...(await readLogRange(provider, addresses, middle + 1, to)),
    ];
  }
}

function storedLog(log: Log | EventLog): StoredLog {
  return {
    address: log.address,
    blockNumber: log.blockNumber,
    blockHash: log.blockHash,
    transactionHash: log.transactionHash,
    transactionIndex: log.transactionIndex,
    index: log.index,
    data: log.data,
    topics: [...(log.topics ?? [])],
    removed: Boolean(log.removed),
  };
}

async function topicFilter(event: Parameters<BaseContract['queryFilter']>[0]) {
  const candidate = event as unknown as {
    getTopicFilter?: () => Promise<Array<null | string | string[]>>;
    topics?: Array<null | string | string[]>;
  };
  return candidate.getTopicFilter ? await candidate.getTopicFilter() : (candidate.topics ?? []);
}

function sameTopic(left: string | undefined, right: string) {
  return !!left && left.toLowerCase() === right.toLowerCase();
}

function matchingEvents(
  contract: BaseContract,
  provider: Provider,
  logs: StoredLog[],
  filter: Array<null | string | string[]>,
) {
  return logs
    .filter((log) =>
      filter.every((expected, position) =>
        expected == null
          ? true
          : Array.isArray(expected)
            ? expected.some((topic) => sameTopic(log.topics[position], topic))
            : sameTopic(log.topics[position], expected),
      ),
    )
    .map((stored) => {
      const log = new Log(stored as never, provider);
      // Mirrors ethers' queryFilter: undecodable logs are returned as plain logs.
      try {
        const fragment = contract.interface.getEvent(stored.topics[0]!);
        return fragment ? new EventLog(log, contract.interface, fragment) : log;
      } catch {
        return log;
      }
    });
}

interface PersistedContractIndex {
  version: 1;
  fromBlock: number;
  lastProcessedBlock: number;
  checkpointHash: string;
  logs: StoredLog[];
}

async function restoreIndex(index: ContractIndex, key: string, directory: string) {
  const saved = await readJsonCache<PersistedContractIndex | undefined>(
    indexFile(directory, key),
    () => undefined,
    (value): value is PersistedContractIndex =>
      isPersistedContractIndex(value) && value.fromBlock === index.fromBlock,
    { recoverCorrupt: true },
  );
  if (!saved) return;
  // The checkpoint is re-verified against the chain before the next scan; a reorg rebuilds.
  index.lastProcessedBlock = saved.lastProcessedBlock;
  index.checkpointHash = saved.checkpointHash;
  index.verified = false;
  index.logs = saved.logs;
  notifyIndex({ key, kind: 'restore', block: index.lastProcessedBlock, logs: index.logs });
}

function isPersistedContractIndex(value: unknown): value is PersistedContractIndex {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.fromBlock === 'number' &&
    Number.isSafeInteger(value.fromBlock) &&
    typeof value.lastProcessedBlock === 'number' &&
    Number.isSafeInteger(value.lastProcessedBlock) &&
    value.lastProcessedBlock >= value.fromBlock - 1 &&
    typeof value.checkpointHash === 'string' &&
    Array.isArray(value.logs) &&
    value.logs.every(isStoredLog)
  );
}

function isStoredLog(value: unknown): value is StoredLog {
  return (
    isRecord(value) &&
    typeof value.address === 'string' &&
    Number.isSafeInteger(value.blockNumber) &&
    typeof value.blockHash === 'string' &&
    typeof value.transactionHash === 'string' &&
    Number.isSafeInteger(value.transactionIndex) &&
    Number.isSafeInteger(value.index) &&
    typeof value.data === 'string' &&
    Array.isArray(value.topics) &&
    value.topics.every((topic) => typeof topic === 'string') &&
    typeof value.removed === 'boolean'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function persistIndex(index: ContractIndex, key: string, directory: string) {
  const file = indexFile(directory, key);
  const snapshot = {
    version: 1,
    fromBlock: index.fromBlock,
    lastProcessedBlock: index.lastProcessedBlock,
    checkpointHash: index.checkpointHash,
    logs: index.logs,
  };
  const previous = index.saving ?? Promise.resolve();
  const saving = previous
    .catch(() => undefined)
    .then(() => withJsonFileWrite(file, () => writeJsonAtomically(file, snapshot)));
  index.saving = saving;
  await saving;
}

function indexFile(directory: string, key: string) {
  return join(directory, 'event-index', `${key}.json`);
}

async function findPersistedStartBlock(directory: string, chainId: bigint, address: string) {
  const prefix = `${chainId}-${address}-`;
  try {
    const files = await readdir(join(directory, 'event-index'));
    for (const file of files) {
      if (!file.startsWith(prefix) || !file.endsWith('.json')) continue;
      const blockText = file.slice(prefix.length, -'.json'.length);
      if (/^\d+$/.test(blockText)) return Number(blockText);
    }
  } catch {
    // No persisted event-index directory yet.
  }
  return undefined;
}

async function eventStartBlock(
  provider: Provider,
  chainId: bigint,
  address: string,
  rawHead: number,
  confirmedHead: number,
  local: boolean,
) {
  if (local) return 0;
  const configuredStart = process.env.CHAIN_EVENT_START_BLOCK?.trim();
  if (configuredStart) {
    const from = Number(configuredStart);
    if (!/^\d+$/.test(configuredStart) || !Number.isSafeInteger(from) || from > rawHead)
      throw new Error(
        'CHAIN_EVENT_START_BLOCK must be a valid block at or before the current chain head.',
      );
    return from;
  }
  if (storeDirectory) {
    const persisted = await findPersistedStartBlock(storeDirectory, chainId, address);
    if (persisted !== undefined && persisted <= rawHead) return persisted;
  }
  let cache = deploymentBlocks.get(provider);
  if (!cache) deploymentBlocks.set(provider, (cache = new Map()));
  if (!process.env.VITEST) {
    const key = address.toLowerCase();
    if (!warnedUnsetStartBlock.has(key)) {
      warnedUnsetStartBlock.add(key);
      console.warn(
        `[contract-events] CHAIN_EVENT_START_BLOCK is unset; discovering deployment block for ${key} via binary search. Set CHAIN_EVENT_START_BLOCK to speed up cold starts.`,
      );
    }
  }
  let lookup = cache.get(address);
  if (!lookup) {
    lookup = findDeploymentBlock(provider, address, confirmedHead);
    cache.set(address, lookup);
    void lookup.catch(() => {
      if (cache.get(address) === lookup) cache.delete(address);
    });
  }
  return lookup;
}

async function findDeploymentBlock(provider: Provider, address: string, latest: number) {
  if ((await provider.getCode(address, latest)) === '0x')
    throw new Error('The configured event contract is not deployed on this network.');
  let low = 0;
  let high = latest;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((await provider.getCode(address, middle)) === '0x') low = middle + 1;
    else high = middle;
  }
  return low;
}

function deduplicateLogs(logs: StoredLog[]) {
  const seen = new Set<string>();
  return logs
    .sort((left, right) =>
      left.blockNumber === right.blockNumber
        ? left.index - right.index
        : left.blockNumber - right.blockNumber,
    )
    .filter((log) => {
      const key = `${log.blockHash}:${log.transactionHash}:${log.index}:${log.blockNumber}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function resetIndex(index: ContractIndex) {
  index.checkpointHash = undefined;
  index.lastProcessedBlock = index.fromBlock - 1;
  index.logs = [];
}

function integerEnvironment(name: string, fallback: number, minimum: number, maximum: number) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum)
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}.`);
  return value;
}
