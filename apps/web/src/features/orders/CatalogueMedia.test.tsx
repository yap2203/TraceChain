// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { CatalogueImage, CompanyAvatar } from './CatalogueMedia';
import { fetchCatalogueMedia, getOrders, uploadIngredientCatalogueImage } from './orders.api';
import { resetAuthRequestScope } from '../auth/auth-request-scope';

afterEach(() => {
  resetAuthRequestScope();
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function imageUrls() {
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = vi.fn(() => 'blob:loaded-photo');
      static revokeObjectURL = vi.fn();
    },
  );
}

it.each([
  ['catalogue', 60_000],
  ['image', 30_000],
] as const)('bounds a stalled %s request without duplicating it', async (kind, deadline) => {
  vi.useFakeTimers();
  // AbortSignal.timeout uses a native clock; control its signal explicitly for this regression.
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((duration) => {
    const controller = new AbortController();
    setTimeout(
      () => controller.abort(new DOMException('Request timed out', 'TimeoutError')),
      duration,
    );
    return controller.signal;
  });
  const fetch = vi.fn(
    (_url, options) =>
      new Promise<Response>((_resolve, reject) =>
        options.signal.addEventListener('abort', () => reject(options.signal.reason)),
      ),
  );
  vi.stubGlobal('fetch', fetch);
  const load = () =>
    kind === 'catalogue'
      ? getOrders('catalogue')
      : fetchCatalogueMedia('/catalogue/deadline/image');
  const first = load();
  expect(load()).toBe(first);
  const result = first.catch((error: Error) => error);
  await act(() => vi.advanceTimersByTimeAsync(deadline));
  expect(await result).toMatchObject({ name: 'TimeoutError' });
  expect(fetch).toHaveBeenCalledOnce();
  vi.restoreAllMocks();
});

it('loads visible images independently and retains a loaded image across layout changes', async () => {
  imageUrls();
  const fetch = vi
    .fn()
    .mockImplementationOnce(() => new Promise(() => undefined))
    .mockResolvedValue(new Response(new Blob(['photo'])));
  vi.stubGlobal('fetch', fetch);
  const content = (large = false) => (
    <>
      <CatalogueImage alt="Slow image" path="/catalogue/slow-visible/image" />
      <CatalogueImage large={large} alt="Ready image" path="/catalogue/ready-visible/image" />
    </>
  );
  const view = render(content());
  fireEvent.load(await screen.findByAltText('Ready image'));
  expect(screen.getByRole('status', { name: 'Loading Slow image' })).toBeTruthy();
  expect(screen.queryByRole('status', { name: 'Loading Ready image' })).toBeNull();
  view.rerender(content(true));
  expect(screen.queryByRole('status', { name: 'Loading Ready image' })).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('keeps a skeleton through slow metadata-media download and browser image load', async () => {
  imageUrls();
  let finish!: (value: Response) => void;
  vi.stubGlobal(
    'fetch',
    vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    ),
  );
  render(<CatalogueImage alt="Slow photo" path="/catalogue/slow/image" />);
  expect(screen.getByRole('status', { name: 'Loading Slow photo' })).toBeTruthy();
  expect(screen.queryByText('No image provided')).toBeNull();
  await act(async () => finish(new Response(new Blob(['photo']), { status: 200 })));
  const image = await screen.findByAltText('Slow photo');
  expect(screen.getByRole('status', { name: 'Loading Slow photo' })).toBeTruthy();
  fireEvent.load(image);
  expect(screen.queryByRole('status', { name: 'Loading Slow photo' })).toBeNull();
  expect(image.style.visibility).toBe('visible');
});

it('handles cached browser images without waiting for a second load event', async () => {
  imageUrls();
  vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
  vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(160);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new Blob(['photo']))));
  render(<CatalogueImage alt="Cached photo" path="/catalogue/cached/image" />);
  await screen.findByAltText('Cached photo');
  expect(screen.queryByRole('status', { name: 'Loading Cached photo' })).toBeNull();
  vi.restoreAllMocks();
});

