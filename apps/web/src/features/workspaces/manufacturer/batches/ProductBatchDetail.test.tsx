// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  payload: vi.fn(),
  model: vi.fn(),
  reload: vi.fn(),
  pendingBlock: vi.fn(),
  single: vi.fn(),
  record: vi.fn(),
}));
vi.mock('../../../blockchain/min-block', async (original) => ({
  ...(await original<typeof import('../../../blockchain/min-block')>()),
  pendingMinBlock: mocks.pendingBlock,
}));
const batchId = `0x${'11'.repeat(32)}`;
vi.mock('../../../blockchain/useOperationalData', () => ({
  useOperationalData: () => ({
    loading: false,
    error: '',
    reload: mocks.reload,
    data: {
      actorWallet: '0x1000000000000000000000000000000000000001',
      productBatches: [
        {
          batchId: `0x${'11'.repeat(32)}`,
          manufacturer: '0x1000000000000000000000000000000000000001',
          manufacturerName: 'Registered Manufacturer',
          totalQuantity: '123',
          unit: `0x65616368${'00'.repeat(28)}`,
          status: 1,
          producedAt: 1790000000,
          expiresAt: 2000000000,
          metadataHash: 'recorded-hash',
          publicCid: 'recorded-cid',
          ingredients: [],
        },
        {
          batchId: `0x${'22'.repeat(32)}`,
          manufacturer: '0x2000000000000000000000000000000000000002',
          totalQuantity: '999',
          unit: 'g',
          status: 1,
          producedAt: 1790000000,
          expiresAt: 2000000000,
          ingredients: [],
        },
      ],
    },
  }),
}));
vi.mock('../../../orders/orders.api', () => ({
  imageFilePayload: vi
    .fn()
    .mockResolvedValue({ data: 'fixture', fileName: 'product.png', mimeType: 'image/png' }),
  uploadProductCatalogueImage: vi.fn().mockResolvedValue({
    state: 'COMPLETE',
    image: { path: '/catalogue/products/1/image' },
    transacted: false,
  }),
  fetchCatalogueMedia: vi.fn().mockRejectedValue(new Error('missing')),
  CatalogueMediaError: class extends Error {},
  saveProductPresentation: vi.fn().mockResolvedValue({ transacted: false }),
  getProductBatch: mocks.single,
  getProductPresentation: mocks.record,
  getOrders: vi.fn().mockResolvedValue({
    catalogue: [
      {
        batches: [`0x${'11'.repeat(32)}`],
        category: 'Confectionery',
        description: 'Finished cocoa product presentation.',
        currency: 'MYR',
        price: '12',
        productionLocation: 'factory-location',
        productionLocationName: 'Shah Alam Chocolate Plant',
        storageLocations: [],
      },
    ],
    locations: [{ location: 'factory-location', label: 'Shah Alam Chocolate Plant' }],
  }),
}));
vi.mock('../../../product-traceability/product-traceability.api', async (original) => ({
  ...(await original<typeof import('../../../product-traceability/product-traceability.api')>()),
  resolveProductTraceability: mocks.resolve,
  getProductQrConfiguration: vi.fn().mockResolvedValue({
    chainId: 11155111,
    productRegistryAddress: '0x1000000000000000000000000000000000000001',
    publicAppUrl: 'https://tracechain.example',
  }),
}));
vi.mock('../../../product-traceability/product-qr', async (original) => ({
  ...(await original<typeof import('../../../product-traceability/product-qr')>()),
  createConfiguredProductQrPayload: mocks.payload,
  createProductQrModel: mocks.model,
}));
import { ProductBatchDetail } from './ProductBatchDetail';
import {
  getOrders,
  saveProductPresentation,
  uploadProductCatalogueImage,
} from '../../../orders/orders.api';

const mount = () =>
  render(
    <ProductBatchDetail
      batchId={batchId}
      onBack={vi.fn()}
      onTransfer={vi.fn()}
      onIngredientDetail={vi.fn()}
    />,
  );
