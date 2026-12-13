// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ list: vi.fn(), one: vi.fn() }));
vi.mock('../../../blockchain/blockchain.api', () => ({
  getApplications: mocks.list,
  getApplication: mocks.one,
}));
vi.mock('./ApplicationDetail', () => ({
  AppDetail: ({ onChanged }: { onChanged: (status: string) => void }) => (
    <>
      <button onClick={() => onChanged('rejected')}>Confirm decision</button>
      <button onClick={() => onChanged('approved')}>Confirm approval</button>
    </>
  ),
}));
import { Applications } from './ApplicationsPage';

const row = {
  id: '0x1234',
  applicant: '0x1000000000000000000000000000000000000001',
  companyName: 'Registered supplier',
  requestedRole: 'Supplier',
  status: 'pending',
  submittedAt: 1,
  updatedAt: 1,
};
afterEach(cleanup);

it('closes the detail with the decided status and keeps it over an older list answer', async () => {
  // A refusal ends the read at once, so it cannot be shared with the next test.
  mocks.one.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 403 }));
  let answer!: (value: unknown) => void;
  mocks.list.mockResolvedValueOnce({ applications: [row] }).mockImplementation(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  render(<Applications />);
  fireEvent.click(await screen.findByRole('button', { name: 'Review application' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm decision' }));

  // The list reload is still running: the decided row is already on screen.
  expect(screen.getByRole('table').textContent).toContain('Rejected');
  await act(async () => answer({ applications: [row] }));
  expect(screen.getByRole('table').textContent).toContain('Rejected');
  expect(screen.getByRole('table').textContent).not.toContain('Pending');
});

it('shows the decided record from its own read and keeps it over an older list answer', async () => {
  let answer!: (value: unknown) => void;
  mocks.list
    .mockReset()
    .mockResolvedValueOnce({ applications: [row] })
    .mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
  // The chain already shows a later state than the receipt set.
  mocks.one.mockResolvedValue({ application: { ...row, status: 'withdrawn', updatedAt: 3 } });
  render(<Applications />);
  fireEvent.click(await screen.findByRole('button', { name: 'Review application' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm decision' }));
  await waitFor(() => expect(screen.getByRole('table').textContent).toContain('Withdrawn'));
  expect(mocks.one).toHaveBeenCalledWith(row.id);
  await act(async () => answer({ applications: [{ ...row, status: 'rejected', updatedAt: 2 }] }));
  expect(screen.getByRole('table').textContent).toContain('Withdrawn');
});

it('keeps the decided row when the list reload fails', async () => {
  mocks.one.mockReset().mockRejectedValue(Object.assign(new Error('unavailable'), { status: 403 }));
  mocks.list
    .mockReset()
    .mockResolvedValueOnce({ applications: [row] })
    .mockRejectedValue(new Error('offline'));
  render(<Applications />);
  fireEvent.click(await screen.findByRole('button', { name: 'Review application' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm decision' }));
  expect(await screen.findByText(/Applications unavailable: offline/)).toBeTruthy();
  expect(screen.getByRole('table').textContent).toContain('Rejected');
});

it('reads an approved application again until the node has the decision', async () => {
  mocks.list
    .mockReset()
    .mockResolvedValueOnce({ applications: [row] })
    .mockImplementation(() => new Promise(() => undefined));
  mocks.one
    .mockReset()
    .mockResolvedValueOnce({ application: row })
    .mockResolvedValue({ application: { ...row, status: 'withdrawn', updatedAt: 3 } });
  render(<Applications />);
  fireEvent.click(await screen.findByRole('button', { name: 'Review application' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm approval' }));
  expect(screen.getByRole('table').textContent).toContain('Approved');
  // The second read shows a later state, so the row can only say it after the retry.
  await waitFor(() => expect(screen.getByRole('table').textContent).toContain('Withdrawn'), {
    timeout: 4000,
  });
});
