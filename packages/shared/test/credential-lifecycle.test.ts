import { describe, expect, it } from 'vitest';

import { credentialLifecycle, isActiveCredential } from '../src/index.js';

const now = 1_000;
const record = (status: number, expiresAt = now + 1, credentialType = 2) => ({
  credentialType,
  expiresAt,
  status,
});

describe('credential lifecycle', () => {
  it.each([
    ['no record', null, 'MISSING', false],
    ['status none', record(0), 'MISSING', false],
    ['active before expiry', record(1), 'ACTIVE', true],
    ['active at the expiry second', record(1, now), 'EXPIRED', false],
    ['suspended and expired', record(2, now - 1), 'SUSPENDED', false],
    ['revoked and expired', record(3, now - 1), 'REVOKED', false],
    ['revoked', record(3), 'REVOKED', false],
    ['unknown code', record(9), 'UNKNOWN', false],
    ['unknown code and expired', record(9, now), 'EXPIRED', false],
    ['unreadable expiry', record(1, Number.NaN), 'EXPIRED', false],
    ['wrong type', record(1, now + 1, 4), 'ACTIVE', false],
  ] as const)('%s', (_, input, lifecycle, active) => {
    expect(credentialLifecycle(input, now)).toBe(lifecycle);
    expect(isActiveCredential(input, 2, now)).toBe(active);
  });
});
