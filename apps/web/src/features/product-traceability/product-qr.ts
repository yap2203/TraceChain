import { requirePhoneQrOrigin } from '../auth/qr-navigation';
import { encodeProductQrPayload } from '@tracechain/shared';
import { isHexString } from 'ethers';
import qrcode from 'qrcode-generator';

import { getProductQrConfiguration } from './product-traceability.api';

export interface ProductQrConfiguration {
  chainId: number;
  productRegistryAddress: string;
  publicAppUrl: string;
}

export interface ProductQrModel {
  modules: boolean[][];
  payload: string;
}

export async function createConfiguredProductQrPayload(batchId: string) {
  return createProductQrPayload(batchId, await getProductQrConfiguration());
}

export function createProductQrPayload(batchId: string, configuration: ProductQrConfiguration) {
  if (!isHexString(batchId, 32))
    throw new Error('A real on-chain bytes32 product batch ID is required.');
  requirePhoneQrOrigin(configuration.publicAppUrl);
  return encodeProductQrPayload({
    batchId: batchId as `0x${string}`,
    chainId: configuration.chainId,
    productRegistryAddress: configuration.productRegistryAddress,
    publicAppUrl: configuration.publicAppUrl,
    version: 1,
  });
}

export function createProductQrModel(
  batchId: string,
  configuration: ProductQrConfiguration,
): ProductQrModel {
  const payload = createProductQrPayload(batchId, configuration);
  return createQrModel(payload);
}

export function createQrModel(payload: string): ProductQrModel {
  const code = qrcode(0, 'M');
  code.addData(payload, 'Byte');
  code.make();
  return {
    modules: Array.from({ length: code.getModuleCount() }, (_, row) =>
      Array.from({ length: code.getModuleCount() }, (_, column) => code.isDark(row, column)),
    ),
    payload,
  };
}

export function productQrPngFilename(batchReference: string) {
  const safeReference = batchReference
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return `tracechain-product-${safeReference || 'registered-product'}.png`;
}

/** Used by the PNG download and byte-level image-decoder regression tests. */
export function renderQrCanvas(model: ProductQrModel, canvas: HTMLCanvasElement) {
  const quiet = 4,
    scale = 10;
  canvas.width = (model.modules.length + quiet * 2) * scale;
  canvas.height = canvas.width;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('QR image rendering is unavailable.');
  context.imageSmoothingEnabled = false;
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#07111f';
  model.modules.forEach((row, rowIndex) =>
    row.forEach((dark, columnIndex) => {
      if (dark)
        context.fillRect((columnIndex + quiet) * scale, (rowIndex + quiet) * scale, scale, scale);
    }),
  );
  return canvas;
}
