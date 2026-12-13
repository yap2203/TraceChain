// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ attach: vi.fn() }));
vi.mock('../orders/orders.api', () => ({
  attachCompanyCredential: vi.fn(),
  attachTransferCompanyCredential: api.attach,
}));
vi.mock('../auth/auth.api', () => ({
  getMyCompanyIdentity: vi.fn().mockResolvedValue({
    identity: {
      lifecycleStatus: 'ACTIVE',
      registryCredentialId: '0x1',
      companyName: 'Swift',
      role: 'DISTRIBUTOR',
      associatedWallet: '0x1000000000000000000000000000000000000001',
    },
  }),
}));
import type { ResolvedCustodyTransfer } from './custody-transfer.types';
import { TransferQrScanner } from './TransferQrScanner';

afterEach(cleanup);

const recipient = '0x1000000000000000000000000000000000000001';
const transfer = (attached: boolean): ResolvedCustodyTransfer => ({
  damaged: '0',
  dispatchedAt: 1_762_416_000,
  expectedAt: 1_762_502_400,
  productBatchId: '0x2',
  productName: 'Bars',
  productReference: 'PB-1',
  quantity: '250',
  recipient,
  rejected: '0',
  sender: '0x3000000000000000000000000000000000000003',
  status: 1,
  transferId: '0x3',
  usable: '0',
  companyCredentials: [
    { roleLabel: 'Recipient', wallet: recipient, attached, credentialId: '0x1', status: 'ACTIVE' },
  ],
});

it('does not offer to sign again when the re-read after attaching fails', async () => {
  api.attach.mockResolvedValue({});
  const refreshTransfer = vi.fn().mockRejectedValue(new Error('offline'));
  render(
    <TransferQrScanner
      initialPayload="payload"
      resolvePayload={vi.fn().mockResolvedValue(transfer(false))}
      refreshTransfer={refreshTransfer}
    />,
  );
  fireEvent.click(await screen.findByRole('switch', { name: /Attach my company credential/ }));
  expect(await screen.findByText('Company credential attached.')).toBeTruthy();
  await waitFor(() =>
    expect(screen.queryByRole('switch', { name: /Attach my company credential/ })).toBeNull(),
  );
  expect(screen.queryByText('Could not attach your company credential.')).toBeNull();
});

it('re-reads only this transfer after its company credential is attached', async () => {
  api.attach.mockResolvedValue({});
  const refreshTransfer = vi.fn().mockResolvedValue(transfer(true));
  render(
    <TransferQrScanner
      initialPayload="payload"
      resolvePayload={vi.fn().mockResolvedValue(transfer(false))}
      refreshTransfer={refreshTransfer}
    />,
  );
  fireEvent.click(await screen.findByRole('switch', { name: /Attach my company credential/ }));
  expect(await screen.findByText('Company name')).toBeTruthy();
  expect(screen.queryByText('No credential attached')).toBeNull();
  expect(screen.queryByRole('switch', { name: /Attach my company credential/ })).toBeNull();
  expect(refreshTransfer).toHaveBeenCalledWith('0x3');
});
