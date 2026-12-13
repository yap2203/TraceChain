export interface UnavailableMetric {
  available: false;
  reason: string;
}

export type TimingMetric = number | UnavailableMetric;

export interface HttpTimingEntry {
  method: string;
  path: string;
  status: number | null;
  durationMs: number;
  serverTiming: string | UnavailableMetric;
  readBlock: number | UnavailableMetric;
  /** 'tip' when the server answered at the receipt block before the confirmed index reached it. */
  readSource?: string;
}

export interface ReconcileAttemptTiming {
  attempt: number;
  scheduledDelayMs: number;
  durationMs: number;
  outcome: 'visible' | 'pending' | 'error';
  requests: HttpTimingEntry[];
}

export interface TransactionTimingSummary {
  correlationId: string;
  workflow: string;
  outcome: 'complete' | 'failed' | 'pending_visibility';
  prepareMs: TimingMetric;
  prepareRequests: HttpTimingEntry[];
  walletApprovalMs: UnavailableMetric;
  walletApprovalAndBroadcastMs: TimingMetric;
  submissionToMinedReceiptMs: TimingMetric;
  receiptToVisibleMs: TimingMetric;
  totalMs: number;
  receiptBlock: number | UnavailableMetric;
  indexedReadBlock: number | UnavailableMetric;
  reconcileAttempts: ReconcileAttemptTiming[];
  /** Page reloads started after the change; one still running is added to this list when it answers. */
  refreshRequests: HttpTimingEntry[];
}

const TX_TIMING_STORAGE_KEY = 'tracechain:tx-timing';
const MAX_STORED_LOGS = 20;
const WALLET_APPROVAL_UNAVAILABLE: UnavailableMetric = {
  available: false,
  reason: 'EIP-1193 wallet API does not separate user approval from wallet broadcast',
};

let correlationSequence = 0;
let activeHttpBucket: HttpTimingEntry[] | undefined;
let pendingVisibilityTrace: TransactionTrace | undefined;

function roundMs(value: number): number {
  return Math.round(Math.max(0, value) * 10) / 10;
}

function unavailable(reason: string): UnavailableMetric {
  return { available: false, reason };
}

