// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { ProductBatchCredential } from './ProductBatchCredential';
const mock = vi.hoisted(() => ({ submit: vi.fn() }));
vi.mock('../production-flow/production-flow.transaction', () => ({
  submitProductionTransaction: mock.submit,
}));
vi.mock('../blockchain/reconcile-record', () => ({
  reconcileRecord: async (_key: string, read: any) => read(new AbortController().signal),
}));
vi.mock('../auth/metamask-connection', () => ({ getConnectedWalletProvider: () => undefined }));
const actor = '0x1000000000000000000000000000000000000001',
  registry = '0x2000000000000000000000000000000000000002',
  batchId = '0x' + '1'.repeat(64),
  credentialId = '0x' + '2'.repeat(64);
const pending = {
  actorWallet: actor,
  chainId: 31337,
  credentialRegistry: registry,
  credentialId,
  status: 'PENDING',
  expired: false,
  valid: false,
  registrationAvailable: true,
};
let current: any, posts: number;
const response = (body: unknown) => ({ ok: true, json: async () => body });
beforeEach(() => {
  current = { ...pending };
  posts = 0;
  sessionStorage.clear();
  mock.submit.mockReset();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, options?: RequestInit) => {
      if (options?.method === 'POST') {
        posts++;
        return response({
          state: 'REGISTRATION_REQUIRED',
          transaction: { chainId: 31337, to: registry, data: '0x01', value: '0x0' },
        });
      }
      return response(current);
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it('never opens a wallet request until Continue is explicitly pressed, and submits only registration', async () => {
  mock.submit.mockImplementation(async (_tx, _actor, options) => {
    options.onSubmitted('0x' + 'a'.repeat(64));
    current = { ...pending, status: 'REGISTERED', valid: true, registrationAvailable: false };
  });
  render(<ProductBatchCredential batchId={batchId} />);
  const next = await screen.findByRole('button', { name: 'Register product credential' });
  expect(posts).toBe(0);
  expect(mock.submit).not.toHaveBeenCalled();
  fireEvent.click(next);
  fireEvent.click(next);
  await waitFor(() => expect(screen.queryByLabelText('Product credential')).toBeNull());
  expect(posts).toBe(1);
  expect(mock.submit).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: 'Register product credential' })).toBeNull();
  expect(sessionStorage.length).toBe(0);
});
it('keeps the existing product and allows retrying only registration after wallet rejection', async () => {
  mock.submit.mockRejectedValue(new Error('The wallet request was rejected.'));
  render(<ProductBatchCredential batchId={batchId} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Register product credential' }));
  expect(await screen.findByText('The wallet request was rejected.')).toBeTruthy();
  expect(screen.getByText(/Product creation/).textContent).toContain('Complete');
  expect(posts).toBe(1);
  expect(sessionStorage.length).toBe(0);
});
it('preserves a known submission across remount and retries reads without submitting another transaction', async () => {
  mock.submit.mockImplementation(async (_tx, _actor, options) => {
    options.onSubmitted('0x' + 'b'.repeat(64));
    throw new Error('Confirmation is temporarily unavailable.');
  });
  const view = render(<ProductBatchCredential batchId={batchId} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Register product credential' }));
  await screen.findByText('Confirmation is temporarily unavailable.');
  view.unmount();
  render(<ProductBatchCredential batchId={batchId} />);
  await screen.findByRole('button', { name: 'Check for updates' });
  expect(screen.queryByRole('button', { name: 'Register product credential' })).toBeNull();
  current = { ...pending, status: 'REGISTERED', valid: true, registrationAvailable: false };
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  await waitFor(() => expect(screen.queryByLabelText('Product credential')).toBeNull());
  expect(posts).toBe(1);
  expect(mock.submit).toHaveBeenCalledTimes(1);
});
it('does not offer a second signature after a confirmed-but-delayed readback', async () => {
  mock.submit.mockImplementation(async (_tx, _actor, options) =>
    options.onSubmitted('0x' + 'c'.repeat(64)),
  );
  render(<ProductBatchCredential batchId={batchId} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Register product credential' }));
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Register product credential' })).toBeNull(),
  );
  await screen.findByRole('button', { name: 'Check for updates' });
  expect(posts).toBe(1);
  expect(sessionStorage.length).toBe(1);
});
it('shows an honest upgrade/unavailable error instead of inventing a batch credential', async () => {
  vi.mocked(fetch).mockResolvedValue({
    ok: false,
    json: async () => ({
      error: {
        code: 'BATCH_UPGRADE_REQUIRED',
        message: 'This older batch requires an approved upgrade.',
      },
    }),
  } as Response);
  render(<ProductBatchCredential batchId={batchId} />);
  expect(await screen.findByText('This older batch requires an approved upgrade.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Register product credential' })).toBeNull();
  expect(mock.submit).not.toHaveBeenCalled();
});
