// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ batch: vi.fn(), orders: vi.fn() }));
vi.mock('./ingredient-batch.api', () => ({
  getIngredientBatch: mocks.batch,
  getCertificationDocument: vi.fn(),
}));
vi.mock('../../../orders/orders.api', () => ({ getSupplierInventoryBatch: mocks.orders }));
import { IngredientBatchDetail } from './IngredientBatchDetail';

const batchId = '0x' + 'ab'.repeat(32);
const wallet = '0x1000000000000000000000000000000000000001';
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('shows signed facts with readable labels and the editable listing separately', async () => {
  mocks.batch.mockResolvedValue({
    batch: {
      batchId,
      batchReference: 'COCOA-001',
      ingredientName: 'Cocoa powder',
      category: 'cocoa',
      quantity: '1234000',
      availableQuantity: '1000000',
      unit: 'g',
      producedAt: 1_790_000_000,
      expiresAt: 1_800_000_000,
      status: 1,
      supplier: wallet,
      credentialId: '0x' + '01'.repeat(32),
      metadataHash: '0x' + '02'.repeat(32),
      encryptedCid: 'cid',
      origin: 'Åland Islands',
      originDetails: { countryCode: 'AX', countryName: 'Åland Islands' },
      allergen: { kind: 'unknown' },
      allergenInformation: 'Unknown',
      certifications: [],
      certificationEntries: [
        {
          id: 'c1',
          name: 'Organic',
          issuer: 'Cert Body',
          reference: 'ORG-1',
          noExpiry: true,
          scope: 'This batch',
          documents: [
            {
              id: 'd1',
              fileName: 'certificate.png',
              mimeType: 'image/png',
              size: 2048,
              sha256: '0x',
              cid: 'x',
            },
          ],
        },
      ],
    },
  });
  mocks.orders.mockResolvedValue({
    actor: wallet,
    catalogue: [{ batches: [batchId], seller: wallet, name: 'Cocoa listing', category: 'cocoa' }],
  });
  render(<IngredientBatchDetail batchId={batchId} onBack={vi.fn()} />);

  const signed = await screen.findByRole('region', { name: 'Batch details' });
  expect(within(signed).getByText('1,234,000 g')).toBeTruthy();
  expect(
    within(screen.getByRole('region', { name: 'Origin' })).getByText('Åland Islands'),
  ).toBeTruthy();
  expect(screen.queryByText('AX')).toBeNull();
  expect(screen.queryByText('originDetails')).toBeNull();
  expect(
    within(screen.getByRole('region', { name: 'Allergen declaration' })).getByText('Unknown'),
  ).toBeTruthy();
  const certs = screen.getByRole('region', { name: 'Certifications (1)' });
  expect(within(certs).getByText('No expiry')).toBeTruthy();
  expect(within(certs).getByText('certificate.png')).toBeTruthy();
  expect(
    within(screen.getByRole('region', { name: 'Your listing' })).getByText('Cocoa listing'),
  ).toBeTruthy();
});

it.each([false, true])(
  'hides empty listing fields but preserves retrieval errors (failure: %s)',
  async (failure) => {
    mocks.batch.mockResolvedValue({
      batch: {
        batchId,
        batchReference: 'COCOA-EMPTY',
        ingredientName: 'Cocoa',
        quantity: '100',
        availableQuantity: '80',
        unit: 'g',
        status: 1,
        supplier: wallet,
        producedAt: 1790000000,
        expiresAt: 2000000000,
        certifications: [],
        certificationEntries: [],
      },
    });
    if (failure) mocks.orders.mockRejectedValue(new Error('RPC unavailable'));
    else mocks.orders.mockResolvedValue({ actor: wallet, catalogue: [] });
    render(<IngredientBatchDetail batchId={batchId} onBack={vi.fn()} />);
    await screen.findByRole('region', { name: 'Batch details' });
    expect(screen.queryByRole('region', { name: 'Your listing' })).toBeNull();
    expect(screen.queryByText('No description provided')).toBeNull();
    if (failure)
      expect(await screen.findByText(/current listing summary is unavailable/)).toBeTruthy();
    else expect(screen.queryByText(/current listing summary is unavailable/)).toBeNull();
  },
);

it('reads only this batch and shows not found for one the server does not have', async () => {
  mocks.batch.mockRejectedValue(Object.assign(new Error('no'), { code: 'BATCH_NOT_FOUND' }));
  mocks.orders.mockRejectedValue(new Error('no'));
  render(<IngredientBatchDetail batchId={batchId} onBack={vi.fn()} />);
  expect(await screen.findByText('Batch not found')).toBeTruthy();
  expect(mocks.batch).toHaveBeenCalledWith(batchId);
  expect(mocks.orders).toHaveBeenCalledWith(batchId, expect.any(AbortSignal));
});
