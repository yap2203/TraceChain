import type { Contract } from 'ethers';

const ids = new Map<string, string>();
const MAX_ENTRIES = 1000;

/**
 * `CredentialRegistry.credentialIdByHash` is write-once and never deleted, so a non-zero id is
 * permanent. Zero (not yet issued) is never remembered, and status is always read live.
 */
export async function credentialIdByHash(registry: Contract, hash: string): Promise<string> {
  const target = typeof registry.target === 'string' ? registry.target.toLowerCase() : undefined;
  const key = `${target}:${hash.toLowerCase()}`;
  const known = target ? ids.get(key) : undefined;
  if (known) return known;
  const id = String(
    await (
      registry as unknown as { credentialIdByHash(hash: string): Promise<unknown> }
    ).credentialIdByHash(hash),
  );
  if (target && !/^0x0{64}$/i.test(id)) {
    if (ids.size >= MAX_ENTRIES) ids.clear();
    ids.set(key, id);
  }
  return id;
}

/** The remembered id for a hash, without a chain read, so callers can start the status read with their other reads. */
export function knownCredentialId(registry: Contract, hash: string): string | undefined {
  const target = typeof registry.target === 'string' ? registry.target.toLowerCase() : undefined;
  return target ? ids.get(`${target}:${hash.toLowerCase()}`) : undefined;
}