it('finishes a browser image failure with a package fallback instead of claiming no photo exists', async () => {
  imageUrls();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new Blob(['broken']))));
  render(<CatalogueImage alt="Broken photo" path="/catalogue/broken/image" />);
  fireEvent.error(await screen.findByAltText('Broken photo'));
  expect(screen.getByRole('img', { name: 'Ingredient image could not be loaded' })).toBeTruthy();
  expect(screen.queryByText('No image provided')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
});

it('bounds a stalled image and ignores its late response', async () => {
  imageUrls();
  vi.useFakeTimers();
  let finish!: (value: Response) => void;
  vi.stubGlobal(
    'fetch',
    vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    ),
  );
  render(<CatalogueImage alt="Stalled photo" path="/catalogue/stalled/image" />);
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(screen.getByText('Image could not be loaded')).toBeTruthy();
  await act(async () => finish(new Response(new Blob(['photo']))));
  expect(screen.queryByAltText('Stalled photo')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
});

it('ignores media from a previous record and releases object URLs on unmount', async () => {
  imageUrls();
  let finish!: (value: Response) => void;
  const fetch = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue(new Response(new Blob(['new'])));
  vi.stubGlobal('fetch', fetch);
  const view = render(<CatalogueImage alt="Previous photo" path="/catalogue/old/image" />);
  view.rerender(<CatalogueImage alt="Current photo" path="/catalogue/current/image" />);
  fireEvent.load(await screen.findByAltText('Current photo'));
  await act(async () => finish(new Response(new Blob(['old']))));
  expect(screen.queryByAltText('Previous photo')).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
  view.unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
});

it('waits for viewport proximity before downloading a catalogue image', async () => {
  let notify!: (entries: Array<{ isIntersecting: boolean }>) => void;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: typeof notify) {
        notify = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  const fetch = vi.fn().mockResolvedValue(new Response('', { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  render(<CatalogueImage path="/catalogue/ingredients/lazy/image" alt="Lazy ingredient" />);
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => notify([{ isIntersecting: true }]));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await screen.findByText('Image could not be loaded')).toBeTruthy();
});

it('defers off-screen company logos and disconnects visibility observation on unmount', async () => {
  imageUrls();
  let notify!: (entries: Array<{ isIntersecting: boolean }>) => void;
  const disconnect = vi.fn();
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: typeof notify) {
        notify = callback;
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  const fetch = vi.fn(async () => new Response(new Blob(['logo'])));
  vi.stubGlobal('fetch', fetch);
  const view = render(<CompanyAvatar name="Fixture Supplier" logoPath="/branding/lazy/logo" />);
  expect(screen.getByLabelText('Fixture Supplier initials')).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => notify([{ isIntersecting: false }]));
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => notify([{ isIntersecting: true }]));
  expect(await screen.findByAltText('Fixture Supplier company logo')).toBeTruthy();
  expect(fetch).toHaveBeenCalledOnce();
  view.unmount();
  expect(disconnect).toHaveBeenCalled();
  expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
});

