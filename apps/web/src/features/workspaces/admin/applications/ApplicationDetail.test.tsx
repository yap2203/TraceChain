// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChainApplication } from './types';
import { transactionProgress, workflowProgress } from '../../../blockchain/transaction-progress';
import { TransactionProgress } from '../../../../components/ui/TransactionProgress';

const mocks = vi.hoisted(() => ({
  issue: vi.fn(),
  send: vi.fn(),
  notify: vi.fn(),
  status: vi.fn(),
  provider: vi.fn(),
  usedProvider: vi.fn(),
}));
vi.mock('../../../auth/auth.api', () => ({
  issueCompanyRoleCredential: mocks.issue,
  getApplicationCredentialStatus: mocks.status,
}));
vi.mock('../../../auth/metamask-connection', () => ({
  getConnectedWalletProvider: mocks.provider,
}));
vi.mock('../../../blockchain/blockchain.api', () => ({
  sendPreparedTransaction: mocks.send,
  prepareApplicationRejection: vi.fn(async () => ({ chainId: 31337 })),
}));
vi.mock('../../../registration/ApplicationDocumentsPanel', () => ({
  ApplicationDocumentsPanel: () => null,
}));
vi.mock('../../../orders/CatalogueMedia', () => ({ CompanyAvatar: () => null }));
vi.mock('../../../../components/ui/feedback', () => ({
  notify: mocks.notify,
  reportError: (cause: unknown) => (cause instanceof Error ? cause.message : 'Issuance failed.'),
  readableError: (value: string) => value,
}));
vi.mock('ethers', async (original) => ({
  ...(await original<typeof import('ethers')>()),
  BrowserProvider: class {
    constructor(provider: unknown) {
      mocks.usedProvider(provider);
    }
    async getSigner() {
      return {};
    }
  },
}));
import { AppDetail } from './ApplicationDetail';

