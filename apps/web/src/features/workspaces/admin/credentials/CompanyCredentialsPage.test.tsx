// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ list: vi.fn(), prepare: vi.fn(), mine: vi.fn() }));
vi.mock('ethers', async (original) => ({
  ...(await original<typeof import('ethers')>()),
  BrowserProvider: class {
    getSigner = async () => ({});
  },
}));
vi.mock('../../../blockchain/blockchain.api', () => ({
  getCompanyCredentials: mocks.list,
  getCompanyCredential: vi.fn(),
  getMyCompanyCredential: mocks.mine,
  sendPreparedTransaction: vi.fn().mockResolvedValue({ wait: async () => ({ status: 1 }) }),
}));
vi.mock('../../../auth/auth.api', () => ({
  prepareAdministratorCredentialOnChain: mocks.prepare,
}));
import { CompanyCredentials } from './CompanyCredentialsPage';

afterEach(cleanup);

it('shows the confirmed Admin connection without waiting for the registry list', async () => {
  Object.defineProperty(window, 'ethereum', { configurable: true, value: { request: vi.fn() } });
  mocks.list
    .mockResolvedValueOnce({ credentials: [] })
    .mockImplementation(() => new Promise(() => undefined));
  // The first read after the transaction comes from a node that has not caught up.
  mocks.mine
    .mockRejectedValueOnce(new Error('not linked'))
    .mockRejectedValueOnce(new Error('not linked'))
    .mockResolvedValue({ credential: {} });
  mocks.prepare.mockResolvedValue({ credentialReferenceTransaction: { chainId: 31337 } });
  render(
    <MemoryRouter>
      <CompanyCredentials />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Connect Admin credential' }));
  await waitFor(
    () => expect(screen.queryByRole('button', { name: /Admin credential/ })).toBeNull(),
    { timeout: 4000 },
  );
  expect(screen.getByRole('heading', { name: 'Manage companies' })).toBeTruthy();
  expect(mocks.list).toHaveBeenCalledTimes(2);
});
