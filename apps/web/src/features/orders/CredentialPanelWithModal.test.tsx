// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  unavailable: vi.fn(),
  request: vi.fn(),
}));
vi.mock('./orders.api', () => ({
  getUnavailableVpClaims: api.unavailable,
  requestCustodyCredentialVp: api.request,
  attachCompanyCredential: vi.fn(),
  attachTransferCompanyCredential: vi.fn(),
  rejectCustodyCredentialVp: vi.fn(),
  verifyCustodyCredentialVp: vi.fn(),
}));
vi.mock('../auth/auth.api', () => ({ getMyCompanyIdentity: vi.fn() }));
import { CredentialVpRequestModal } from './CredentialPanelWithModal';

afterEach(cleanup);

it('does not offer request fields the holder credential has no value for', async () => {
  api.unavailable.mockResolvedValue(['certifications', 'certificationDocuments']);
  api.request.mockResolvedValue({ requestId: '0x1', expiresAt: 1 });
  const holder = '0x1111111111111111111111111111111111111111';
  render(
    <CredentialVpRequestModal
      open
      onClose={vi.fn()}
      item={
        {
          credentialKind: 'INGREDIENT_BATCH',
          holderWallet: holder,
          label: 'Ingredient batch',
        } as never
      }
      resourceType="CUSTODY_OFFER"
      resourceId={'0x' + 'cd'.repeat(32)}
      batchId={'0x' + 'ef'.repeat(32)}
      actor="0x2222222222222222222222222222222222222222"
    />,
  );
  await waitFor(() =>
    expect(
      (
        screen.getByRole('switch', {
          name: 'Certification entry (type and scope)',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true),
  );
  fireEvent.click(screen.getByRole('switch', { name: 'Certification entry (type and scope)' }));
  expect(
    screen
      .getByRole('switch', { name: 'Certification entry (type and scope)' })
      .getAttribute('aria-checked'),
  ).toBe('false');
  expect(screen.getAllByText('Not in this credential').length).toBe(2);
  expect(
    (screen.getByRole('switch', { name: /Raw-material country of origin/ }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
});
