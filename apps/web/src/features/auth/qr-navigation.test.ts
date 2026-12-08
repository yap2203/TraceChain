// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://tracechain.example/" }
import { afterEach, expect, it, vi } from 'vitest';
import {
  encodeIngredientDeliveryQr,
  encodeProductQrPayload,
  encodeShipmentQr,
  encodeTransferQrPayload,
} from '@tracechain/shared';
import { metaMaskRecordLink, requirePhoneQrOrigin, safeQrReturnTo } from './qr-navigation';
const origin = 'https://tracechain.example';
const id = `0x${'11'.repeat(32)}` as `0x${string}`;
const registry = '0x1000000000000000000000000000000000000001';
const common = { publicAppUrl: origin, chainId: 31337 };
const links = [
  encodeShipmentQr({ ...common, kind: 'product', shipmentId: id, ordersAddress: registry }),
  encodeIngredientDeliveryQr({ ...common, orderId: id, ordersAddress: registry }),
  encodeTransferQrPayload({
    ...common,
    version: 1,
    transferId: id,
    custodyTransferAddress: registry,
  }),
  encodeProductQrPayload({ ...common, version: 1, batchId: id, productRegistryAddress: registry }),
];
afterEach(() => vi.unstubAllEnvs());

it.each(links)(
  'preserves the entire existing QR through sign-in, wallet handoff and reload: %s',
  (value) => {
    const qr = new URL(value);
    const path = qr.pathname + qr.search;
    expect(safeQrReturnTo(value, origin)).toBe(path);
    expect(safeQrReturnTo(path, origin)).toBe(path);
    const login = new URL('/login', origin);
    login.searchParams.set('returnTo', path);
    const wallet = metaMaskRecordLink(login.href, origin);
    expect(wallet.startsWith('https://link.metamask.io/dapp/')).toBe(true);
    const restoredLogin = new URL(
      'https://' + wallet.slice('https://link.metamask.io/dapp/'.length),
    );
    expect(safeQrReturnTo(restoredLogin.searchParams.get('returnTo'), origin)).toBe(path);
    const direct = metaMaskRecordLink(path, origin);
    expect('https://' + direct.slice('https://link.metamask.io/dapp/'.length)).toBe(value);
    expect(wallet).not.toContain('/send/');
  },
);

it.each([
  'http://localhost:5173',
  'https://localhost',
  'https://127.0.0.1',
  'https://preview.localhost',
  'http://example.com',
  'https://user:password@example.com',
  'https://example.com/path',
])('refuses new phone labels for an unusable origin: %s', (value) => {
  expect(() => requirePhoneQrOrigin(value, false)).toThrow();
});

it('allows a local origin only in development mode', () => {
  expect(requirePhoneQrOrigin('http://localhost:5173', true)).toBe('http://localhost:5173');
  expect(() => requirePhoneQrOrigin('http://localhost:5173', false)).toThrow();
  expect(requirePhoneQrOrigin('https://tracechain-web.onrender.com', false)).toBe(
    'https://tracechain-web.onrender.com',
  );
});

it.each([
  '//evil.example/receive/shipment',
  'https://evil.example/receive/shipment',
  '/admin/applications',
  '/login?returnTo=//evil.example',
  links[0] + '&access_token=private',
  links[0] + '&v=1',
  links[0] + '#fragment',
  links[0].replace('31337', '1'),
])('rejects malformed, private or unsupported return targets: %s', (value) => {
  expect(safeQrReturnTo(value, origin)).toBeNull();
  expect(() => metaMaskRecordLink(value, origin)).toThrow();
});

it('fails safely instead of crashing for malformed public URL configuration', () => {
  vi.stubEnv('VITE_PUBLIC_APP_URL', 'not a URL');
  expect(safeQrReturnTo('/receive/shipment')).toBeNull();
});

it('retains legacy localhost decoding without issuing new localhost phone labels', () => {
  const legacy = links[0].replace(origin, 'http://localhost:5173');
  expect(safeQrReturnTo(legacy, 'http://localhost:5173')).toBe(
    new URL(legacy).pathname + new URL(legacy).search,
  );
  expect(() => metaMaskRecordLink(legacy, 'http://localhost:5173')).toThrow();
});
