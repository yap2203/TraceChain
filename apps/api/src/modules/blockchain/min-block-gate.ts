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

export interface MinBlockGateOptions {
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
 * A GET carrying X-Min-Block (the block of a just-confirmed write) is answered 409 INDEX_UPDATING at once
 * while the confirmed event index is behind it. Never waits: the index lags ~24 s and clients abort at 10 s.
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
    response
      .status(409)
      .setHeader('Retry-After', String(RETRY_AFTER_SECONDS))
      .setHeader('Cache-Control', 'no-store')
      .json({
        code: 'INDEX_UPDATING',
        message: 'Confirmed records are still updating.',
        indexedBlock,
        minimumBlock: parsed.data,
      });
  };
}
