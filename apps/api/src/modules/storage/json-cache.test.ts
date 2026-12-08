import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { JsonCacheCorruptionError, readJsonCache } from './json-cache.js';

describe('JSON cache recovery', () => {
  let directory: string;

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('treats a missing cache as uninitialized without creating a file', async () => {
    directory = await mkdtemp(join(tmpdir(), 'tracechain-json-cache-'));
    const filePath = join(directory, 'cache.json');

    await expect(readJsonCache(filePath, () => ({}), isRecord)).resolves.toEqual({});
    await expect(readFile(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('backs up corrupt bytes before an explicit authoritative rebuild', async () => {
    directory = await mkdtemp(join(tmpdir(), 'tracechain-json-cache-'));
    const filePath = join(directory, 'cache.json');
    const original = Buffer.from('{truncated');
    await writeFile(filePath, original);

    await expect(
      readJsonCache(filePath, () => ({}), isRecord, { recoverCorrupt: true }),
    ).resolves.toEqual({});
    const backups = await readdir(directory);
    const backup = backups.find((name) => name.endsWith('.bak'));
    expect(backup).toBeDefined();
    await expect(readFile(join(directory, backup!))).resolves.toEqual(original);
  });

  it.each([
    ['zero-byte', Buffer.alloc(0)],
    ['whitespace-only', Buffer.from('  \n\t ')],
  ])('treats %s cache as uninitialized without creating a backup', async (_label, emptyBytes) => {
    directory = await mkdtemp(join(tmpdir(), 'tracechain-json-cache-'));
    const filePath = join(directory, 'cache.json');
    await writeFile(filePath, emptyBytes);

    await expect(readJsonCache(filePath, () => ({}), isRecord)).resolves.toEqual({});
    const files = await readdir(directory);
    expect(files.some((name) => name.endsWith('.bak'))).toBe(false);
  });

  it.each([
    ['malformed JSON', Buffer.from('{truncated')],
    ['invalid shape', Buffer.from('[]')],
  ])('preserves the original bytes before rejecting %s cache data', async (_label, original) => {
    directory = await mkdtemp(join(tmpdir(), 'tracechain-json-cache-'));
    const filePath = join(directory, 'cache.json');
    await writeFile(filePath, original);

    const error = await readJsonCache(filePath, () => ({}), isRecord).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(JsonCacheCorruptionError);
    expect(await readFile(filePath)).toEqual(original);
    expect(await readFile((error as JsonCacheCorruptionError).backupPath)).toEqual(original);
  });
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
