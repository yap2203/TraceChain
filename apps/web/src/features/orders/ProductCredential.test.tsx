// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getProductCredential } from './product-credential.api';
import { getIngredientCredential } from './ingredient-credential.api';
import { ProductCredentialRowBadge } from './ProductCredentialPanel';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it.each([
  ['product', getProductCredential],
  ['ingredient', getIngredientCredential],
] as const)(
  'reads %s batch evidence without returning signing material or preparing a write',
  async (kind, get) => {
    const claims = { name: 'Batch', totalRegisteredQuantity: '100', unit: 'kg' };
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        model: 'batch-v1',
        status: 'REGISTERED',
        credential: { sdJwt: 'private-token', claims },
      }),
    });
    vi.stubGlobal('fetch', fetcher);
    expect(await get('order/1')).toMatchObject({ credential: { claims } });
    expect((await get('order/1')).credential).not.toHaveProperty('sdJwt');
    expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining(`/api/${kind}-credentials/order%2F1`),
      { method: 'GET', credentials: 'include' },
    );
  },
);
it.each([getProductCredential, getIngredientCredential])(
  'surfaces unavailable evidence instead of inventing a record',
  async (get) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        json: async () => ({
          error: { code: 'CONTENT_UNAVAILABLE', message: 'Credential content is unavailable.' },
        }),
      }),
    );
    await expect(get('order')).rejects.toThrow('Credential content is unavailable.');
  },
);
it('shows list status without fetching credential detail', () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  render(<ProductCredentialRowBadge status="SUSPENDED" />);
  expect(screen.getByText('Credential: suspended')).toBeTruthy();
  expect(fetcher).not.toHaveBeenCalled();
});
