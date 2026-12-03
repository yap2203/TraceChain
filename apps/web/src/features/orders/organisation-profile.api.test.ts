// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { getOrganisationProfile, saveOrganisationProfile } from './orders.api';
import { getApplicationCredentialStatus } from '../auth/auth.api';

afterEach(() => vi.unstubAllGlobals());
it('loads organisation branding through the authenticated GET endpoint', async () => {
  const fetch = vi.fn(async () => Response.json({ branding: { companyName: 'Office' } }));
  vi.stubGlobal('fetch', fetch);
  await getOrganisationProfile();
  expect(fetch).toHaveBeenCalledWith(
    expect.stringContaining('/api/orders/organisation'),
    expect.objectContaining({ method: 'GET', credentials: 'include', body: undefined }),
  );
});
it.each([{ displayName: 'Office' }, { displayName: 'Office', logo: null }])(
  'saves the profile as a PUT with the exact data body',
  async (input) => {
    const fetch = vi.fn(async () => Response.json({ branding: { companyName: 'Office' } }));
    vi.stubGlobal('fetch', fetch);
    await saveOrganisationProfile(input);
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/orders/organisation'),
      expect.objectContaining({
        method: 'PUT',
        credentials: 'include',
        body: JSON.stringify(input),
      }),
    );
  },
);
it('reads credential activation status without an issuance POST', async () => {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
    Response.json({ state: 'ACTIVE' }),
  );
  vi.stubGlobal('fetch', fetch);
  expect(await getApplicationCredentialStatus('0x123')).toEqual({ state: 'ACTIVE' });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(
    expect.stringContaining('/api/ssi/company-role/applications/0x123/status'),
    expect.objectContaining({ credentials: 'include' }),
  );
  expect(fetch.mock.calls[0]?.[1]?.method).not.toBe('POST');
});
