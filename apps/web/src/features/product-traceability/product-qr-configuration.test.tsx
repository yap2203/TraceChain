// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { decodeProductQrPayload } from '@tracechain/shared';
import { getProductQrConfiguration } from './product-traceability.api';
import { createConfiguredProductQrPayload } from './product-qr';
import { ProductQrDisplay } from './ProductQrDisplay';

const batchId = `0x${'11'.repeat(32)}`;
const configuration = {
  chainId: 11155111,
  productRegistryAddress: '0x1000000000000000000000000000000000000001',
  publicAppUrl: 'https://tracechain.example',
};
const fetchMock = vi.fn();
const clipboard = vi.fn().mockResolvedValue(undefined);
let originalClipboard: PropertyDescriptor | undefined;
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset().mockResolvedValue(new Response(JSON.stringify(configuration)));
  // An absent/stale frontend deployment must not override the API's current deployment.
  vi.stubEnv('VITE_PRODUCT_REGISTRY_ADDRESS', '0x9000000000000000000000000000000000000009');
  vi.stubEnv('VITE_CHAIN_ID', '1');
  originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: clipboard },
    configurable: true,
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
  else Reflect.deleteProperty(navigator, 'clipboard');
});

it('builds and copies a product QR using the API deployment with no frontend registry setting', async () => {
  vi.stubEnv('VITE_PRODUCT_REGISTRY_ADDRESS', undefined);
  render(<ProductQrDisplay batchId={batchId} batchReference="BATCH-1" productName="Chocolate" />);
  expect(screen.getByRole('status').textContent).toContain('Loading product QR');
  await screen.findByRole('img', { name: 'TraceChain product traceability QR code' });
  fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
  expect(decodeProductQrPayload(clipboard.mock.calls[0][0])).toMatchObject({
    chainId: configuration.chainId,
    productRegistryAddress: configuration.productRegistryAddress,
    batchId,
  });
  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining('/api/product-traceability/configuration'),
    expect.objectContaining({ cache: 'no-store' }),
  );
  expect(fetchMock).toHaveBeenCalledOnce();
});

it('uses backend values even when the frontend registry and network settings are stale', async () => {
  const payload = await createConfiguredProductQrPayload(batchId);
  expect(decodeProductQrPayload(payload)).toMatchObject({
    chainId: configuration.chainId,
    productRegistryAddress: configuration.productRegistryAddress,
  });
});

it('deduplicates simultaneous reads but reloads configuration after an API deployment change', async () => {
  const first = getProductQrConfiguration(),
    second = getProductQrConfiguration();
  expect(first).toBe(second);
  await first;
  expect(fetchMock).toHaveBeenCalledOnce();
  const next = {
    ...configuration,
    productRegistryAddress: '0x2000000000000000000000000000000000000002',
  };
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(next)));
  expect(await getProductQrConfiguration()).toEqual(next);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it.each([
  { ...configuration, productRegistryAddress: 'invalid' },
  { ...configuration, productRegistryAddress: '0x0000000000000000000000000000000000000000' },
  { ...configuration, chainId: 0 },
  { ...configuration, publicAppUrl: 'javascript:alert(1)' },
])('rejects malformed API configuration without frontend fallback', async (value) => {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(value)));
  await expect(createConfiguredProductQrPayload(batchId)).rejects.toThrow(
    'invalid product QR deployment configuration',
  );
});

it('shows a controlled failure when the API configuration is unavailable', async () => {
  fetchMock.mockResolvedValueOnce(
    new Response('backend diagnostic must not be displayed', { status: 503 }),
  );
  render(<ProductQrDisplay batchId={batchId} batchReference="BATCH-1" productName="Chocolate" />);
  expect(await screen.findByRole('alert')).toHaveProperty(
    'textContent',
    expect.stringContaining('Check the API deployment configuration'),
  );
  expect(screen.queryByRole('img')).toBeNull();
  expect(screen.queryByText(/backend diagnostic/)).toBeNull();
});

it('keeps pre-encoded shipment labels independent of product configuration', () => {
  render(
    <ProductQrDisplay
      batchId={batchId}
      batchReference="SHIP-1"
      productName="Ingredient"
      encodedPayload="https://tracechain.example/receive/shipment?v=1"
    />,
  );
  expect(screen.getByRole('img', { name: 'TraceChain ingredient delivery QR code' })).toBeTruthy();
  expect(fetchMock).not.toHaveBeenCalled();
});