export function isTransactionTimingEnabled(): boolean {
  try {
    const globalFlag = (globalThis as { __TRACECHAIN_TX_TIMING__?: unknown })
      .__TRACECHAIN_TX_TIMING__;
    if (globalFlag === true) return true;
    const stored = globalThis.localStorage?.getItem(TX_TIMING_STORAGE_KEY);
    if (stored === '1' || stored === 'true') return true;
    const search = globalThis.location?.search;
    if (search) {
      const param = new URLSearchParams(search).get('txTiming');
      if (param === '1' || param === 'true') return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function sanitizePath(urlOrPath: string): string {
  try {
    const parsed = new URL(urlOrPath, 'https://tracechain.local');
    return parsed.pathname || '/';
  } catch {
    const withoutQuery = urlOrPath.split(/[?#]/)[0] ?? '/';
    return withoutQuery.replace(/^https?:\/\/[^/]+/i, '') || '/';
  }
}

export function parseServerTiming(header: string | null | undefined): {
  serverTiming: string | UnavailableMetric;
  readBlock: number | UnavailableMetric;
} {
  if (!header || !header.trim()) {
    return {
      serverTiming: unavailable('header_not_present_or_not_exposed_by_cors'),
      readBlock: unavailable('not_in_server_timing'),
    };
  }
  const sanitized = header.replace(/https?:\/\/[^\s,;"]+/gi, '[redacted-url]').trim();
  const blockMatch = /(?:^|[,\s])block;desc="?(\d+)"?/i.exec(sanitized);
  const readBlock = blockMatch ? Number(blockMatch[1]) : NaN;
  return {
    serverTiming: sanitized,
    readBlock: Number.isSafeInteger(readBlock) ? readBlock : unavailable('not_in_server_timing'),
  };
}

export function recordHttpTiming(input: {
  method: string;
  url: string;
  status: number | null;
  durationMs: number;
  serverTimingHeader: string | null;
  readSource?: string | null;
}) {
  if (!isTransactionTimingEnabled() || !activeHttpBucket) return;
  const parsed = parseServerTiming(input.serverTimingHeader);
  activeHttpBucket.push({
    method: input.method.toUpperCase(),
    path: sanitizePath(input.url),
    status: input.status,
    durationMs: roundMs(input.durationMs),
    serverTiming: parsed.serverTiming,
    readBlock: parsed.readBlock,
    ...(input.readSource ? { readSource: input.readSource } : {}),
  });
}

export async function withHttpCaptureBucket<T>(
  bucket: HttpTimingEntry[] | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  if (!bucket || !isTransactionTimingEnabled()) return operation();
  const previous = activeHttpBucket;
  activeHttpBucket = bucket;
  try {
    return await operation();
  } finally {
    activeHttpBucket = previous;
  }
}

export class TransactionTrace {
  readonly correlationId: string;
  readonly startedAt: number;
  readonly managed: boolean;
  private finished = false;
  private prepareMs: TimingMetric = unavailable('not_measured_in_this_caller');
  private readonly prepareRequests: HttpTimingEntry[] = [];
  private walletApprovalAndBroadcastMs: TimingMetric = unavailable('not_reached');
  private submissionToMinedReceiptMs: TimingMetric = unavailable('not_reached');
  private receiptToVisibleMs: TimingMetric = unavailable('not_measured');
  private receiptBlock: number | UnavailableMetric = unavailable('not_mined');
  private receiptAt: number | undefined;
  private readonly reconcileAttempts: ReconcileAttemptTiming[] = [];
  private readonly refreshRequests: HttpTimingEntry[] = [];

  constructor(
    readonly workflow: string,
    options?: { managed?: boolean },
  ) {
    correlationSequence += 1;
    this.correlationId = `tx-${Date.now().toString(36)}-${correlationSequence}`;
    this.startedAt = performance.now();
    this.managed = options?.managed === true;
  }

  async capturePrepare<T>(operation: () => Promise<T>): Promise<T> {
    const started = performance.now();
    try {
      return await withHttpCaptureBucket(this.prepareRequests, operation);
    } finally {
      this.prepareMs = roundMs(performance.now() - started);
    }
  }

  recordWalletApprovalAndBroadcast(durationMs: number) {
    this.walletApprovalAndBroadcastMs = roundMs(durationMs);
  }

  recordMinedReceipt(durationMs: number, blockNumber?: number) {
    this.submissionToMinedReceiptMs = roundMs(durationMs);
    this.receiptAt = performance.now();
    if (typeof blockNumber === 'number' && Number.isSafeInteger(blockNumber)) {
      this.receiptBlock = blockNumber;
    } else {
      this.receiptBlock = unavailable('receipt_block_unavailable');
    }
  }

  createAttemptBucket(): HttpTimingEntry[] {
    return [];
  }

  recordReconcileAttempt(entry: ReconcileAttemptTiming) {
    this.reconcileAttempts.push({
      ...entry,
      durationMs: roundMs(entry.durationMs),
    });
  }

  getRefreshBucket(): HttpTimingEntry[] {
    return this.refreshRequests;
  }

  markVisibleNow() {
    if (this.receiptAt !== undefined) {
      this.receiptToVisibleMs = roundMs(performance.now() - this.receiptAt);
    } else {
      this.receiptToVisibleMs = unavailable('receipt_timestamp_unavailable');
    }
  }

  markPendingVisibility(reason: string) {
    this.receiptToVisibleMs = unavailable(reason);
  }

  private latestIndexedReadBlock(): number | UnavailableMetric {
    const candidates: HttpTimingEntry[] = [
      ...this.reconcileAttempts.flatMap((attempt) => attempt.requests),
      ...this.refreshRequests,
    ];
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const block = candidates[i].readBlock;
      if (typeof block === 'number') return block;
    }
    return unavailable(
      candidates.length ? 'not_in_server_timing' : 'no_reconciliation_http_requests_recorded',
    );
  }

  finish(
    outcome: 'complete' | 'failed' | 'pending_visibility',
  ): TransactionTimingSummary | undefined {
    if (this.finished) return undefined;
    this.finished = true;
    if (pendingVisibilityTrace === this) {
      pendingVisibilityTrace = undefined;
    }
    const summary: TransactionTimingSummary = {
      correlationId: this.correlationId,
      workflow: this.workflow,
      outcome,
      prepareMs: this.prepareMs,
      prepareRequests: this.prepareRequests,
      walletApprovalMs: WALLET_APPROVAL_UNAVAILABLE,
      walletApprovalAndBroadcastMs: this.walletApprovalAndBroadcastMs,
      submissionToMinedReceiptMs: this.submissionToMinedReceiptMs,
      receiptToVisibleMs: this.receiptToVisibleMs,
      totalMs: roundMs(performance.now() - this.startedAt),
      receiptBlock: this.receiptBlock,
      indexedReadBlock: this.latestIndexedReadBlock(),
      reconcileAttempts: this.reconcileAttempts,
      refreshRequests: this.refreshRequests,
    };
    const globalObj = globalThis as { __TRACECHAIN_TX_TIMING_LOGS__?: TransactionTimingSummary[] };
    const logs = (globalObj.__TRACECHAIN_TX_TIMING_LOGS__ ??= []);
    logs.push(summary);
    if (logs.length > MAX_STORED_LOGS) logs.shift();
    console.info('[TraceChain tx-timing]', summary);
    return summary;
  }
}

export function beginTransactionTrace(
  workflow: string,
  options?: { managed?: boolean },
): TransactionTrace | undefined {
  if (!isTransactionTimingEnabled()) return undefined;
  return new TransactionTrace(workflow, options);
}

export function setPendingVisibilityTrace(trace: TransactionTrace | undefined) {
  if (!isTransactionTimingEnabled()) return;
  pendingVisibilityTrace = trace;
}

export function claimPendingVisibilityTrace(): TransactionTrace | undefined {
  if (!isTransactionTimingEnabled() || !pendingVisibilityTrace) return undefined;
  const trace = pendingVisibilityTrace;
  pendingVisibilityTrace = undefined;
  return trace;
}

export function resetTransactionTimingForTests() {
  correlationSequence = 0;
  activeHttpBucket = undefined;
  pendingVisibilityTrace = undefined;
  delete (globalThis as { __TRACECHAIN_TX_TIMING_LOGS__?: TransactionTimingSummary[] })
    .__TRACECHAIN_TX_TIMING_LOGS__;
}

/** fetch that records timing for the transaction trace when timing logs are enabled. */
export async function timedFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const started = isTransactionTimingEnabled() ? performance.now() : 0;
  const method = init.method ?? 'GET';
  try {
    const response = await fetch(url, init);
    if (started) {
      recordHttpTiming({
        method,
        url,
        status: response.status ?? null,
        durationMs: performance.now() - started,
        serverTimingHeader: response.headers?.get?.('Server-Timing') ?? null,
        readSource: response.headers?.get?.('X-Read-Source') ?? null,
      });
    }
    return response;
  } catch (cause) {
    if (started) {
      recordHttpTiming({
        method,
        url,
        status: null,
        durationMs: performance.now() - started,
        serverTimingHeader: null,
      });
    }
    throw cause;
  }
}
