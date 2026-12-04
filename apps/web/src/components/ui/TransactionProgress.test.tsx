// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { TransactionProgress } from './TransactionProgress';
import {
  SUCCESS_MS,
  UPDATE_GRACE_MS,
  UPDATE_LIMIT_MS,
  trackPageRefresh,
  beginTransaction,
  beginWorkflowProgress,
  transactionProgress,
  dismissTransactionResult,
} from '../../features/blockchain/transaction-progress';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  act(() => dismissTransactionResult());
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});

it('stays up from the first transaction of a workflow to the last', () => {
  render(<TransactionProgress />);
  let flow!: ReturnType<typeof beginWorkflowProgress>;
  act(() => {
    flow = beginWorkflowProgress(['Create product', 'Attach image']);
  });
  let transaction!: ReturnType<typeof beginTransaction>;
  act(() => {
    transaction = beginTransaction();
  });
  expect(screen.getByText('Confirm in MetaMask', { selector: 'strong' })).toBeTruthy();
  act(() => transaction.confirming());
  act(() => {
    transaction.finish();
    flow.advance();
  });
  // Between the two transactions the dialog neither closes nor asks the user to continue.
  expect(transactionProgress()).toBe('preparing');
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.getByText('Create product').closest('li')!.dataset.state).toBe('done');

  // A nested step joins the workflow and cannot close it.
  act(() => {
    const nested = beginWorkflowProgress(['Other']);
    nested.finish();
  });
  expect(screen.queryByText('Other')).toBeNull();
  act(() => {
    transaction = beginTransaction();
  });
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  act(() => {
    transaction.finish();
    flow.finish();
  });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('opens a blocking modal, prevents Escape dismissal and restores the screen on completion', () => {
  const show = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  });
  const close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute('open');
  });
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value: show },
    close: { configurable: true, value: close },
  });
  const trigger = document.createElement('button');
  document.body.appendChild(trigger);
  trigger.focus();
  render(<TransactionProgress />);
  let progress!: ReturnType<typeof beginTransaction>;
  act(() => {
    progress = beginTransaction();
  });
  const dialog = screen.getByRole('dialog', { name: 'Transaction in progress' });
  expect(show).toHaveBeenCalledOnce();
  expect(document.body.style.overflow).toBe('hidden');
  const cancel = new Event('cancel', { cancelable: true });
  fireEvent(dialog, cancel);
  expect(cancel.defaultPrevented).toBe(true);
  act(() => progress.confirming());
  expect(
    screen.getByText('Waiting for blockchain confirmation', { selector: 'strong' }),
  ).toBeTruthy();
  act(() => progress.finish());
  expect(close).toHaveBeenCalledOnce();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.body.style.overflow).toBe('');
  trigger.remove();
});

it('ticks a confirmed transaction and then closes by itself', () => {
  vi.useFakeTimers();
  render(<TransactionProgress />);
  act(() => beginTransaction().succeed());
  expect(screen.getByText('Updating the page')).toBeTruthy();
  act(() => vi.advanceTimersByTime(UPDATE_GRACE_MS));
  expect(screen.getByText('Transaction confirmed')).toBeTruthy();
  act(() => vi.advanceTimersByTime(SUCCESS_MS));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps a failure on screen with its reason until it is closed', () => {
  render(<TransactionProgress />);
  let flow!: ReturnType<typeof beginWorkflowProgress>;
  act(() => {
    flow = beginWorkflowProgress(['Accept custody', 'Confirm receipt']);
    beginTransaction().fail('The wallet request was cancelled.');
    flow.finish();
  });
  expect(screen.getByText('Transaction was not completed')).toBeTruthy();
  expect(screen.getByText('The wallet request was cancelled.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.body.style.overflow).toBe('');
});

it('shows no success for a workflow that stopped after its first transaction', () => {
  render(<TransactionProgress />);
  act(() => {
    const flow = beginWorkflowProgress(['Approve request', 'Release delivery']);
    beginTransaction().succeed();
    flow.advance();
    flow.finish();
  });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('ticks only after the page has reloaded, keeping the finished step names', async () => {
  vi.useFakeTimers();
  render(<TransactionProgress />);
  let loaded!: () => void;
  act(() => {
    const flow = beginWorkflowProgress(['Approve request', 'Release delivery']);
    beginTransaction().succeed();
    flow.advance();
    beginTransaction().succeed();
    flow.advance();
    flow.finish();
    trackPageRefresh(new Promise<void>((resolve) => (loaded = resolve)));
  });
  act(() => vi.advanceTimersByTime(UPDATE_GRACE_MS * 4));
  expect(screen.getByText('Updating the page')).toBeTruthy();
  expect(screen.getByText('Release delivery')).toBeTruthy();
  expect(screen.queryByText('Transaction confirmed')).toBeNull();
  await act(async () => loaded());
  expect(screen.getByText('Transaction confirmed')).toBeTruthy();
});

it('stops waiting for a reload that never finishes', async () => {
  vi.useFakeTimers();
  render(<TransactionProgress />);
  let release!: () => void;
  act(() => {
    beginTransaction().succeed();
    trackPageRefresh(new Promise<void>((resolve) => (release = resolve)));
  });
  act(() => vi.advanceTimersByTime(UPDATE_LIMIT_MS));
  expect(screen.getByText('Transaction confirmed')).toBeTruthy();
  await act(async () => release());
});

it('shows Transaction confirmed — updating records without View transaction during loading and allows continuing in background', () => {
  render(<TransactionProgress />);
  const txHash = '0x' + 'ab'.repeat(32);
  act(() => {
    beginTransaction().succeed(txHash);
    trackPageRefresh(new Promise<void>(() => undefined));
  });
  expect(screen.getByText(/Transaction confirmed — updating records/)).toBeTruthy();
  expect(screen.queryByText(/View transaction/)).toBeNull();
  expect(screen.queryByText(/0xabababab/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Continue in background' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});
