// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('../../../production-flow/production-flow.api', () => ({
  listEvidenceRequests: mocks.list,
}));
vi.mock('../batches/ingredient-batch.api', () => ({
  getIngredientBatches: async () => ({ batches: [] }),
}));

import { InformationRequests } from './InformationRequestsPage';

afterEach(cleanup);

it('shows the last received rows at once when the list is opened again', async () => {
  mocks.list.mockResolvedValueOnce({
    requests: [
      {
        requestId: 'request',
        requesterName: 'Cocoa Works',
        ingredientBatchId: 'batch',
        requester: 'manufacturer',
        dueAt: 2000000000,
        updatedAt: 1,
        status: 1,
      },
    ],
  });
  const page = () =>
    render(
      <MemoryRouter>
        <InformationRequests onRespond={vi.fn()} hideDirection />
      </MemoryRouter>,
    );
  page();
  await screen.findByText('Cocoa Works');
  cleanup();
  mocks.list.mockReturnValue(new Promise(() => undefined));
  page();
  expect(screen.getByText('Cocoa Works')).toBeTruthy();
});
