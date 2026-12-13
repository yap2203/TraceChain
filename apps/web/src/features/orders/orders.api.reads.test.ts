// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { attachCompanyCredential, getCustodyPositionCredentialPanel } from './orders.api';

afterEach(() => vi.unstubAllGlobals());

it('reads a stock credential panel past the saved view once this session has written', async () => {
  const fetched = vi.fn(
    async (_url: string, _init?: RequestInit) => new Response('{}', { status: 500 }),
  );
  vi.stubGlobal('fetch', fetched);
  await attachCompanyCredential({
    target: 2,
    resourceId: '0x1',
    credentialId: '0x2',
    actor: '0x3',
  }).catch(() => undefined);
  await getCustodyPositionCredentialPanel('0xabc').catch(() => undefined);
  expect(String(fetched.mock.calls.at(-1)![0])).toContain(
    '/api/orders/credential-panel/custody-position/0xabc?refresh=sync',
  );
});
