// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { TransactionProgress } from './TransactionProgress';
import {
  beginTransaction,
  beginWorkflowProgress,
  continueWorkflow,
  workflowContinuation,
} from '../../features/blockchain/transaction-progress';

afterEach(() => {
  act(() => workflowContinuation()?.finish(false));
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
  expect(screen.getByText('Custody accepted', { selector: 'strong' })).toBeTruthy();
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

it('keeps one dialog through explicit image continuation, preparation and wallet confirmation', async () => {
  const view = render(
    <StrictMode>
      <TransactionProgress />
    </StrictMode>,
  );
  let flow!: ReturnType<typeof beginWorkflowProgress>;
  let decision!: Promise<boolean>;
  act(() => {
    flow = beginWorkflowProgress(['Create product', 'Attach image'], 1, 'Preparing image');
    decision = continueWorkflow({
      completed: 'Product created',
      next: 'Attach image',
      reason: 'Image attachment is a separate transaction.',
      continueLabel: 'Continue to attach image',
      deferLabel: 'Do this later',
    });
  });
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  expect(screen.getByText('Create product').getAttribute('data-complete')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Continue to attach image' }));
  expect(await decision).toBe(true);
  expect(screen.getByText('Preparing image', { selector: 'strong' })).toBeTruthy();
  let transaction!: ReturnType<typeof beginTransaction>;
  act(() => {
    transaction = beginTransaction();
  });
  expect(screen.getByText('Confirm in MetaMask', { selector: 'strong' })).toBeTruthy();
  const cancel = new Event('cancel', { cancelable: true });
  fireEvent(screen.getByRole('dialog'), cancel);
  expect(cancel.defaultPrevented).toBe(true);
  act(() => transaction.confirming());
  expect(screen.getByText('Waiting for confirmation', { selector: 'strong' })).toBeTruthy();
  view.unmount();
  // Removing the UI does not cancel or complete an active wallet submission.
  act(() => {
    transaction.finish();
    flow.finish();
  });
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
