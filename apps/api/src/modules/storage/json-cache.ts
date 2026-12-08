import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const writeQueues = new Map<string, Promise<void>>();

export class JsonCacheCorruptionError extends Error {
  readonly code = 'LOCAL_CACHE_CORRUPTED';

  constructor(
    readonly backupPath: string,
    cause?: unknown,
  ) {
    super('A local workflow cache was empty or corrupt. Its original bytes were preserved.', {
      cause,
    });
    this.name = 'JsonCacheCorruptionError';
  }
}

export class JsonCacheStorageError extends Error {
  readonly code = 'LOCAL_CACHE_UNAVAILABLE';

  constructor(message = 'Local workflow storage is unavailable.', cause?: unknown) {
    super(message, { cause });
    this.name = 'JsonCacheStorageError';
  }
}

export async function readJsonCache<T>(
  filePath: string,
  empty: () => T,
  validate: (value: unknown) => value is T,
  options: { recoverCorrupt?: boolean } = {},
): Promise<T> {
  let bytes: Buffer;
  try {
    bytes = await readFile(filePath);
  } catch (cause) {
    if (errorCode(cause) === 'ENOENT') return empty();
    throw new JsonCacheStorageError(undefined, cause);
  }

  if (bytes.length === 0 || bytes.toString('utf8').trim().length === 0) return empty();

  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (cause) {
    return corruptCache(filePath, bytes, empty, options, cause);
  }
  if (!validate(parsed)) return corruptCache(filePath, bytes, empty, options);
  return parsed;
}

export async function withJsonFileWrite<T>(
  filePath: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = resolve(filePath);
  const previous = writeQueues.get(key) ?? Promise.resolve();
  const write = previous.catch(() => undefined).then(operation);
  const tail = write.then(
    () => undefined,
    () => undefined,
  );
  writeQueues.set(key, tail);
  try {
    return await write;
  } finally {
    if (writeQueues.get(key) === tail) writeQueues.delete(key);
  }
}

export async function writeJsonAtomically(
  filePath: string,
  value: unknown,
  replacer?: (key: string, value: unknown) => unknown,
): Promise<void> {
  const temporary = filePath + '.' + process.pid + '.' + randomUUID() + '.tmp';
  try {
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(temporary, JSON.stringify(value, replacer as never, 2) + '\n', {
      encoding: 'utf8',
      flush: true,
      mode: 0o600,
    });
    await rename(temporary, filePath);
  } catch (cause) {
    await unlink(temporary).catch(() => undefined);
    throw new JsonCacheStorageError(undefined, cause);
  }
}

async function corruptCache<T>(
  filePath: string,
  bytes: Buffer,
  empty: () => T,
  options: { recoverCorrupt?: boolean },
  cause?: unknown,
): Promise<T> {
  const corruption = await preserveCorruptBytes(filePath, bytes, cause);
  if (options.recoverCorrupt) return empty();
  throw corruption;
}

async function preserveCorruptBytes(filePath: string, bytes: Buffer, cause?: unknown) {
  const backupPath = filePath + '.corrupt-' + Date.now() + '-' + randomUUID() + '.bak';
  const temporary = backupPath + '.' + process.pid + '.tmp';
  try {
    await writeFile(temporary, bytes, { flag: 'wx', flush: true, mode: 0o600 });
    await rename(temporary, backupPath);
  } catch (backupError) {
    await unlink(temporary).catch(() => undefined);
    throw new JsonCacheStorageError(
      'The corrupt local workflow cache could not be preserved; recovery was stopped.',
      backupError,
    );
  }
  return new JsonCacheCorruptionError(backupPath, cause);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}
