// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TransactionProgress } from './TransactionProgress';
import { beginTransaction, continueWorkflow } from '../../features/blockchain/transaction-progress';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});

it('shows a separate keyboard-accessible Continue step and allows cancellation', async () => {
  render(<TransactionProgress />);
  let result!: Promise<boolean>;
  act(() => {
    result = continueWorkflow({
      completed: 'Custody accepted',
      next: 'Confirm physical receipt',
      reason: 'Acceptance does not record physical receipt.',
    });
  });
  expect(screen.getByRole('dialog', { name: 'Continue wallet workflow' })).toBeTruthy();
  expect(screen.getByText('Custody accepted')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(await result).toBe(false);
  act(() => {
    result = continueWorkflow({
      completed: 'Custody accepted',
      next: 'Confirm physical receipt',
      reason: 'Acceptance does not record physical receipt.',
    });
  });
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  expect(await result).toBe(true);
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
  expect(screen.getByText('Confirming transaction', { selector: 'strong' })).toBeTruthy();
  act(() => progress.finish());
  expect(close).toHaveBeenCalledOnce();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.body.style.overflow).toBe('');
  trigger.remove();
});
