import { expect, it, vi } from 'vitest';

import { signCompanyPresentation } from './company-presentation';

vi.mock('./production-flow.transaction', () => ({ submitProductionTransaction: vi.fn() }));

it('refuses a credential that has no wallet binding instead of signing it another way', async () => {
  await expect(
    signCompanyPresentation({ sdJwt: 'old-attestation', holderDid: 'did:key:old' } as never, []),
  ).rejects.toThrow(/wallet-bound replacement/);
});