it('never shares an in-flight order response with a different wallet session', async () => {
  let finish!: (value: Response) => void;
  const fetch = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(new Response(JSON.stringify({ actor: 'new-company', orders: [] })));
  vi.stubGlobal('fetch', fetch);
  const first = getOrders('order-list').catch((error) => error);
  resetAuthRequestScope();
  const second = getOrders('order-list');
  finish(new Response(JSON.stringify({ actor: 'old-company', orders: [] })));
  expect((await first).message).toContain('wallet session changed');
  expect((await second).actor).toBe('new-company');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('deduplicates concurrent authenticated reads of the same ingredient image', async () => {
  let finish: ((response: Response) => void) | undefined;
  const response = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const fetchMock = vi.fn(() => response);
  vi.stubGlobal('fetch', fetchMock);

  const first = fetchCatalogueMedia('/catalogue/ingredients/batch/image');
  const second = fetchCatalogueMedia('/catalogue/ingredients/batch/image');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  finish?.(new Response(new Blob(['image'], { type: 'image/png' }), { status: 200 }));
  expect(await first).toBe(await second);
});

it('deduplicates only concurrent workspace-state reads', async () => {
  let finish: ((response: Response) => void) | undefined;
  const response = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const body = JSON.stringify({
    actor: '0x1',
    role: 'DISTRIBUTOR',
    catalogue: [],
    orders: [],
    locations: [],
  });
  const fetchMock = vi
    .fn()
    .mockImplementationOnce(() => response)
    .mockImplementation(() =>
      Promise.resolve(
        new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
  vi.stubGlobal('fetch', fetchMock);

  const first = getOrders();
  const second = getOrders();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  finish?.(new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }));
  expect(await first).toBe(await second);

  await getOrders();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('distinguishes no image from an authorization failure', async () => {
  const view = render(<CatalogueImage alt="Cocoa" category="Cocoa" />);
  expect(screen.getByRole('img').getAttribute('data-media-state')).toBe('missing');
  expect(screen.getByText('No image provided')).toBeTruthy();
  view.unmount();

  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 403 })));
  render(
    <CatalogueImage alt="Cocoa" category="Cocoa" path="/catalogue/ingredients/private/image" />,
  );
  expect(await screen.findByText('Image access unavailable')).toBeTruthy();
  expect(screen.getByRole('img').getAttribute('data-media-state')).toBe('denied');
});

it.each([404, 409, 503])(
  'shows a failed recorded image as unavailable rather than absent (%s)',
  async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status })));
    render(
      <CatalogueImage
        alt="Recorded cocoa"
        path={`/catalogue/ingredients/failed-${status}/image`}
      />,
    );
    expect(await screen.findByText('Image could not be loaded')).toBeTruthy();
    expect(screen.queryByText('No image provided')).toBeNull();
  },
);

it('uses an icon-only shipment fallback while preserving missing and failed media distinctions', async () => {
  const missing = render(<CatalogueImage compact alt="Shipment" category="Ingredient" />);
  expect(screen.getByRole('img', { name: 'Ingredient image placeholder' })).toBeTruthy();
  expect(screen.getByText('No image provided').classList.contains('sr-only')).toBe(true);
  expect(screen.queryByText('Ingredient')).toBeNull();
  missing.unmount();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 503 })));
  render(
    <CatalogueImage
      compact
      alt="Shipment"
      category="Ingredient"
      path="/catalogue/compact-failed/image"
    />,
  );
  expect(
    await screen.findByRole('img', { name: 'Ingredient image could not be loaded' }),
  ).toBeTruthy();
  expect(screen.getByText('Image could not be loaded').classList.contains('sr-only')).toBe(true);
  expect(screen.queryByText('No image provided')).toBeNull();
});

it('loads a replaced image again although its path is unchanged', async () => {
  imageUrls();
  const path = '/catalogue/ingredients/replaced/image';
  const fetch = vi.fn(async (_url: string, options?: RequestInit) =>
    options?.method === 'POST'
      ? Response.json({ state: 'COMPLETE', actorWallet: '0x1', image: { path } })
      : new Response(new Blob(['photo'])),
  );
  vi.stubGlobal('fetch', fetch);
  render(<CatalogueImage alt="Replaced image" path={path} />);
  fireEvent.load(await screen.findByAltText('Replaced image'));
  const reads = () => fetch.mock.calls.filter(([, options]) => options?.method !== 'POST').length;
  expect(reads()).toBe(1);
  await act(() =>
    uploadIngredientCatalogueImage('replaced', {
      data: 'x',
      fileName: 'a.png',
      mimeType: 'image/png',
    }),
  );
  await act(async () => undefined);
  expect(reads()).toBe(2);
});
