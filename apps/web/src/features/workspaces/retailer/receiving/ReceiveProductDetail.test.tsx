// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const transferId = `0x${'11'.repeat(32)}`;
const mocks = vi.hoisted(() => ({ orders: vi.fn() }));
vi.mock('../../../orders/orders.api', () => ({ getOrders: mocks.orders }));
vi.mock('../../../orders/CredentialPanelWithModal', () => ({
  CredentialPanelWithModal: ({ onChanged }: { onChanged: () => void }) => (
    <button onClick={onChanged}>Credential panel</button>
  ),
}));
vi.mock('../../../blockchain/useOperationalData', () => ({
  useOperationalData: () => ({
    loading: false,
    error: '',
    data: {
      ingredientBatches: [],
      productBatches: [],
      evidenceRequests: [],
      transfers: [
        {
          transferId,
          productBatchId: `0x${'22'.repeat(32)}`,
          sender: '0x1000000000000000000000000000000000000001',
          senderName: 'Bayside Distributor',
          recipient: '0x2000000000000000000000000000000000000002',
          recipientName: 'Central Retailer',
          quantity: '24',
          dispatchedAt: 1_800_000_000,
          expectedAt: 1_800_086_400,
          status: 1,
          usable: '0',
          damaged: '0',
          rejected: '0',
        },
      ],
    },
  }),
}));

import { ReceiveProduct } from './ReceiveProductDetail';

describe('retailer receipt process detail', () => {
  afterEach(cleanup);

  it('shows the credential panel of this shipment and re-reads only it after a change', async () => {
    mocks.orders.mockResolvedValue({
      actor: '0x2000000000000000000000000000000000000002',
      logistics: { shipments: [{ shipmentId: transferId, credentialPanel: {} }] },
    });
    render(<ReceiveProduct shipmentId={transferId} onBack={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Credential panel' }));
    await waitFor(() =>
      expect(mocks.orders).toHaveBeenLastCalledWith('shipment-detail', {
        shipmentId: transferId,
        refresh: 'sync',
      }),
    );
  });

  it('uses the shared four-stage process layout and keeps technical values collapsed', () => {
    mocks.orders.mockRejectedValue(new Error('unavailable'));
    render(<ReceiveProduct shipmentId={transferId} onBack={vi.fn()} />);

    expect(screen.getByRole('heading', { name: 'Shipment receipt' })).toBeTruthy();
    const progress = screen.getByRole('list', { name: 'Retailer receipt progress' });
    expect(within(progress).getAllByRole('listitem')).toHaveLength(4);
    expect(screen.getByText('Bayside Distributor')).toBeTruthy();
    expect(screen.getByText('Central Retailer')).toBeTruthy();
    expect(screen.getByText('Technical details').closest('details')?.hasAttribute('open')).toBe(
      false,
    );
  });
});
