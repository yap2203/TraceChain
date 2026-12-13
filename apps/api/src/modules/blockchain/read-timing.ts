import { AsyncLocalStorage } from 'node:async_hooks';

type Counts = {
  rpc: number;
  scans: number;
  ipfs: number;
  ipfsHits: number;
  ipfsDeduplicated: number;
  ipfsBlocked: number;
  failovers: number;
  endpointLabels: Set<string>;
  confirmedBlock?: number;
  pinReads: boolean;
  req: number;
  label: string;
  startedAt: number;
  durations: Record<'queue' | 'rpc' | 'scans' | 'ipfs' | 'backoff', number>;
};
const context = new AsyncLocalStorage<Counts>();
/**
 * A per-record read made right after the caller's own confirmed write, before the confirmed event index
 * reaches it. It reads chain state at the receipt block and must never touch or fill a display cache: this
 * data is shallower than the confirmation depth and is shown only as provisional.
 */
const tipStore = new AsyncLocalStorage<{ block: number; tails: Map<string, Promise<unknown>> }>();
export const runTipRead = <T>(block: number, operation: () => T): T =>
  tipStore.run({ block, tails: new Map() }, operation);
export const tipReadBlock = () => tipStore.getStore()?.block;
/** The current tip read, if any; `tails` shares one newest-block log read per contract within it. */
export const tipReadContext = () => tipStore.getStore();
export function recordReadDuration(kind: keyof Counts['durations'], milliseconds: number) {
  const counts = context.getStore();
  if (counts) counts.durations[kind] += Math.max(0, milliseconds);
}
export async function measureRead<T>(
  kind: 'scans' | 'ipfs',
  operation: () => Promise<T>,
): Promise<T> {
  const started = performance.now();
  try {
    return await operation();
  } finally {
    recordReadDuration(kind, performance.now() - started);
  }
}
export function countRead(
  kind: 'rpc' | 'scans' | 'ipfs' | 'ipfsHits' | 'ipfsDeduplicated' | 'ipfsBlocked',
) {
  const counts = context.getStore();
  if (counts && typeof counts[kind] === 'number') (counts[kind] as number)++;
}
export function recordRpcEndpoint(label: string, failedOver = false) {
  const counts = context.getStore();
  if (!counts) return;
  counts.endpointLabels.add(label);
  if (failedOver) counts.failovers++;
}
/** True inside a timed page-load request, where reads share one block a few confirmations behind head. */
export function pinsConfirmedReads() {
  return context.getStore()?.pinReads === true;
}
/**
 * Runs `operation` against the newest chain state, even inside a page load or tip read. For role checks.
 * Server-Timing counts for these calls are not reliable: the queue timer may belong to another request.
 */
export const readsCurrentState = <T>(operation: () => T): T => context.exit(operation);
export function currentConfirmedReadBlock() {
  return context.getStore()?.confirmedBlock;
}
export function setConfirmedReadBlock(block: number) {
  const counts = context.getStore();
  if (counts) counts.confirmedBlock = block;
}
let requestSequence = 0;
/** Request id, label and start for diagnostic RPC logs; undefined outside a timed request. */
export function currentReadContext() {
  const counts = context.getStore();
  return counts
    ? {
        req: counts.req,
        label: counts.label,
        ordinal: counts.rpc,
        offsetMs: performance.now() - counts.startedAt,
      }
    : undefined;
}
// pinReads: only page loads use the confirmed snapshot; actions must check the newest state.
export async function timeOrderRead<T>(
  operation: () => Promise<T>,
  pinReads = true,
  label = 'request',
) {
  const counts: Counts = {
    rpc: 0,
    scans: 0,
    ipfs: 0,
    ipfsHits: 0,
    ipfsDeduplicated: 0,
    ipfsBlocked: 0,
    failovers: 0,
    endpointLabels: new Set(),
    ...(tipReadBlock() === undefined ? {} : { confirmedBlock: tipReadBlock() }),
    pinReads: pinReads || tipReadBlock() !== undefined,
    req: ++requestSequence,
    label,
    startedAt: performance.now(),
    durations: { queue: 0, rpc: 0, scans: 0, ipfs: 0, backoff: 0 },
  };
  const started = performance.now();
  const result = await context.run(counts, operation);
  const elapsedMs = performance.now() - started;
  return {
    result,
    measurements: {
      elapsedMs,
      rpcTransports: counts.rpc,
      ...counts.durations,
      logPages: counts.scans,
    },
    header: `orders;dur=${elapsedMs.toFixed(1)}, rpc;desc="${counts.rpc} transports";dur=${counts.durations.rpc.toFixed(1)}, queue;dur=${counts.durations.queue.toFixed(1)}, backoff;dur=${counts.durations.backoff.toFixed(1)}, scans;desc="${counts.scans} log pages";dur=${counts.durations.scans.toFixed(1)}, ipfs;desc="${counts.ipfs} downloads";dur=${counts.durations.ipfs.toFixed(1)}, ipfs_cache;desc="${counts.ipfsHits} hits ${counts.ipfsDeduplicated} shared ${counts.ipfsBlocked} blocked", failover;desc="${counts.failovers > 0 ? 'yes' : 'no'}", endpoints;desc="${[...counts.endpointLabels].join('+') || 'none'}"${counts.confirmedBlock === undefined ? '' : `, block;desc="${counts.confirmedBlock}"`}`,
  };
}
