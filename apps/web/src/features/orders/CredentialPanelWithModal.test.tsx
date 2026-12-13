// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  unavailable: vi.fn(),
  request: vi.fn(),
  verify: vi.fn(),
  reject: vi.fn(),
  read: vi.fn(),
  attach: vi.fn(),
  panel: vi.fn(),
  identity: vi.fn(),
}));
vi.mock('./orders.api', () => ({
  getUnavailableVpClaims: api.unavailable,
  requestCustodyCredentialVp: api.request,
  attachCompanyCredential: api.attach,
  getCustodyPositionCredentialPanel: api.panel,
  attachTransferCompanyCredential: vi.fn(),
  rejectCustodyCredentialVp: api.reject,
  verifyCustodyCredentialVp: api.verify,
  getCustodyCredentialVpRequest: api.read,
}));
vi.mock('../auth/auth.api', () => ({ getMyCompanyIdentity: api.identity }));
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

it('frees the verify button while the page is still reloading its lists', async () => {
  api.verify.mockReset().mockResolvedValue({ status: 'VERIFIED', disclosedClaims: {} });
  api.read.mockReturnValue(new Promise(() => undefined));
  const panel = submitted('0xfirst');
  panel.items.push({ ...panel.items[0]!, id: 'second', vpRequestId: '0xsecond' });
  render(
    <CredentialPanelWithModal
      resourceType="CUSTODY_POSITION"
      resourceId="0x4"
      actor="0x2222222222222222222222222222222222222222"
      actorRole="MANUFACTURER"
      panel={panel}
      onChanged={() => new Promise(() => undefined)}
    />,
  );
  fireEvent.click(screen.getAllByRole('button', { name: 'Verify details' })[0]!);
  await waitFor(() =>
    expect(screen.getAllByRole('button', { name: 'Verify details' }).length).toBe(1),
  );
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Verify details' }));
  });
  expect(api.verify).toHaveBeenCalledTimes(2);
});

it('frees the reject button while the page is still reloading its lists', async () => {
  api.reject.mockReset().mockResolvedValue({});
  api.read.mockReturnValue(new Promise(() => undefined));
  const panel = submitted('0xthird');
  panel.items.push({ ...panel.items[0]!, id: 'fourth', vpRequestId: '0xfourth' });
  render(
    <CredentialPanelWithModal
      resourceType="CUSTODY_POSITION"
      resourceId="0x5"
      actor="0x2222222222222222222222222222222222222222"
      actorRole="MANUFACTURER"
      panel={panel}
      onChanged={() => new Promise(() => undefined)}
    />,
  );
  for (const calls of [1, 2]) {
    fireEvent.click(screen.getAllByRole('button', { name: 'Reject submission' })[0]!);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm rejection' }));
    });
    expect(api.reject).toHaveBeenCalledTimes(calls);
  }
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

it('shows a sent request at once, keeps it over an older panel and never waits for the page', async () => {
  api.unavailable.mockResolvedValue([]);
  api.request.mockResolvedValue({ requestId: '0xsent', expiresAt: 1 });
  api.read.mockReset().mockResolvedValue({ status: 'REQUESTED' });
  const never = () => new Promise(() => undefined);
  const panel = submitted('0x', 'NOT_REQUESTED' as CredentialVpStatus);
  delete panel.items[0]!.vpRequestId;
  panel.items[0]!.canRequestVp = true;
  const view = (value: CredentialPanelData) => (
    <CredentialPanelWithModal
      resourceType="CUSTODY_POSITION"
      resourceId="0x3"
      actor="0x2222222222222222222222222222222222222222"
      actorRole="MANUFACTURER"
      panel={value}
      onChanged={never}
    />
  );
  const rendered = render(view(panel));
  fireEvent.click(screen.getByRole('button', { name: 'Request details' }));
  fireEvent.click(screen.getByRole('button', { name: 'Send request' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Request details' })).toBeNull());
  await waitFor(() => expect(api.read).toHaveBeenCalledWith('0xsent', expect.any(AbortSignal)));
  rendered.rerender(view(structuredClone(panel)));
  expect(screen.queryByRole('button', { name: 'Request details' })).toBeNull();
});

it.each([
  ['replaces', 'ACTIVE', true],
  ['keeps', 'REVOKED', false],
] as const)(
  'reads the one stock record after attaching and %s the panel on its answer',
  async (_outcome, answered, replaced) => {
    const position = `0x${(replaced ? 'a' : 'b').repeat(64)}`;
    const holder = '0x1111111111111111111111111111111111111111';
    const revoked = submitted('0x', 'NOT_REQUESTED' as CredentialVpStatus);
    delete revoked.items[0]!.vpRequestId;
    Object.assign(revoked.items[0]!, {
      attachmentStatus: 'REVOKED',
      attachTarget: { resourceType: 'BATCH', resourceId: position },
    });
    const fresh = structuredClone(revoked);
    Object.assign(fresh.items[0]!, { attachmentStatus: answered, label: 'Fresh stock record' });
    api.identity.mockResolvedValue({
      identity: { lifecycleStatus: 'ACTIVE', registryCredentialId: '0xnew' },
    });
    api.attach.mockResolvedValue(undefined);
    let answer!: (value: unknown) => void;
    api.panel.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    render(
      <CredentialPanelWithModal
        resourceType="CUSTODY_POSITION"
        resourceId={position}
        actor={holder}
        actorRole="SUPPLIER"
        panel={revoked}
      />,
    );
    fireEvent.click(screen.getByRole('switch', { name: /Attach my company/ }));
    // The read is still pending: the attachment already shows and nothing is busy.
    await screen.findByText('Company credential attached.');
    expect(screen.queryByRole('switch', { name: /Attach my company/ })).toBeNull();
    expect(api.panel).toHaveBeenCalledExactlyOnceWith(position);
    await act(async () => answer({ positionId: position, credentialPanel: fresh }));
    expect(screen.queryByText(/Fresh stock record/) !== null).toBe(replaced);
  },
);
