import { apiErrorMessage } from '../../components/ui/feedback';
import type { ProductTraceabilityResponse } from './product-traceability.types';
import { getAddress, ZeroAddress } from 'ethers';
import type { ProductQrConfiguration } from './product-qr';
import { authRequestScope } from '../auth/auth-request-scope';
import { deduplicatedRead } from '../workspaces/shared/read-cache';

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:3000').replace(
  /\/$/,
  '',
);

export class ProductTraceabilityApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
  }
}

let configurationRequest: Promise<ProductQrConfiguration> | undefined;

/** Deduplicate simultaneous reads, but never retain a deployment across API restarts. */
export function getProductQrConfiguration(): Promise<ProductQrConfiguration> {
  if (configurationRequest) return configurationRequest;
  configurationRequest = readProductQrConfiguration().finally(() => {
    configurationRequest = undefined;
  });
  return configurationRequest;
}

async function readProductQrConfiguration(): Promise<ProductQrConfiguration> {
  const response = await fetch(`${API_BASE_URL}/api/product-traceability/configuration`, {
    credentials: 'include',
    cache: 'no-store',
  });
  if (!response.ok)
    throw new Error(
      'Product QR configuration is unavailable. Check the API deployment configuration.',
    );
  const configuration: unknown = await response.json();
  try {
    if (!configuration || typeof configuration !== 'object') throw new Error();
    const value = configuration as ProductQrConfiguration;
    if (
      !Number.isSafeInteger(value.chainId) ||
      value.chainId <= 0 ||
      typeof value.productRegistryAddress !== 'string' ||
      typeof value.publicAppUrl !== 'string'
    )
      throw new Error();
    const address = getAddress(value.productRegistryAddress);
    const url = new URL(value.publicAppUrl);
    if (
      address === ZeroAddress ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password
    )
      throw new Error();
    return {
      chainId: value.chainId,
      productRegistryAddress: address,
      publicAppUrl: value.publicAppUrl,
    };
  } catch {
    throw new Error('The API returned invalid product QR deployment configuration.');
  }
}

/** A resolve is a read (POST only to carry the QR), so repeated scans share one short-lived result. */
export function resolveProductTraceability(qrPayload: string) {
  return deduplicatedRead(authRequestScope(), `product-traceability:${qrPayload}`, () =>
    requestProductTraceability(qrPayload),
  );
}

async function requestProductTraceability(qrPayload: string) {
  const response = await fetch(`${API_BASE_URL}/api/product-traceability/resolve`, {
    body: JSON.stringify({ qrPayload }),
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    method: 'POST',
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string };
    };
    throw new ProductTraceabilityApiError(
      apiErrorMessage(
        body.error?.message,
        'The product traceability record could not be resolved.',
      ),
      body.error?.code ?? 'TRACEABILITY_ERROR',
      response.status,
    );
  }
  return response.json() as Promise<ProductTraceabilityResponse>;
}
