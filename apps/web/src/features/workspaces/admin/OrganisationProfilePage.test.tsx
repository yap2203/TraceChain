// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
const api = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn(), image: vi.fn(), media: vi.fn() }));
vi.mock('../../orders/orders.api', () => ({
  getOrganisationProfile: api.get,
  saveOrganisationProfile: api.save,
  imageFilePayload: api.image,
  fetchCatalogueMedia: api.media,
}));
import { OrganisationProfilePage } from './OrganisationProfilePage';
import {
  clearCompanyBrandingState,
  publishCompanyBranding,
  selectCompanyBranding,
  useCompanyBrandingState,
} from '../shared/company-branding.state';
import { WorkspaceLayout } from '../WorkspaceLayout';
const wallet = '0x1000000000000000000000000000000000000001';
const profile = {
  actorWallet: wallet,
  contentHash: '0x' + '11'.repeat(32),
  branding: {
    companyName: 'Authority office',
    logoPath: '/organisation/logo',
    role: 'SYSTEM_ADMIN',
  },
};
function Harness() {
  useCompanyBrandingState();
  const state = selectCompanyBranding(wallet);
  return (
    <WorkspaceLayout
      role="admin"
      page="profile"
      status="Wallet authorized"
      pathForPage={(page) => `/admin/${page}`}
      identity={{
        companyName: state.branding?.companyName ?? 'Authority office',
        logoPath: state.branding?.logoPath,
        logoRevision: state.revision,
        walletAddress: wallet,
        role: 'admin',
        credentialStatus: 'ACTIVE',
      }}
    >
      <OrganisationProfilePage />
    </WorkspaceLayout>
  );
}
beforeEach(() => {
  clearCompanyBrandingState();
  publishCompanyBranding(wallet, profile.branding);
  api.get.mockReset().mockResolvedValue(profile);
  api.save.mockReset().mockImplementation(async (input) => ({
    ...profile,
    branding: { ...profile.branding, companyName: input.displayName },
  }));
  api.image
    .mockReset()
    .mockResolvedValue({ fileName: 'new.png', mimeType: 'image/png', data: 'selected-logo' });
  api.media.mockReset().mockResolvedValue(new Blob(['logo'], { type: 'image/png' }));
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:logo');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  clearCompanyBrandingState();
});
const show = () =>
  render(
    <MemoryRouter initialEntries={['/admin/profile']}>
      <Harness />
    </MemoryRouter>,
  );
it('loads persisted presentation fields and updates header and profile avatars after saving', async () => {
  show();
  const name = await screen.findByLabelText(/Organisation display name/);
  await waitFor(() => expect((name as HTMLInputElement).value).toBe('Authority office'));
  fireEvent.change(name, { target: { value: 'Updated office' } });
  fireEvent.change(screen.getByLabelText('Choose organisation logo'), {
    target: { files: [new File(['logo'], 'new.png', { type: 'image/png' })] },
  });
  await screen.findByAltText('Selected organisation logo');
  fireEvent.click(screen.getByRole('button', { name: 'Save with MetaMask' }));
  await screen.findByText('Organisation profile saved.');
  expect(api.save).toHaveBeenCalledWith({
    expectedHash: profile.contentHash,
    displayName: 'Updated office',
    logo: { fileName: 'new.png', mimeType: 'image/png', data: 'selected-logo' },
  });
  await waitFor(() =>
    expect(screen.getAllByAltText('Updated office company logo')).toHaveLength(2),
  );
  expect(api.media).toHaveBeenCalledWith('/organisation/logo', 2);
  expect(URL.revokeObjectURL).toHaveBeenCalled();
});
it('keeps logo on name-only saves, and removes it only on explicit removal', async () => {
  show();
  await screen.findByLabelText(/Organisation display name/);
  fireEvent.click(screen.getByRole('button', { name: 'Save with MetaMask' }));
  await waitFor(() =>
    expect(api.save).toHaveBeenCalledWith({
      expectedHash: profile.contentHash,
      displayName: 'Authority office',
    }),
  );
  await screen.findByText('Organisation profile saved.');
  fireEvent.click(screen.getByRole('button', { name: 'Remove logo' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save with MetaMask' }));
  await waitFor(() =>
    expect(api.save).toHaveBeenLastCalledWith({
      expectedHash: profile.contentHash,
      displayName: 'Authority office',
      logo: null,
    }),
  );
});
it('shows recoverable read/validation errors and does not save an invalid file', async () => {
  api.get.mockRejectedValueOnce(new Error('Unavailable'));
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Retry loading' }));
  await screen.findByLabelText(/Organisation display name/);
  api.image.mockRejectedValueOnce(new Error('Choose a PNG, JPEG or WebP up to 2 MB.'));
  fireEvent.change(screen.getByLabelText('Choose organisation logo'), {
    target: { files: [new File(['bad'], 'bad.pdf', { type: 'application/pdf' })] },
  });
  await screen.findByText('Choose a PNG, JPEG or WebP up to 2 MB.');
  expect(screen.queryByAltText('Selected organisation logo')).toBeNull();
  expect(api.save).not.toHaveBeenCalled();
});
it('prevents duplicate saves while persistence is pending', async () => {
  api.save.mockImplementation(() => new Promise(() => {}));
  show();
  await screen.findByLabelText(/Organisation display name/);
  const save = screen.getByRole('button', { name: 'Save with MetaMask' });
  fireEvent.click(save);
  fireEvent.click(save);
  expect(api.save).toHaveBeenCalledTimes(1);
});

it('keeps confirmed branding when the wallet rejects or confirmation is still indexing', async () => {
  api.save.mockRejectedValueOnce(new Error('Wallet request rejected'));
  show();
  const input = await screen.findByLabelText(/Organisation display name/);
  fireEvent.change(input, { target: { value: 'Unconfirmed name' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save with MetaMask' }));
  await screen.findByText('Wallet request rejected');
  expect(selectCompanyBranding(wallet).branding?.companyName).toBe('Authority office');
  api.save.mockRejectedValueOnce(
    Object.assign(new Error('Confirmed, still updating'), { confirmationSucceeded: true }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Save with MetaMask' }));
  const retry = await screen.findByRole('button', { name: 'Retry loading' });
  expect(
    (screen.getByRole('button', { name: 'Save with MetaMask' }) as HTMLButtonElement).disabled,
  ).toBe(true);
  expect(selectCompanyBranding(wallet).branding?.companyName).toBe('Authority office');
  api.get.mockResolvedValueOnce({
    ...profile,
    branding: { ...profile.branding, companyName: 'Confirmed name' },
  });
  fireEvent.click(retry);
  await waitFor(() =>
    expect((screen.getByLabelText(/Organisation display name/) as HTMLInputElement).value).toBe(
      'Confirmed name',
    ),
  );
  expect(api.save).toHaveBeenCalledTimes(2);
});
