// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { targetChainId } from '../../config/chain';

const api = vi.hoisted(() => ({ orders: vi.fn(), prepare: vi.fn(), read: vi.fn() }));
vi.mock('./orders.api', () => ({ getOrders: api.orders, invalidateOrderCaches: vi.fn() }));
vi.mock('../production-flow/production-flow.api', () => ({
  prepareEvidenceRequest: api.prepare,
  getEvidenceDetails: api.read,
}));
vi.mock('../production-flow/production-flow.transaction', () => ({
  submitProductionTransaction: vi.fn().mockResolvedValue({}),
}));
vi.mock('../auth/metamask-connection', async (original) => ({
  ...(await original<typeof import('../auth/metamask-connection')>()),
  getConnectedWalletProvider: () => ({ request: vi.fn() }),
}));
// Only the action matters here; the catalogue screens have their own tests.
vi.mock('./CatalogueBrowser', () => ({
  CatalogueSkeleton: () => null,
  CatalogueBrowser: ({ busy, onEvidenceRequest }: any) => (
    <button
      disabled={busy}
      onClick={() =>
        void onEvidenceRequest(
          { itemId: 'item', kind: 1, seller: 'supplier' },
          {
            batchId: 'batch',
            claims: [],
            requiredClaims: [],
            reason: 'Check origin',
            deadline: '2030-01-01T00:00',
          },
        )
      }
    >
      Ask for evidence
    </button>
  ),
}));
import { OrdersPage } from './OrdersPage';

afterEach(cleanup);

it('reads only the new evidence request and does not wait for the catalogue reload', async () => {
  api.orders
    .mockResolvedValueOnce({
      actor: '0x1000000000000000000000000000000000000001',
      role: 'MANUFACTURER',
      catalogue: [],
      orders: [],
      locations: [],
    })
    .mockReturnValue(new Promise(() => undefined));
  api.prepare.mockResolvedValue({
    requestId: '0xrequest',
    transaction: { chainId: Number(targetChainId), to: '0x1', data: '0x', value: '0x0' },
  });
  api.read.mockResolvedValue({ status: 1, dueAt: 1, presentationExpiresAt: 0 });
  render(
    <MemoryRouter>
      <OrdersPage role="manufacturer" />
    </MemoryRouter>,
  );
  const ask = await screen.findByRole('button', { name: 'Ask for evidence' });
  fireEvent.click(ask);
  expect(await screen.findByText(/Information requested/)).toBeTruthy();
  expect(api.read).toHaveBeenCalledWith('0xrequest');
  expect((ask as HTMLButtonElement).disabled).toBe(false);
  expect(api.orders).toHaveBeenCalledTimes(2);
});
