// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  unavailable: vi.fn(),
  request: vi.fn(),
  verify: vi.fn(),
  reject: vi.fn(),
  read: vi.fn(),
}));
vi.mock('./orders.api', () => ({
  getUnavailableVpClaims: api.unavailable,
  requestCustodyCredentialVp: api.request,
  attachCompanyCredential: vi.fn(),
  attachTransferCompanyCredential: vi.fn(),
  rejectCustodyCredentialVp: api.reject,
  verifyCustodyCredentialVp: api.verify,
  getCustodyCredentialVpRequest: api.read,
}));
vi.mock('../auth/auth.api', () => ({ getMyCompanyIdentity: vi.fn() }));
import { CredentialPanelWithModal, CredentialVpRequestModal } from './CredentialPanelWithModal';
import type { CredentialPanelData, CredentialVpStatus } from '@tracechain/shared';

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

const submitted = (
  vpRequestId: string,
  vpStatus: CredentialVpStatus = 'SUBMITTED',
): CredentialPanelData => ({
  counts: { attached: 1, pendingVp: 1, verified: 0 },
  items: [
    {
      id: 'company',
      credentialKind: 'COMPANY_ROLE',
      label: 'Supplier: Cocoa Co',
      holderWallet: '0x1111111111111111111111111111111111111111',
      holderRole: 'SUPPLIER',
      mandatory: false,
      attached: true,
      credentialId: '0x1',
      attachmentStatus: 'ACTIVE',
      vpRequestId,
      vpStatus,
      canRequestVp: false,
    },
  ],
});
const panelView = (panel: CredentialPanelData) => (
  <CredentialPanelWithModal
    resourceType="CUSTODY_POSITION"
    resourceId="0x2"
    actor="0x2222222222222222222222222222222222222222"
    actorRole="MANUFACTURER"
    panel={panel}
  />
);
const verifyButton = () => screen.queryByRole('button', { name: 'Verify details' });

it('shows a verified submission without onChanged, keeps it over older data and yields to newer', async () => {
  api.verify.mockResolvedValue({ status: 'VERIFIED', disclosedClaims: { companyName: 'Cocoa' } });
  api.read.mockReturnValue(new Promise(() => undefined));
  const view = render(panelView(submitted('0xverify')));
  fireEvent.click(screen.getByRole('button', { name: 'Verify details' }));
  await waitFor(() => expect(verifyButton()).toBeNull());
  expect(api.read).toHaveBeenCalledWith('0xverify', expect.any(AbortSignal));
  view.unmount();
  const reopened = render(panelView(submitted('0xverify')));
  expect(verifyButton()).toBeNull();
  reopened.rerender(panelView(submitted('0xverify', 'REVOKED')));
  expect(document.querySelector('.cred-card')!.textContent).toContain('Revoked');
});

it('shows a rejected submission and then the server copy of that record', async () => {
  api.reject.mockResolvedValue({ requestId: '0xreject' });
  api.read.mockResolvedValue({ requestId: '0xreject', status: 'EXPIRED' });
  render(panelView(submitted('0xreject')));
  fireEvent.click(screen.getByRole('button', { name: 'Reject submission' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm rejection' }));
  await waitFor(() =>
    expect(document.querySelector('.cred-card')!.textContent).toContain('Expired'),
  );
  expect(verifyButton()).toBeNull();
});
