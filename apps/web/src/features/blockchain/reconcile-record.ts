import { authRequestScope } from '../auth/auth-request-scope';
import {
  claimPendingVisibilityTrace,
  withHttpCaptureBucket,
  type TransactionTrace,
} from './transaction-timing';

/** Default polling schedule (about 60 s); the event index can trail a confirmed write by ~30 s. */
export const RECONCILE_DELAYS = [0, 1500, 3000, 5000, 8000, 12000, 15000, 15000];
const active = new Map<string, { promise: Promise<unknown>; signal: AbortSignal }>();
/** Bounded post-write reads only. Authorization stays in each endpoint, never this tracking layer. */
export function reconcileRecord<T>(
  operation: string,
  read: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  options: {
    pendingCode: string;
    message: string;
    delays?: number[];
    trace?: TransactionTrace;
  },
): Promise<T> {
  const scope = authRequestScope(),
    key = `${scope}:${operation}`;
  const existing = active.get(key);
  if (existing && !existing.signal.aborted) return existing.promise as Promise<T>;
  const claimedTrace = options.trace ? undefined : claimPendingVisibilityTrace();
  const trace = options.trace ?? claimedTrace;
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  const promise = (async () => {
    const delays = options.delays ?? RECONCILE_DELAYS;
    for (let index = 0; index < delays.length; index += 1) {
      const delay = delays[index];
      bounded.throwIfAborted();
      if (delay) await pause(delay, bounded);
      if (scope !== authRequestScope()) throw new Error('The wallet session changed.');
      const attemptBucket = trace?.createAttemptBucket();
      const attemptStarted = trace ? performance.now() : 0;
      try {
        const attemptSignal = AbortSignal.any([bounded, AbortSignal.timeout(10_000)]);
        const result = await withHttpCaptureBucket(attemptBucket, () =>
          abortableRead(read, attemptSignal),
        );
        bounded.throwIfAborted();
        if (scope !== authRequestScope()) throw new Error('The wallet session changed.');
        trace?.recordReconcileAttempt({
          attempt: index + 1,
          scheduledDelayMs: delay,
          durationMs: performance.now() - attemptStarted,
          outcome: 'visible',
          requests: attemptBucket ?? [],
        });
        if (claimedTrace) {
          claimedTrace.markVisibleNow();
          claimedTrace.finish('complete');
        }
        return result;
      } catch (cause) {
        bounded.throwIfAborted();
        const error = cause as { status?: number; code?: string };
        const isPending = error.status === 409 && error.code === options.pendingCode;
        trace?.recordReconcileAttempt({
          attempt: index + 1,
          scheduledDelayMs: delay,
          durationMs: performance.now() - attemptStarted,
          outcome: isPending ? 'pending' : 'error',
          requests: attemptBucket ?? [],
        });
        if (error.status && error.status < 500 && !isPending) {
          if (claimedTrace) {
            claimedTrace.markPendingVisibility('reconcile_failed');
            claimedTrace.finish('failed');
          }
          throw cause;
        }
      }
    }
    if (claimedTrace) {
      claimedTrace.markPendingVisibility('reconcile_timed_out');
      claimedTrace.finish('pending_visibility');
    }
    throw new Error(options.message);
  })().finally(() => {
    if (active.get(key)?.promise === promise) active.delete(key);
  });
  active.set(key, { promise, signal: bounded });
  return promise;
}
function abortableRead<T>(read: (signal: AbortSignal) => Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const cancelled = () => reject(signal.reason);
    signal.addEventListener('abort', cancelled, { once: true });
    if (signal.aborted) {
      cancelled();
      return;
    }
    void read(signal)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', cancelled));
  });
}
function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const cancelled = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancelled);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancelled);
      resolve();
    }, ms);
    signal.addEventListener('abort', cancelled, { once: true });
    if (signal.aborted) cancelled();
  });
}
