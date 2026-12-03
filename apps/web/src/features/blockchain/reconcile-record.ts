import { authRequestScope } from '../auth/auth-request-scope';

const active = new Map<string, { promise: Promise<unknown>; signal: AbortSignal }>();
/** Bounded post-write reads only. Authorization stays in each endpoint, never this tracking layer. */
export function reconcileRecord<T>(
  operation: string,
  read: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  options: { pendingCode: string; message: string; delays?: number[] },
): Promise<T> {
  const scope = authRequestScope(),
    key = `${scope}:${operation}`;
  const existing = active.get(key);
  if (existing && !existing.signal.aborted) return existing.promise as Promise<T>;
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  const promise = (async () => {
    const delays = options.delays ?? [0, 1500, 3000, 5000, 8000, 12000, 15000, 15000];
    for (const delay of delays) {
      bounded.throwIfAborted();
      if (delay) await pause(delay, bounded);
      if (scope !== authRequestScope()) throw new Error('The wallet session changed.');
      try {
        const attemptSignal = AbortSignal.any([bounded, AbortSignal.timeout(10_000)]);
        const result = await abortableRead(read, attemptSignal);
        bounded.throwIfAborted();
        if (scope !== authRequestScope()) throw new Error('The wallet session changed.');
        return result;
      } catch (cause) {
        bounded.throwIfAborted();
        const error = cause as { status?: number; code?: string };
        if (
          error.status &&
          error.status < 500 &&
          !(error.status === 409 && error.code === options.pendingCode)
        )
          throw cause;
      }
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
