// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ list: vi.fn(), details: vi.fn(), review: vi.fn() }));
vi.mock('../../../production-flow/production-flow.api', () => ({
  listEvidenceRequests: mocks.list,
  getEvidenceDetails: mocks.details,
  reviewEvidence: mocks.review,
  listRetailerEvidenceOptions: async () => ({ options: [] }),
  prepareEvidenceClose: vi.fn(),
}));
vi.mock('../../../orders/orders.api', () => ({ getOrders: async () => ({ catalogue: [] }) }));
vi.mock('../../../production-flow/production-flow.transaction', () => ({
  completePreparedWorkflow: async () => ({}),
  WorkflowRefreshPendingError: class extends Error {},
}));
vi.mock('../../../production-flow/IngredientEvidenceReview', () => ({
  IngredientEvidenceReview: ({ actions }: { actions: React.ReactNode }) => <>{actions}</>,
}));
vi.mock('../../../orders/EvidenceParts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../orders/EvidenceParts')>()),
  EvidenceDecision: ({ onReject }: { onReject: (reason: string) => void }) => (
    <button onClick={() => onReject('Wrong batch')}>Reject</button>
  ),
}));

import { RetailerEvidenceRequests } from './EvidenceRequestsPage';

afterEach(cleanup);

it('re-reads only the rejected request instead of reloading the list', async () => {
  mocks.list.mockResolvedValue({
    requests: [
      {
        requestId: 'request',
        ingredientBatchId: 'batch',
        supplier: 'supplier',
        supplierName: 'Cocoa Supplier',
        dueAt: 2000000000,
        updatedAt: 1,
        status: 2,
      },
    ],
  });
  mocks.review.mockResolvedValue({ requestId: 'request', status: 2, sharedClaims: {} });
  mocks.details.mockResolvedValue({ status: 5, dueAt: 2000000000, presentationExpiresAt: 0 });
  render(
    <MemoryRouter>
      <RetailerEvidenceRequests />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Review evidence' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
  expect(await screen.findByText('Rejected')).toBeTruthy();
  expect(mocks.details).toHaveBeenCalledWith('request');
  expect(mocks.list).toHaveBeenCalledTimes(1);
});
