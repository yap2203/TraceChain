import type { RequestHandler } from 'express';
import { z } from 'zod';
import { runTipRead } from './read-timing.js';

/** What the gate needs from a chain reader; injected so tests can fake it. */
export interface MinBlockSource {
  /** Confirmed event-index block, or undefined while no verified index exists yet. */
  indexedBlock(): number | undefined;
  /** Starts (or joins) a bounded index catch-up. */
  sync(): Promise<unknown>;
}

export const MIN_BLOCK_HEADER = 'X-Min-Block';
/** A claimed receipt block further ahead than this cannot be a real recent write; it is refused a tip read. */
const MAX_TIP_AHEAD_BLOCKS = 64;

/**
 * How long a gated read may wait for the index before it is answered 409. Under the 10 s a client attempt may
 * allow, and it turns about eight 3 s client polls per write into two or three.
 */
export const INDEX_HOLD_MS = 6_000;
const HOLD_POLL_MS = 250;
/** While holding, ask the index to catch up again this often; the source throttles and shares the scan. */
const HOLD_SYNC_MS = 1_000;

export interface MinBlockGateOptions {
  /** Waits up to this long for the index to reach the block before answering 409. Default 0: answer at once. */
  holdMs?: number;
  /**
   * True for per-record GETs that read the record itself from chain state (not from the event index). While the
   * index is behind, such a request is served at the receipt block instead of answered 409, labelled
   * `X-Read-Source: tip` so the client treats it as provisional until the index proves the block.
   */
  tip?: (request: Parameters<RequestHandler>[0]) => boolean;
}
const RETRY_AFTER_SECONDS = 3;

const minBlockSchema = z
  .string()
  .regex(/^\d+$/, 'X-Min-Block must be a block number. Reload the page and try again.')
  .transform(Number)
  .pipe(
    z
      .number()
      .int()
      .nonnegative()
      .safe('X-Min-Block must be a block number. Reload the page and try again.'),
  );

/**
 * A GET carrying X-Min-Block (the block of a just-confirmed write) is answered 409 INDEX_UPDATING while the
 * confirmed event index is behind it. It waits at most `holdMs` (short of a client's 10 s abort) for the index to
 * catch up, then answers 409 and the client retries; the index itself lags ~24 s, so it is never waited out here.
 */
export function minBlockGate(
  resolve: () => MinBlockSource | undefined,
  options: MinBlockGateOptions = {},
): RequestHandler {
  return (request, response, next) => {
    const header = request.get(MIN_BLOCK_HEADER);
    // No cookie means no session: let the route answer 401 instead of making a signed-out client wait.
    if (request.method !== 'GET' || header === undefined || !request.headers.cookie) return next();
    const parsed = minBlockSchema.safeParse(header);
    if (!parsed.success) {
      response.status(400).json({
        error: { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message },
      });
      return;
    }
    let source: MinBlockSource | undefined;
    try {
      source = resolve();
    } catch {
      return next(); // cannot tell, so serve the read as before
    }
    if (!source) return next();
    let indexedBlock: number | undefined;
    try {
      indexedBlock = source.indexedBlock();
    } catch {
      return next();
    }
    if (indexedBlock !== undefined && indexedBlock >= parsed.data) {
      // Proof for the client that the index reached its block; without it the client keeps the block pending.
      response.setHeader('X-Index-Block', String(indexedBlock));
      return next();
    }
    source.sync().catch((error: unknown) => {
      console.warn(
        '[min-block-gate] index catch-up failed',
        error instanceof Error ? error.name : error,
      );
    });
    // shortcut: no index yet (cold start) cannot be waited on, since the handler itself builds it; serve as before.
    if (indexedBlock === undefined) return next();
    if (options.tip?.(request) && parsed.data <= indexedBlock + MAX_TIP_AHEAD_BLOCKS) {
      response.setHeader('X-Read-Source', 'tip');
      response.setHeader('X-Read-Block', String(parsed.data));
      response.setHeader('Cache-Control', 'no-store');
      return runTipRead(parsed.data, () => next());
    }
    const refuse = (retryAfterSeconds: number) =>
      response
        .status(409)
        .setHeader('Retry-After', String(retryAfterSeconds))
        .setHeader('Cache-Control', 'no-store')
        .json({
          code: 'INDEX_UPDATING',
          message: 'Confirmed records are still updating.',
          indexedBlock,
          minimumBlock: parsed.data,
        });
    const holdMs = options.holdMs ?? 0;
    if (!holdMs) {
      refuse(RETRY_AFTER_SECONDS);
      return;
    }
    const heldAt = Date.now();
    const deadline = heldAt + holdMs;
    let lastKick = heldAt;
    // Appended, so the route's own Server-Timing (RPC transports, queue, failover) keeps its entries.
    const timing = () => response.append('Server-Timing', `index-hold;dur=${Date.now() - heldAt}`);
    const timer = setInterval(() => {
      if (Date.now() - lastKick >= HOLD_SYNC_MS) {
        lastKick = Date.now();
        // The kick above ran once; without another one the index only moves if some other request starts a scan.
        source.sync().catch(() => undefined);
      }
      let current: number | undefined;
      try {
        current = source.indexedBlock();
      } catch {
        clearInterval(timer);
        next(); // cannot tell, so serve the read as before
        return;
      }
      if (current !== undefined && current >= parsed.data) {
        clearInterval(timer);
        response.setHeader('X-Index-Block', String(current));
        timing();
        next();
      } else if (Date.now() >= deadline) {
        clearInterval(timer);
        timing();
        refuse(1); // it has already waited; the client may ask again soon
      }
    }, HOLD_POLL_MS);
    // A client that gave up must not leave a timer polling behind it.
    response.once('close', () => clearInterval(timer));
  };
}
