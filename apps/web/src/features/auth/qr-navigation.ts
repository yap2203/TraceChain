import {
  decodeIngredientDeliveryQr,
  decodeProductQrPayload,
  decodeShipmentQr,
  decodeTransferQrPayload,
  normalizePublicAppUrl,
} from '@tracechain/shared';
import { chainConfig } from '../../config/network';
import { shipmentAppOrigin } from '../orders/shipment-receipt-link';

/** Decoding compatibility stays in shared codecs; this guard is for newly issued phone labels. */
export function requirePhoneQrOrigin(
  value: string,
  // `vite` serves with MODE "development" (local testing); `vite build` is "production" (real deployment).
  allowLocal = import.meta.env.MODE === 'development',
) {
  const origin = normalizePublicAppUrl(value);
  const url = new URL(origin);
  if (allowLocal) return origin;
  if (
    url.protocol !== 'https:' ||
    /^(localhost|.*\.localhost|127\..*|0\.0\.0\.0|\[::1\])$/i.test(url.hostname)
  )
    throw new Error(
      'Set VITE_PUBLIC_APP_URL to the public HTTPS frontend origin before generating a phone QR. Localhost cannot be opened from another phone.',
    );
  return origin;
}

/** Navigation validation only. The receiving API still verifies the configured registry and actor. */
export function safeQrReturnTo(value: string | null, publicAppUrl?: string) {
  if (!value || value.startsWith('//') || /[\\\u0000-\u001f]/.test(value)) return null;
  try {
    const origin = normalizePublicAppUrl(publicAppUrl ?? shipmentAppOrigin());
    const url = new URL(value, origin);
    if (url.origin !== origin || url.username || url.password || url.hash) return null;
    const expected = {
      publicAppUrl: origin,
      chainId: chainConfig.chainId,
      ordersAddress: url.searchParams.get('registry') ?? '',
    };
    if (url.pathname === '/receive/shipment') decodeShipmentQr(url.href, expected);
    else if (url.pathname === '/receive/ingredient') decodeIngredientDeliveryQr(url.href, expected);
    else if (url.pathname === '/receive/transfer') {
      if (
        decodeTransferQrPayload(url.href, { publicAppUrl: origin }).chainId !== chainConfig.chainId
      )
        return null;
    } else if (url.pathname === '/trace/product') {
      if (decodeProductQrPayload(url.href).chainId !== chainConfig.chainId) return null;
    } else return null;
    return url.pathname + url.search;
  } catch {
    return null;
  }
}

export function metaMaskRecordLink(destination: string, publicAppUrl = shipmentAppOrigin()) {
  const origin = requirePhoneQrOrigin(publicAppUrl);
  const url = new URL(destination, origin);
  if (url.origin !== origin || url.username || url.password || url.hash)
    throw new Error('Invalid wallet return destination.');
  if (url.pathname === '/login') {
    if (
      [...url.searchParams.keys()].some((key) => key !== 'returnTo') ||
      url.searchParams.getAll('returnTo').length > 1
    )
      throw new Error('Invalid sign-in return destination.');
    const target = url.searchParams.get('returnTo');
    if (target && !safeQrReturnTo(target, origin))
      throw new Error('Invalid QR return destination.');
  } else if (!safeQrReturnTo(url.href, origin)) throw new Error('Invalid QR return destination.');
  // MetaMask's dapp link opens a browser only; it never prepares a send/transaction deeplink.
  return `https://link.metamask.io/dapp/${url.host}${url.pathname}${url.search}`;
}

export function isPhoneBrowser() {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
}
