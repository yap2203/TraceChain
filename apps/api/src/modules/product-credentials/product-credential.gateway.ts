import { id, ZeroHash } from 'ethers';

import {
  OrderCredentialGateway,
  type ChainOrderCredential,
  type ChainOrderItem,
} from '../order-credentials/order-credential.gateway.js';
import type { ChainRecord } from '../orders/orders.gateway.js';

export const PRODUCT_CREDENTIAL_TYPE = 4;

export type ChainProductOrder = ChainOrderItem;
export type ChainProductCredential = ChainOrderCredential;

/**
 * Cancelled or rejected, or expired with nothing dispatched. A dispatched or delivered order stays
 * alive after expiry or closure; delivery stage 6 is an explicit or reconciled cancellation.
 */
export function isDeadProductOrder(value: ChainProductOrder, now: number) {
  if (value.decision === 2 || value.deliveryStage === 6) return true;
  if (value.deliveryStage >= 4 || BigInt(value.order.dispatched) > 0n) return false;
  return Number(value.order.status) === 3 || Number(value.order.expiresAt) <= now;
}

export class ProductCredentialGateway extends OrderCredentialGateway {
  protected readonly credentialType = PRODUCT_CREDENTIAL_TYPE;
  protected readonly revocationReason = 'PRODUCT_ORDER_DEAD';

  async isTransferable(batchId: string) {
    return Boolean(await this.chain.read('products', 'isTransferable', [batchId]));
  }

  /** Current batch state, reported beside credential verification and never part of it. */
  async productState(batchId: string) {
    if (batchId === ZeroHash) return {};
    const [product, transferable] = await Promise.all([
      this.chain.read('products', 'getProduct', [batchId]),
      this.isTransferable(batchId),
    ]);
    const names = ['NONE', 'ACTIVE', 'SUSPENDED', 'RECALLED'] as const;
    return { productStatus: names[Number(product.status)], productTransferable: transferable };
  }

  /** Undefined when the order is not for a finished product. */
  async productOrder(orderId: string, order: ChainRecord): Promise<ChainProductOrder | undefined> {
    const item = await this.chain.read('orders', 'getItem', [order.itemId]);
    if (Number(item.kind) !== 2) return undefined;
    const [decision, requested, deliveryPolicy] = await Promise.all([
      this.optional('orders', 'requestDecision', [orderId]),
      this.optional('orders', 'requestedBatch', [orderId]),
      this.optional('custody', 'productDeliveryPolicy'),
    ]);
    const delivery =
      Number(deliveryPolicy) === 1
        ? await this.chain.read('productDelivery', 'get', [orderId])
        : undefined;
    return {
      order,
      batchId: requested && requested !== ZeroHash ? requested : order.proposedBatch,
      decision: Number(decision?.status ?? 0),
      deliveryStage: Number(delivery?.stage ?? 0),
    };
  }

  async product(batchId: string) {
    const [product, links] = await Promise.all([
      this.chain.read('products', 'getProduct', [batchId]),
      this.chain.read('products', 'getIngredientLinks', [batchId]),
    ]);
    return {
      product,
      ingredientBatchIds: (links as ChainRecord[]).map((link) => String(link.batchId)),
    };
  }

  async canIssue(manufacturer: string) {
    const [authorized, permitted] = await Promise.all([
      this.chain.read('stakeholders', 'isAuthorized', [manufacturer, 3]),
      this.chain.read('stakeholders', 'hasPermission', [
        manufacturer,
        id('ISSUE_PRODUCT_CREDENTIAL'),
      ]),
    ]);
    return Boolean(authorized) && Boolean(permitted);
  }

  async isActiveRetailer(wallet: string) {
    return Boolean(await this.chain.read('stakeholders', 'isAuthorized', [wallet, 5]));
  }
}
