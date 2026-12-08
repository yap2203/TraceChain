// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
const mock = vi.hoisted(() => ({ wallet: vi.fn() }));
vi.mock('../production-flow/production-flow.transaction', () => ({
  WorkflowRefreshPendingError: class extends Error {
    readonly confirmationSucceeded = true;
  },
  completePreparedWorkflow: async (
    prepare: () => Promise<{ state: string; actorWallet: string; transaction?: unknown }>,
  ) => {
    const first = await prepare();
    if (first.state === 'COMPLETE') return first;
    await mock.wallet(first.transaction, first.actorWallet);
    const confirmed = await prepare();
    if (confirmed.state !== 'COMPLETE')
      throw Object.assign(new Error('Confirmed but still updating'), {
        confirmationSucceeded: true,
      });
    return confirmed;
  },
}));
import { getOrganisationProfile, saveOrganisationProfile, updateLocationLabel } from './orders.api';
import { getApplicationCredentialStatus } from '../auth/auth.api';

afterEach(() => {
  vi.unstubAllGlobals();
  mock.wallet.mockReset();
});
it('loads organisation branding through the authenticated GET endpoint', async () => {
  const fetch = vi.fn(async () => Response.json({ branding: { companyName: 'Office' } }));
  vi.stubGlobal('fetch', fetch);
  await getOrganisationProfile();
  expect(fetch).toHaveBeenCalledWith(
    expect.stringContaining('/api/orders/organisation'),
    expect.objectContaining({ method: 'GET', credentials: 'include', body: undefined }),
  );
});
const expectedHash = '0x' + '00'.repeat(32),
  actor = '0x' + '11'.repeat(20);
it.each([
  { expectedHash, displayName: 'Office' },
  { expectedHash, displayName: 'Office', logo: null },
])(
  'prepares, signs once, confirms and reloads the anchored profile with the exact versioned body',
  async (input) => {
    const transaction = { chainId: 31337, to: actor, data: '0x01', value: '0x0' };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ actorWallet: actor, state: 'TRANSACTION_REQUIRED', transaction }),
      )
      .mockResolvedValueOnce(Response.json({ actorWallet: actor, state: 'COMPLETE' }))
      .mockResolvedValueOnce(
        Response.json({
          actorWallet: actor,
          contentHash: '0x' + '22'.repeat(32),
          branding: { companyName: 'Office' },
        }),
      );
    vi.stubGlobal('fetch', fetch);
    expect((await saveOrganisationProfile(input)).branding.companyName).toBe('Office');
    expect(mock.wallet).toHaveBeenCalledExactlyOnceWith(transaction, actor);
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const index of [1, 2])
      expect(fetch).toHaveBeenNthCalledWith(
        index,
        expect.stringContaining('/api/orders/organisation'),
        expect.objectContaining({
          method: 'PUT',
          credentials: 'include',
          body: JSON.stringify(input),
        }),
      );
    expect(fetch.mock.calls[2][1].method).toBe('GET');
  },
);
it('does not confirm or publish a profile when the wallet rejects its transaction', async () => {
  const fetch = vi.fn().mockResolvedValue(
    Response.json({
      actorWallet: actor,
      state: 'TRANSACTION_REQUIRED',
      transaction: { data: '0x01' },
    }),
  );
  vi.stubGlobal('fetch', fetch);
  mock.wallet.mockRejectedValueOnce(new Error('Wallet request rejected'));
  await expect(saveOrganisationProfile({ expectedHash, displayName: 'Office' })).rejects.toThrow(
    'Wallet request rejected',
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('skips wallet signing when the exact profile is already confirmed', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ actorWallet: actor, state: 'COMPLETE' }))
    .mockResolvedValueOnce(
      Response.json({
        actorWallet: actor,
        contentHash: expectedHash,
        branding: { companyName: 'Office' },
      }),
    );
  vi.stubGlobal('fetch', fetch);
  await saveOrganisationProfile({ expectedHash, displayName: 'Office' });
  expect(mock.wallet).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(2);
});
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

it('saves a versioned location with one wallet transaction and confirms before returning', async () => {
  const transaction = { chainId: 31337, to: actor, data: '0x01', value: '0x0' };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ actorWallet: actor, state: 'TRANSACTION_REQUIRED', transaction }),
    )
    .mockResolvedValueOnce(
      Response.json({ actorWallet: actor, state: 'COMPLETE', location: 'site' }),
    );
  vi.stubGlobal('fetch', fetch);
  expect((await updateLocationLabel('site', expectedHash, 'Warehouse', 'Private road')).state).toBe(
    'COMPLETE',
  );
  expect(mock.wallet).toHaveBeenCalledExactlyOnceWith(transaction, actor);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[0][1]).toMatchObject({
    method: 'PATCH',
    body: JSON.stringify({ expectedHash, label: 'Warehouse', address: 'Private road' }),
  });
});

it('preserves mined confirmation when the final profile reload fails', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        actorWallet: actor,
        state: 'TRANSACTION_REQUIRED',
        transaction: { data: '0x01' },
      }),
    )
    .mockResolvedValueOnce(Response.json({ actorWallet: actor, state: 'COMPLETE' }))
    .mockResolvedValueOnce(
      Response.json({ error: { message: 'Content temporarily unavailable' } }, { status: 503 }),
    );
  vi.stubGlobal('fetch', fetch);
  await expect(
    saveOrganisationProfile({ expectedHash, displayName: 'Office' }),
  ).rejects.toMatchObject({ confirmationSucceeded: true });
  expect(mock.wallet).toHaveBeenCalledTimes(1);
});
