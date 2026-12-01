// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { TransactionProgress } from './TransactionProgress';
import {
  beginTransaction,
  beginWorkflowProgress,
  transactionProgress,
} from '../../features/blockchain/transaction-progress';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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
  expect(screen.getByText('Create product').getAttribute('data-complete')).toBe('true');

  // A nested step joins the workflow and cannot close it.
  act(() => {
    const nested = beginWorkflowProgress(['Other']);
    nested.finish();
  });
  expect(screen.getByText('Attach image')).toBeTruthy();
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
  expect(screen.getByText('Waiting for confirmation', { selector: 'strong' })).toBeTruthy();
  act(() => progress.finish());
  expect(close).toHaveBeenCalledOnce();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.body.style.overflow).toBe('');
  trigger.remove();
});
