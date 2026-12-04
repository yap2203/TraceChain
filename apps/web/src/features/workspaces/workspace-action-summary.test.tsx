// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { authRequestScope, resetAuthRequestScope } from '../auth/auth-request-scope';
import {
  invalidateNavigationActions,
  navigationActionCount,
  observeNavigationData,
  refreshWorkspaceActions,
  registerActionCountScope,
  useNavigationActions,
} from './action-counts';
const wallet = '0x1000000000000000000000000000000000000001',
  other = '0x2000000000000000000000000000000000000002';
const reply = (ids: string[], actor = wallet) => ({
  ok: true,
  json: async () => ({
    actor,
    role: 'supplier',
    chainId: 31337,
    ordersAddress: other,
    pages: {
      orders: ids,
      transfers: [],
      shipments: [],
      'product-shipments': [],
      requests: [],
      'sent-requests': [],
    },
  }),
});
function Harness({ actor = wallet }: { actor?: string }) {
  const pages = useNavigationActions(actor, 'supplier');
  return <output aria-label="count">{String(navigationActionCount(pages, ['orders']))}</output>;
}
afterEach(() => {
  cleanup();
  resetAuthRequestScope();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it('loads badges after login without opening any destination and deduplicates StrictMode mounts', async () => {
  const fetch = vi.fn(async (_url: string) => reply(['order:one']));
  vi.stubGlobal('fetch', fetch);
  render(
    <StrictMode>
      <Harness />
    </StrictMode>,
  );
  expect(screen.getByLabelText('count').textContent).toBe('loading');
  await waitFor(() => expect(screen.getByLabelText('count').textContent).toBe('1'));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toContain('/api/orders/action-counts');
  observeNavigationData('', { actor: wallet, orders: [] }, authRequestScope());
  expect(screen.getByLabelText('count').textContent).toBe('1');
});
it('refreshes confirmed actions without another destination fetch and removes the resolved count', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(reply(['order:one']))
    .mockResolvedValue(reply([]));
  vi.stubGlobal('fetch', fetch);
  render(<Harness />);
  await screen.findByText('1');
  act(() => invalidateNavigationActions());
  expect(screen.getByLabelText('count').textContent).toBe('loading');
  await screen.findByText('0');
  expect(fetch).toHaveBeenCalledTimes(2);
});
it('does not trigger forced action-counts refresh on read-only page navigation', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const fetch = vi.fn(async () => reply([]));
  vi.stubGlobal('fetch', fetch);
  const { observeNavigationData } = await import('./action-counts');
  registerActionCountScope(wallet, 'manufacturer');
  await refreshWorkspaceActions();
  expect(fetch).toHaveBeenCalledTimes(1);
  now += 10_000;
  observeNavigationData(
    '?scope=browse',
    {
      actor: wallet,
      chainId: 11155111,
      ordersAddress: '0x0000000000000000000000000000000000000001',
      orders: [],
    } as any,
    authRequestScope(),
  );
  observeNavigationData('/operations', { actorWallet: wallet } as any, authRequestScope());
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('ignores a response started before confirmation and coalesces simultaneous forced refreshes', async () => {
  let finish!: (value: ReturnType<typeof reply>) => void;
  const fetch = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue(reply([]));
  vi.stubGlobal('fetch', fetch);
  const entry = registerActionCountScope(wallet, 'supplier');
  const first = refreshWorkspaceActions();
  const second = refreshWorkspaceActions(undefined, true);
  const third = refreshWorkspaceActions(undefined, true);
  expect(second).toBe(third);
  finish(reply(['order:old']));
  await first;
  expect(navigationActionCount(entry.snapshot, ['orders'])).toBe('loading');
  await second;
  expect(navigationActionCount(entry.snapshot, ['orders'])).toBe(0);
  expect(fetch).toHaveBeenCalledTimes(2);
});
it('does not let an old wallet response populate the new wallet scope', async () => {
  let finish!: (value: ReturnType<typeof reply>) => void;
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue(reply([], other)),
  );
  registerActionCountScope(wallet, 'supplier');
  const old = refreshWorkspaceActions();
  resetAuthRequestScope();
  const current = registerActionCountScope(other, 'supplier');
  await refreshWorkspaceActions();
  finish(reply(['order:old']));
  await old;
  expect(navigationActionCount(current.snapshot, ['orders'])).toBe(0);
});
it('keeps outages unavailable rather than reporting zero or retaining a red count', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(reply(['order:one']))
      .mockRejectedValue(new Error('offline')),
  );
  const entry = registerActionCountScope(wallet, 'supplier');
  await refreshWorkspaceActions();
  await refreshWorkspaceActions(undefined, true);
  expect(navigationActionCount(entry.snapshot, ['orders'])).toBeNull();
});
it('keeps confirmed-but-indexing counts loading and uses bounded read-only followup', async () => {
  vi.useFakeTimers();
  try {
    const pending = {
      ok: true,
      json: async () => ({ ...(await reply([]).json()), updating: true }),
    };
    const fetch = vi.fn().mockResolvedValueOnce(pending).mockResolvedValue(reply([]));
    vi.stubGlobal('fetch', fetch);
    const entry = registerActionCountScope(wallet, 'supplier');
    const load = refreshWorkspaceActions();
    await vi.advanceTimersByTimeAsync(0);
    expect(navigationActionCount(entry.snapshot, ['orders'])).toBe('loading');
    await vi.advanceTimersByTimeAsync(1500);
    await load;
    expect(navigationActionCount(entry.snapshot, ['orders'])).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
it('bounds focus/visibility refreshes and does not refetch when the component merely rerenders', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const fetch = vi.fn(async () => reply([]));
  vi.stubGlobal('fetch', fetch);
  const view = render(<Harness />);
  await screen.findByText('0');
  view.rerender(<Harness />);
  act(() => window.dispatchEvent(new Event('focus')));
  expect(fetch).toHaveBeenCalledTimes(1);
  now += 31_000;
  act(() => {
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('focus'));
  });
  await screen.findByText('0');
  expect(fetch).toHaveBeenCalledTimes(2);
});
it('does not trigger forced action-counts refresh on read-only page navigation', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const fetch = vi.fn(async () => reply([]));
  vi.stubGlobal('fetch', fetch);
  const { observeNavigationData } = await import('./action-counts');
  registerActionCountScope(wallet, 'manufacturer');
  await refreshWorkspaceActions();
  expect(fetch).toHaveBeenCalledTimes(1);
  now += 10_000;
  observeNavigationData(
    '?scope=browse',
    {
      actor: wallet,
      chainId: 11155111,
      ordersAddress: '0x0000000000000000000000000000000000000001',
      orders: [],
    } as any,
    authRequestScope(),
  );
  observeNavigationData('/operations', { actorWallet: wallet } as any, authRequestScope());
  expect(fetch).toHaveBeenCalledTimes(1);
});
