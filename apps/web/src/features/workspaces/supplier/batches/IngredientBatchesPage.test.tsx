// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ orders: vi.fn(), single: vi.fn(), upload: vi.fn() }));
vi.mock('../../../orders/orders.api', async (original) => ({
  ...(await original<typeof import('../../../orders/orders.api')>()),
  getOrders: api.orders,
  getSupplierInventoryBatch: api.single,
  uploadIngredientCatalogueImage: api.upload,
  imageFilePayload: vi.fn().mockResolvedValue({}),
  fetchCatalogueMedia: vi.fn().mockRejectedValue(new Error('missing')),
  prepareOrder: vi.fn().mockResolvedValue({ transaction: {} }),
}));
vi.mock('../../../production-flow/production-flow.transaction', async (original) => ({
  ...(await original<typeof import('../../../production-flow/production-flow.transaction')>()),
  submitProductionTransaction: vi.fn().mockResolvedValue(undefined),
}));
import { IngredientBatches } from './IngredientBatchesPage';

afterEach(cleanup);

const batchId = `0x${'11'.repeat(32)}`;
const inventory = (archived: boolean) => ({
  actor: '0x1000000000000000000000000000000000000001',
  catalogue: [
    {
      itemId: 'cocoa',
      kind: 1,
      seller: '0x1000000000000000000000000000000000000001',
      name: 'Cocoa Powder',
      unit: 'kg',
      archived,
      listingSupported: true,
      batches: [batchId],
      batchDetails: [{ batchId, status: 1, expiresAt: 2_000_000_000 }],
    },
  ],
  orders: [],
  shipments: [],
  locations: [],
});

it('shows an archive from the single-batch read and keeps it over an older list answer', async () => {
  // Every list answer still has the batch as it was before the archive.
  api.orders.mockResolvedValue(inventory(false));
  api.single.mockResolvedValue(inventory(true));
  render(
    <MemoryRouter>
      <IngredientBatches onNew={vi.fn()} />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'View details' }));
  fireEvent.click(screen.getByRole('button', { name: 'Archive listing' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm archive' }));

  await waitFor(() => expect(api.orders).toHaveBeenCalledTimes(2));
  expect(api.single).toHaveBeenCalledWith(batchId, expect.any(AbortSignal));
  expect(await screen.findByText('No batches match these filters')).toBeTruthy();
  expect(screen.getByText('Archived batches').parentElement?.textContent).toContain('1');
});

it('replaces an existing image without reading the list again', async () => {
  api.orders.mockReset();
  api.single.mockReset();
  const state = inventory(false);
  Object.assign(state.catalogue[0]!, { imagePath: `/catalogue/ingredients/${batchId}/image` });
  api.orders.mockResolvedValue(state);
  api.upload.mockResolvedValue({ state: 'COMPLETE' });
  render(
    <MemoryRouter>
      <IngredientBatches onNew={vi.fn()} />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'View details' }));
  fireEvent.change(document.querySelector('input[type="file"]')!, {
    target: { files: [new File(['photo'], 'cocoa.png', { type: 'image/png' })] },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Change image' }));
  await screen.findByText(/image updated/);
  expect(api.orders).toHaveBeenCalledTimes(1);
  expect(api.single).not.toHaveBeenCalled();
});

it('opens a just-registered batch before the list has it, and keeps it', async () => {
  let answer!: (value: unknown) => void;
  api.orders.mockReset().mockReturnValue(new Promise((resolve) => (answer = resolve)));
  api.single.mockReset().mockResolvedValue(inventory(false));
  render(
    <MemoryRouter>
      <IngredientBatches onNew={vi.fn()} openBatchId={batchId} />
    </MemoryRouter>,
  );
  expect(await screen.findByRole('button', { name: 'Archive listing' })).toBeTruthy();
  await act(async () => answer({ ...inventory(false), catalogue: [] }));
  expect(screen.getByRole('button', { name: 'Archive listing' })).toBeTruthy();
});

it('ends an unknown batch link at the not-found message', async () => {
  api.orders.mockReset().mockResolvedValue(inventory(false));
  api.single
    .mockReset()
    .mockRejectedValue(Object.assign(new Error('no'), { code: 'BATCH_NOT_FOUND' }));
  render(
    <MemoryRouter>
      <IngredientBatches onNew={vi.fn()} openBatchId={`0x${'99'.repeat(32)}`} />
    </MemoryRouter>,
  );
  expect(await screen.findByText(/This ingredient was not found/)).toBeTruthy();
});
