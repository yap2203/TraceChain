import { describe, expect, it, vi } from 'vitest';
import type { Contract } from 'ethers';
import { credentialIdByHash } from './credential-id-cache.js';

const ID = `0x${'1'.repeat(64)}`;
const ZERO = `0x${'0'.repeat(64)}`;
const registry = (
  read: () => Promise<string>,
  target = '0xAbC0000000000000000000000000000000000001',
) =>
  ({ target, credentialIdByHash: vi.fn(read) }) as unknown as Contract & {
    credentialIdByHash: ReturnType<typeof vi.fn>;
  };

describe('credentialIdByHash cache', () => {
  it('remembers an issued id but keeps reading while unissued', async () => {
    const issued = registry(async () => ID);
    await credentialIdByHash(issued, '0xaa');
    await credentialIdByHash(issued, '0xAA');
    expect(issued.credentialIdByHash).toHaveBeenCalledTimes(1);

    const unissued = registry(async () => ZERO, '0xAbC0000000000000000000000000000000000002');
    await credentialIdByHash(unissued, '0xbb');
    await credentialIdByHash(unissued, '0xbb');
    expect(unissued.credentialIdByHash).toHaveBeenCalledTimes(2);
  });
});