beforeEach(() => {
  mocks.status.mockReset().mockResolvedValue({ state: 'NOT_APPROVED' });
  mocks.provider.mockReset().mockImplementation(() => window.ethereum);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
it.each(['pending', 'approved'] as const)(
  'completes %s issuance without downloading a credential',
  async (status) => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    const changed = vi.fn(async () => undefined);
    Object.defineProperty(window, 'ethereum', { configurable: true, value: { request: vi.fn() } });
    const prepared = { chainId: 31337, to: '0x123', data: '0x', value: '0x0' };
    let whileIssuing: string | undefined;
    const issued = {
      issuanceState: status === 'approved' ? 'CREDENTIAL_ACTIVE' : 'CREDENTIAL_PREPARED',
      credential: { private: 'credential' },
      credentialId: 'test-id',
      ...(status === 'pending'
        ? { approvalTransaction: prepared, credentialRegistrationTransaction: prepared }
        : {}),
    };
    mocks.issue.mockImplementation(async () => {
      whileIssuing = transactionProgress();
      mocks.status.mockResolvedValue({ state: 'ACTIVE' });
      return issued;
    });
    if (status === 'approved')
      mocks.status.mockResolvedValue({
        state: 'REGISTRATION_PENDING',
        expirationDate: '2028-08-15T12:34:56.000Z',
      });
    mocks.send.mockResolvedValue({ wait: async () => ({ status: 1 }) });
    const app = {
      id: '0x123',
      applicant: '0x1000000000000000000000000000000000000001',
      companyName: 'Test Company',
      companyRegistrationNumber: 'TEST-1',
      registrationCountry: 'MY',
      requestedRole: 'Supplier',
      status,
      submittedAt: 1,
      updatedAt: 1,
      profileHash: 'hash',
      encryptedProfileCid: 'cid',
      previousApplicationId: '0x0',
    } satisfies ChainApplication;
    // Same order as App.tsx: the page, then the loading dialog.
    render(
      <>
        <AppDetail app={app} onBack={() => undefined} onChanged={changed} />
        <TransactionProgress />
      </>,
    );
    fireEvent.click(
      await screen.findByRole('button', {
        name:
          status === 'pending' ? 'Issue credential & approve' : 'Complete credential activation',
      }),
    );
    fireEvent.click(
      screen.getByRole('button', {
        name: status === 'pending' ? 'Issue and approve' : 'Resume issuance',
      }),
    );
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(mocks.send).toHaveBeenCalledTimes(status === 'pending' ? 2 : 0);
    expect(click).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.stringContaining('Company identity'),
      'success',
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    // One loading dialog covers saving the credential and signing, then goes away.
    expect(whileIssuing).toBe('preparing');
    expect(transactionProgress()).toBeUndefined();
    await waitFor(() => expect(document.body.style.overflow).toBe(''));
  },
);

it('marks approval as done when only the credential registration is left', async () => {
  const changed = vi.fn(async () => undefined);
  Object.defineProperty(window, 'ethereum', { configurable: true, value: { request: vi.fn() } });
  mocks.issue.mockResolvedValue({
    credentialRegistrationTransaction: { chainId: 31337 },
  });
  let completed: number | undefined;
  mocks.send.mockImplementation(async () => {
    completed = workflowProgress()?.completed;
    return { wait: async () => ({ status: 1 }) };
  });
  const app = {
    id: '0x123',
    applicant: '0x1000000000000000000000000000000000000001',
    companyName: 'Test Company',
    companyRegistrationNumber: 'TEST-1',
    registrationCountry: 'MY',
    requestedRole: 'Supplier',
    status: 'pending',
    submittedAt: 1,
    updatedAt: 1,
    profileHash: 'hash',
    encryptedProfileCid: 'cid',
    previousApplicationId: '0x0',
  } satisfies ChainApplication;
  render(<AppDetail app={app} onBack={() => undefined} onChanged={changed} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue credential & approve' }));
  fireEvent.click(screen.getByRole('button', { name: 'Issue and approve' }));
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  expect(changed).toHaveBeenCalledWith('approved');
  expect(completed).toBe(1);
});

it('closes the rejection dialog once the rejection is confirmed', async () => {
  const changed = vi.fn(async () => undefined);
  Object.defineProperty(window, 'ethereum', { configurable: true, value: { request: vi.fn() } });
  mocks.send.mockResolvedValue({ wait: async () => ({ status: 1 }) });
  const app = {
    id: '0x123',
    applicant: '0x1000000000000000000000000000000000000001',
    requestedRole: 'Supplier',
    status: 'pending',
    submittedAt: 1,
    updatedAt: 1,
    profileHash: 'hash',
    encryptedProfileCid: 'cid',
    previousApplicationId: '0x0',
  } satisfies ChainApplication;
  render(<AppDetail app={app} onBack={() => undefined} onChanged={changed} />);
  fireEvent.click(screen.getByRole('button', { name: 'Reject on-chain' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Missing documents' } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm rejection' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(changed).toHaveBeenCalledExactlyOnceWith('rejected');
});

it('keeps the rejection dialog open and shows an error when the rejection transaction reverts', async () => {
  const changed = vi.fn(async () => undefined);
  Object.defineProperty(window, 'ethereum', { configurable: true, value: { request: vi.fn() } });
  mocks.send.mockResolvedValue({ wait: async () => ({ status: 0 }) });
  const app = {
    id: '0x123',
    applicant: '0x1000000000000000000000000000000000000001',
    requestedRole: 'Supplier',
    status: 'pending',
    submittedAt: 1,
    updatedAt: 1,
    profileHash: 'hash',
    encryptedProfileCid: 'cid',
    previousApplicationId: '0x0',
  } satisfies ChainApplication;
  render(<AppDetail app={app} onBack={() => undefined} onChanged={changed} />);
  fireEvent.click(screen.getByRole('button', { name: 'Reject on-chain' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Missing documents' } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm rejection' }));
  const dialog = await screen.findByRole('dialog');
  await waitFor(() => expect(dialog.textContent).toMatch(/reverted on-chain/i));
  expect(changed).not.toHaveBeenCalled();
});

it('closes the rejection dialog and confirms on-chain success when post-confirmation refresh fails', async () => {
  const changed = vi.fn(async () => {
    throw new Error('Refresh unavailable');
  });
  Object.defineProperty(window, 'ethereum', { configurable: true, value: { request: vi.fn() } });
  mocks.send.mockResolvedValue({ wait: async () => ({ status: 1 }) });
  const app = {
    id: '0x123',
    applicant: '0x1000000000000000000000000000000000000001',
    requestedRole: 'Supplier',
    status: 'pending',
    submittedAt: 1,
    updatedAt: 1,
    profileHash: 'hash',
    encryptedProfileCid: 'cid',
    previousApplicationId: '0x0',
  } satisfies ChainApplication;
  render(<AppDetail app={app} onBack={() => undefined} onChanged={changed} />);
  fireEvent.click(screen.getByRole('button', { name: 'Reject on-chain' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Missing documents' } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm rejection' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(mocks.notify).toHaveBeenCalledWith('Application rejection confirmed.', 'success');
});

it.each([
  ['BUSINESS_ADDRESS_REQUIRED', /must submit a new application/],
  ['ECOSYSTEM_NOT_CONFIGURED', /ecosystem is configured on the server/],
])('explains %s inside the issuance dialog', async (code, text) => {
  Object.defineProperty(window, 'ethereum', { configurable: true, value: { request: vi.fn() } });
  mocks.issue.mockRejectedValue(Object.assign(new Error('refused'), { code }));
  const app = {
    id: '0x123',
    applicant: '0x1000000000000000000000000000000000000001',
    companyName: 'Test Company',
    companyRegistrationNumber: 'TEST-1',
    registrationCountry: 'MY',
    requestedRole: 'Supplier',
    status: 'pending',
    submittedAt: 1,
    updatedAt: 1,
    profileHash: 'hash',
    encryptedProfileCid: 'cid',
    previousApplicationId: '0x0',
  } satisfies ChainApplication;
  render(<AppDetail app={app} onBack={() => undefined} onChanged={async () => undefined} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue credential & approve' }));
  fireEvent.click(screen.getByRole('button', { name: 'Issue and approve' }));
  const dialog = await screen.findByRole('dialog');
  await waitFor(() => expect(dialog.textContent).toMatch(text));
});

const approvedApp: ChainApplication = {
  id: '0x123',
  applicant: '0x1000000000000000000000000000000000000001',
  requestedRole: 'Supplier',
  status: 'approved',
  companyName: 'Supplier Company',
  companyRegistrationNumber: 'REG-1',
  registrationCountry: 'MY',
  businessAddress: '1 Example Road',
  submittedAt: 1,
  updatedAt: 1,
  profileHash: 'hash',
  encryptedProfileCid: 'cid',
  previousApplicationId: '0x0',
};
it.each(['ACTIVE', 'INACTIVE', 'NOT_APPROVED'] as const)(
  'never offers activation when credential state is %s',
  async (state) => {
    mocks.status.mockResolvedValue({ state });
    render(
      <AppDetail app={approvedApp} onBack={() => undefined} onChanged={async () => undefined} />,
    );
    await waitFor(() => expect(screen.queryByText('Checking credential status…')).toBeNull());
    if (state === 'ACTIVE') expect(screen.getByText('Credential active')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Complete credential activation' })).toBeNull();
    expect(mocks.issue).not.toHaveBeenCalled();
  },
);
it('shows unavailable rather than incomplete on read failure, with a read-only retry', async () => {
  mocks.status
    .mockRejectedValueOnce(new Error('RPC failed'))
    .mockResolvedValue({ state: 'ACTIVE' });
  render(
    <AppDetail app={approvedApp} onBack={() => undefined} onChanged={async () => undefined} />,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await screen.findByText('Credential active');
  expect(mocks.issue).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
});
it('resumes with the exact original expiry and the supported mobile provider without repeating approval', async () => {
  const expirationDate = '2030-04-15T12:34:56.000Z';
  mocks.status.mockResolvedValue({ state: 'REGISTRATION_PENDING', expirationDate });
  const mobile = { request: vi.fn() };
  mocks.provider.mockReturnValue(mobile);
  Object.defineProperty(window, 'ethereum', { configurable: true, value: undefined });
  mocks.issue.mockImplementation(async () => {
    mocks.status.mockResolvedValue({ state: 'ACTIVE' });
    return { credentialRegistrationTransaction: { chainId: 31337 } };
  });
  mocks.send.mockResolvedValue({ wait: async () => ({ status: 1 }) });
  render(
    <AppDetail app={approvedApp} onBack={() => undefined} onChanged={async () => undefined} />,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Complete credential activation' }));
  expect(screen.getByLabelText(/Credential expiration/).hasAttribute('readonly')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Resume issuance' }));
  await screen.findByText('Credential active');
  expect(mocks.issue).toHaveBeenCalledWith(expect.objectContaining({ expirationDate }));
  expect(mocks.usedProvider).toHaveBeenCalledWith(mobile);
  expect(mocks.send).toHaveBeenCalledTimes(1);
});
it('explains how to reconnect instead of silently returning when the wallet provider is missing', async () => {
  mocks.provider.mockReturnValue(undefined);
  mocks.status.mockResolvedValue({
    state: 'REGISTRATION_PENDING',
    expirationDate: '2030-04-15T12:34:56.000Z',
  });
  render(
    <AppDetail app={approvedApp} onBack={() => undefined} onChanged={async () => undefined} />,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Complete credential activation' }));
  fireEvent.click(screen.getByRole('button', { name: 'Resume issuance' }));
  await waitFor(() =>
    expect(screen.getByRole('dialog').textContent).toContain('Reconnect your administrator wallet'),
  );
  expect(mocks.issue).not.toHaveBeenCalled();
});
it('groups applicant labels and values in a responsive definition list', async () => {
  mocks.status.mockResolvedValue({ state: 'ACTIVE' });
  render(
    <AppDetail app={approvedApp} onBack={() => undefined} onChanged={async () => undefined} />,
  );
  const label = screen.getByText('Business address');
  expect(label.tagName).toBe('DT');
  expect(label.nextElementSibling?.tagName).toBe('DD');
  expect(label.nextElementSibling?.textContent).toBe('1 Example Road');
});

it('resumes only registration after approval confirms and the second wallet transaction is rejected', async () => {
  const expirationDate = '2030-08-01T23:59:59.000Z';
  const approval = { chainId: 31337, data: 'approval' };
  const registration = { chainId: 31337, data: 'registration' };
  mocks.provider.mockReturnValue({ request: vi.fn() });
  mocks.issue
    .mockImplementationOnce(async () => {
      mocks.status.mockResolvedValue({ state: 'REGISTRATION_PENDING', expirationDate });
      return { approvalTransaction: approval, credentialRegistrationTransaction: registration };
    })
    .mockImplementationOnce(async () => {
      mocks.status.mockResolvedValue({ state: 'ACTIVE' });
      return { credentialRegistrationTransaction: registration };
    });
  mocks.send
    .mockResolvedValueOnce({ wait: async () => ({ status: 1 }) })
    .mockRejectedValueOnce(new Error('Wallet request rejected'))
    .mockResolvedValueOnce({ wait: async () => ({ status: 1 }) });
  const changed = vi.fn(async () => undefined);
  render(
    <AppDetail
      app={{ ...approvedApp, status: 'pending' }}
      onBack={() => undefined}
      onChanged={changed}
    />,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Issue credential & approve' }));
  fireEvent.change(screen.getByLabelText(/Credential expiration/), {
    target: { value: '2030-08-01' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Issue and approve' }));
  const resume = await screen.findByRole('button', { name: 'Resume issuance' });
  await waitFor(() => expect((resume as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(resume);
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  expect(mocks.issue.mock.calls.map(([input]) => input.expirationDate)).toEqual([
    expirationDate,
    expirationDate,
  ]);
  expect(mocks.send.mock.calls.filter(([, tx]) => tx.data === 'approval')).toHaveLength(1);
  expect(mocks.send.mock.calls.filter(([, tx]) => tx.data === 'registration')).toHaveLength(2);
});

it('lets Admin select a registration country when an available application omitted it, and locks it when provided', async () => {
  mocks.status.mockResolvedValue({ state: 'NOT_APPROVED' });
  mocks.provider.mockReturnValue({ request: vi.fn() });
  mocks.issue.mockResolvedValue({
    approvalTransaction: { chainId: 31337, data: 'approval' },
    credentialRegistrationTransaction: { chainId: 31337, data: 'registration' },
  });
  mocks.send.mockResolvedValue({ wait: async () => ({ status: 1 }) });
  const { rerender } = render(
    <AppDetail
      app={{ ...approvedApp, status: 'pending', registrationCountry: undefined }}
      onBack={() => undefined}
      onChanged={async () => undefined}
    />,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Issue credential & approve' }));
  const submit = screen.getByRole('button', { name: 'Issue and approve' }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: /Registration country/ }));
  fireEvent.click(screen.getByRole('option', { name: /Malaysia/ }));
  await waitFor(() => expect(submit.disabled).toBe(false));
  fireEvent.click(submit);
  await waitFor(() => expect(mocks.issue).toHaveBeenCalledTimes(1));
  expect(mocks.issue).toHaveBeenCalledWith(expect.objectContaining({ registrationCountry: 'MY' }));

  rerender(
    <AppDetail
      app={{ ...approvedApp, status: 'pending', registrationCountry: 'MY' }}
      onBack={() => undefined}
      onChanged={async () => undefined}
    />,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Issue credential & approve' }));
  const lockedButton = screen.getByRole('button', {
    name: /Registration country \(from application\)/,
  }) as HTMLButtonElement;
  expect(lockedButton.disabled).toBe(true);
});
