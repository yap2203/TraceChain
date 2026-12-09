// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ send: vi.fn(), provider: vi.fn(() => ({})) }));
vi.mock('../../../auth/metamask-connection', () => ({
  getConnectedWalletProvider: mocks.provider,
}));
vi.mock('../../../blockchain/blockchain.api', () => ({ sendPreparedTransaction: mocks.send }));
vi.mock('ethers', () => ({
  BrowserProvider: class {
    getSigner() {
      return Promise.resolve({});
    }
  },
}));
import { updatePermission, type PermissionUpdate } from './permission-update';
const prepare = vi.fn(async () => ({ chainId: 31337, to: 'registry', data: '0x', value: '0x0' }));
const read = vi.fn(async () => 2);
const progress = vi.fn();
const options = (operation: PermissionUpdate = {}) => ({
  operation,
  prepare,
  read,
  progress,
  matches: (value: number) => value === 2,
  signal: new AbortController().signal,
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.provider.mockReturnValue({});
  read.mockResolvedValue(2);
  mocks.send.mockResolvedValue({ hash: 'tx', wait: async () => ({ status: 1 }) });
});
afterEach(() => vi.useRealTimers());
it('uses the connected mobile provider and reports confirmation before state refresh', async () => {
  await expect(updatePermission(options())).resolves.toBe(2);
  expect(mocks.provider).toHaveBeenCalled();
  expect(progress.mock.calls.map((call) => call[0])).toEqual([
    'Preparing permission change…',
    'Confirm the permission change in MetaMask…',
    'Transaction submitted. Waiting for confirmation…',
    'Transaction confirmed. Updating permissions…',
  ]);
});
it('does not read a new permission before the transaction confirms', async () => {
  let finish!: (receipt: { status: number }) => void;
  mocks.send.mockResolvedValue({
    hash: 'tx',
    wait: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  const pending = updatePermission(options());
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  expect(read).not.toHaveBeenCalled();
  finish({ status: 1 });
  await pending;
});
it('retries delayed authoritative reads without submitting another transaction', async () => {
  vi.useFakeTimers();
  read.mockResolvedValueOnce(0).mockResolvedValue(2);
  const operation: PermissionUpdate = {};
  const pending = updatePermission(options(operation));
  await vi.advanceTimersByTimeAsync(1500);
  await expect(pending).resolves.toBe(2);
  expect(operation.confirmed).toBe(true);
  expect(mocks.send).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(2);
});
it('retains a confirmed outcome after readback timeout and resumes only reads', async () => {
  vi.useFakeTimers();
  read.mockResolvedValue(0);
  const operation: PermissionUpdate = {};
  const pending = updatePermission(options(operation));
  const failure = expect(pending).rejects.toThrow('confirmed on the blockchain');
  await vi.advanceTimersByTimeAsync(65000);
  await failure;
  read.mockResolvedValue(2);
  await updatePermission(options(operation));
  expect(mocks.send).toHaveBeenCalledTimes(1);
  expect(prepare).toHaveBeenCalledTimes(1);
});
it('keeps an uncertain submitted transaction and checks it again without resending', async () => {
  const wait = vi
    .fn()
    .mockRejectedValueOnce(new Error('RPC unavailable'))
    .mockResolvedValue({ status: 1 });
  mocks.send.mockResolvedValue({ hash: 'tx', wait });
  const operation: PermissionUpdate = {};
  await expect(updatePermission(options(operation))).rejects.toThrow('RPC unavailable');
  await updatePermission(options(operation));
  expect(mocks.send).toHaveBeenCalledTimes(1);
});
it('does not treat rejection or a mined failure as success', async () => {
  mocks.send.mockRejectedValueOnce(new Error('User rejected'));
  await expect(updatePermission(options())).rejects.toThrow('User rejected');
  expect(read).not.toHaveBeenCalled();
  const operation: PermissionUpdate = {};
  mocks.send.mockResolvedValue({ hash: 'tx', wait: async () => ({ status: 0 }) });
  await expect(updatePermission(options(operation))).rejects.toThrow('did not confirm');
  expect(operation.failed).toBe(true);
  expect(read).not.toHaveBeenCalled();
});