beforeEach(() => {
  vi.clearAllMocks();
  // By default the single read has not caught up, so the listing decides.
  mocks.record.mockReset().mockRejectedValue(new Error('unavailable'));
  mocks.payload.mockReturnValue('https://tracechain.example/trace/product');
  mocks.model.mockReturnValue({
    payload: 'https://tracechain.example/trace/product',
    modules: [[true]],
  });
  mocks.resolve.mockResolvedValue({
    product: { name: 'Recorded product', reference: 'PRODUCT-1' },
  });
});
afterEach(cleanup);

it('resumes a deferred image attachment on the existing product without recreating it', async () => {
  mount();
  const input = await screen.findByLabelText('Product image attachment');
  fireEvent.change(input, {
    target: { files: [new File(['photo'], 'product.png', { type: 'image/png' })] },
  });
  expect(uploadProductCatalogueImage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Upload image' }));
  await waitFor(() =>
    expect(uploadProductCatalogueImage).toHaveBeenCalledExactlyOnceWith(
      batchId,
      expect.objectContaining({ fileName: 'product.png' }),
    ),
  );
  expect(saveProductPresentation).not.toHaveBeenCalled();
});

it('keeps the listing for an identical image, which needs no transaction', async () => {
  const listing = await getOrders();
  vi.mocked(getOrders).mockClear();
  vi.mocked(getOrders).mockResolvedValueOnce({
    ...listing,
    catalogue: [{ ...listing.catalogue[0]!, imagePath: '/catalogue/products/1/image' }],
  });
  mount();
  await screen.findByRole('button', { name: 'Change image' });
  fireEvent.change(screen.getByLabelText('Product image attachment'), {
    target: { files: [new File(['photo'], 'product.png', { type: 'image/png' })] },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Change image' }));
  await waitFor(() => expect(uploadProductCatalogueImage).toHaveBeenCalled());
  await act(async () => undefined);
  expect(getOrders).toHaveBeenCalledTimes(1);
});

it('lets the owner edit description and price without changing immutable fields or the photo', async () => {
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Edit presentation' }));
  expect(screen.getByLabelText('Description (optional)')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Description (optional)'), {
    target: { value: 'Updated cocoa presentation' },
  });
  const original = await getOrders();
  vi.mocked(getOrders).mockResolvedValueOnce({
    ...original,
    catalogue: [{ ...original.catalogue[0], description: 'Updated cocoa presentation' }],
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save presentation' }));
  await waitFor(() =>
    expect(saveProductPresentation).toHaveBeenCalledWith(batchId, {
      expectedHash: `0x${'00'.repeat(32)}`,
      description: 'Updated cocoa presentation',
      category: 'Confectionery',
      price: '12',
      currency: 'MYR',
    }),
  );
  expect(await screen.findByText('Updated cocoa presentation')).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
});

describe('Manufacturer product detail layout & resilience', () => {
  it('does not open another Manufacturer product through a direct detail reference', () => {
    render(
      <ProductBatchDetail
        batchId={`0x${'22'.repeat(32)}`}
        onBack={vi.fn()}
        onTransfer={vi.fn()}
        onIngredientDetail={vi.fn()}
      />,
    );
    expect(screen.queryByText('999 g')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Product Traceability QR' })).toBeNull();
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.payload).not.toHaveBeenCalled();
  });
  it('keeps on-chain details usable when traceability metadata throws synchronously', async () => {
    const error = new Error('Traceability metadata unavailable.');
    mocks.payload.mockImplementation(() => {
      throw error;
    });
    mount();
    expect(screen.getByText('123 each')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Product Traceability QR' })).toBeNull();
    expect(screen.queryByText('Register product credential')).toBeNull();
    await waitFor(() => expect(mocks.payload).toHaveBeenCalledWith(batchId));
    expect(mocks.resolve).not.toHaveBeenCalled();
  });
  it('preserves product details when optional traceability retrieval fails', async () => {
    mocks.resolve.mockRejectedValue(new Error('RPC unavailable'));
    mount();
    await waitFor(() => expect(mocks.resolve).toHaveBeenCalled());
    expect(screen.getByText('123 each')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Product Traceability QR' })).toBeNull();
  });
  it('shows the resolved product without QR or separate credential registration box', async () => {
    mount();
    expect(await screen.findByRole('heading', { name: 'Recorded product', level: 2 })).toBeTruthy();
    expect(screen.getByText('123 each')).toBeTruthy();
    expect(screen.getByText('MYR 12.00 / each')).toBeTruthy();
    expect(screen.getByText('Finished cocoa product presentation.')).toBeTruthy();
    expect(screen.getByText('Shah Alam Chocolate Plant')).toBeTruthy();
    expect(screen.getByText('Raw on-chain unit')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Product Traceability QR' })).toBeNull();
    expect(screen.queryByText('Register product credential')).toBeNull();
  });
});

it('omits genuinely absent optional product fields after loading', async () => {
  vi.mocked(getOrders).mockResolvedValueOnce({
    actor: 'maker',
    role: 'MANUFACTURER',
    orders: [],
    shipments: [],
    locations: [],
    catalogue: [],
  });
  mount();
  await waitFor(() => expect(screen.queryByText('Indicative unit price')).toBeNull());
  expect(screen.queryByText('No product description provided.')).toBeNull();
  expect(screen.getByText('123 each')).toBeTruthy();
});

it('shows a failed listing retrieval instead of silently treating optional fields as absent', async () => {
  vi.mocked(getOrders).mockRejectedValueOnce(new Error('IPFS retrieval unavailable'));
  mount();
  expect(await screen.findByText('Product listing unavailable. Refresh to retry.')).toBeTruthy();
  expect(screen.getByText('Indicative unit price')).toBeTruthy();
  expect(screen.getByText('123 each')).toBeTruthy();
});

it('shows a product created moments ago from its own read, without a full reload', async () => {
  const created = `0x${'33'.repeat(32)}`;
  mocks.pendingBlock.mockReturnValue(12);
  mocks.single.mockResolvedValue({
    actorWallet: '0x1000000000000000000000000000000000000001',
    productBatch: {
      batchId: created,
      manufacturer: '0x1000000000000000000000000000000000000001',
      manufacturerName: 'New Manufacturer',
      totalQuantity: '7',
      unit: `0x65616368${'00'.repeat(28)}`,
      status: 1,
      producedAt: 1790000000,
      expiresAt: 2000000000,
      ingredients: [],
    },
  });
  render(
    <ProductBatchDetail
      batchId={created}
      onBack={vi.fn()}
      onTransfer={vi.fn()}
      onIngredientDetail={vi.fn()}
    />,
  );
  expect(screen.queryByText('Product not found')).toBeNull();
  expect(await screen.findByText('New Manufacturer')).toBeTruthy();
  expect(mocks.reload).not.toHaveBeenCalled();
});

it('keeps a saved presentation over a listing that predates it until the new hash arrives', async () => {
  const before = await getOrders();
  const listing = (description: string, presentationHash: string) => ({
    ...before,
    catalogue: [{ ...before.catalogue[0]!, description, presentationHash }],
  });
  vi.mocked(saveProductPresentation).mockResolvedValueOnce({ transacted: true });
  const stale = listing('Finished cocoa product presentation.', '0xold');
  vi.mocked(getOrders).mockResolvedValueOnce(stale).mockResolvedValueOnce(stale);
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Edit presentation' }));
  fireEvent.change(screen.getByLabelText('Description (optional)'), {
    target: { value: 'Updated cocoa presentation' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save presentation' }));
  expect(await screen.findByText('Updated cocoa presentation')).toBeTruthy();
  await act(async () => undefined);
  expect(screen.getByText('Updated cocoa presentation')).toBeTruthy();
  const edit = () => screen.getByRole('button', { name: 'Edit presentation' }) as HTMLButtonElement;
  expect(edit().disabled).toBe(true);

  vi.mocked(getOrders).mockResolvedValueOnce(listing('Updated cocoa presentation', '0xnew'));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(edit().disabled).toBe(false));
});

it('uses the uploaded path for a first photo while the listing still has none', async () => {
  vi.mocked(uploadProductCatalogueImage).mockResolvedValueOnce({
    state: 'COMPLETE',
    actorWallet: 'maker',
    image: { path: '/catalogue/products/1/image' },
    transacted: false,
  });
  mount();
  fireEvent.change(await screen.findByLabelText('Product image attachment'), {
    target: { files: [new File(['photo'], 'product.png', { type: 'image/png' })] },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Upload image' }));
  expect(await screen.findByRole('button', { name: 'Change image' })).toBeTruthy();
});

it('holds editing after a replaced image until the listing carries the new hash', async () => {
  const before = await getOrders();
  const listing = (presentationHash: string) => ({
    ...before,
    catalogue: [
      { ...before.catalogue[0]!, imagePath: '/catalogue/products/1/image', presentationHash },
    ],
  });
  vi.mocked(getOrders)
    .mockResolvedValueOnce(listing('0xold'))
    .mockResolvedValueOnce(listing('0xold'));
  mount();
  await screen.findByRole('button', { name: 'Change image' });
  vi.mocked(uploadProductCatalogueImage).mockResolvedValueOnce({
    state: 'COMPLETE',
    actorWallet: 'maker',
    image: { path: '/catalogue/products/1/image' },
    transacted: true,
  });
  fireEvent.change(screen.getByLabelText('Product image attachment'), {
    target: { files: [new File(['photo'], 'product.png', { type: 'image/png' })] },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Change image' }));
  const edit = () => screen.getByRole('button', { name: 'Edit presentation' }) as HTMLButtonElement;
  await waitFor(() => expect(edit().disabled).toBe(true));
  expect(screen.getByText('Finished cocoa product presentation.')).toBeTruthy();

  vi.mocked(getOrders).mockResolvedValueOnce(listing('0xnew'));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(edit().disabled).toBe(false));
});

it('takes the new hash from the one product, so the next save uses it over an older listing', async () => {
  const before = await getOrders();
  const stale = {
    ...before,
    catalogue: [{ ...before.catalogue[0]!, presentationHash: '0xold' }],
  };
  vi.mocked(getOrders).mockResolvedValueOnce(stale).mockResolvedValueOnce(stale);
  mocks.record.mockResolvedValue({
    batchId,
    description: 'Updated cocoa presentation',
    category: 'Confectionery',
    price: '12',
    currency: 'MYR',
    presentationHash: '0xnew',
  });
  vi.mocked(saveProductPresentation).mockResolvedValueOnce({ transacted: true });
  mount();
  const edit = () => screen.getByRole('button', { name: 'Edit presentation' }) as HTMLButtonElement;
  fireEvent.click(await screen.findByRole('button', { name: 'Edit presentation' }));
  fireEvent.change(screen.getByLabelText('Description (optional)'), {
    target: { value: 'Updated cocoa presentation' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save presentation' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(edit().disabled).toBe(false));
  expect(mocks.record).toHaveBeenCalledWith(batchId);
  fireEvent.click(edit());
  fireEvent.click(screen.getByRole('button', { name: 'Save presentation' }));
  await waitFor(() => expect(saveProductPresentation).toHaveBeenCalledTimes(2));
  expect(vi.mocked(saveProductPresentation).mock.calls[1]![1].expectedHash).toBe('0xnew');
});

it('takes the hash after a first photo from the one product, so editing sends it', async () => {
  mocks.record.mockResolvedValue({
    batchId,
    presentationHash: '0xphoto',
    imagePath: '/catalogue/products/1/image',
  });
  vi.mocked(uploadProductCatalogueImage).mockResolvedValueOnce({
    state: 'COMPLETE',
    actorWallet: 'maker',
    image: { path: '/catalogue/products/1/image' },
    transacted: true,
  });
  mount();
  fireEvent.change(await screen.findByLabelText('Product image attachment'), {
    target: { files: [new File(['photo'], 'product.png', { type: 'image/png' })] },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Upload image' }));
  await waitFor(() => expect(mocks.record).toHaveBeenCalledWith(batchId));
  const edit = () => screen.getByRole('button', { name: 'Edit presentation' }) as HTMLButtonElement;
  await waitFor(() => expect(edit().disabled).toBe(false));
  fireEvent.click(edit());
  fireEvent.click(screen.getByRole('button', { name: 'Save presentation' }));
  await waitFor(() => expect(saveProductPresentation).toHaveBeenCalled());
  expect(vi.mocked(saveProductPresentation).mock.calls[0]![1].expectedHash).toBe('0xphoto');
});
