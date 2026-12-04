import { CredentialTypeCode } from '@tracechain/shared';
import { id, ZeroAddress, ZeroHash } from 'ethers';

import {
  mapBounded,
  operationalReadConcurrency,
} from '../blockchain/blockchain-gateway.service.js';
import {
  OrderCredentialGateway,
  type ChainOrderCredential,
  type ChainOrderItem,
} from '../order-credentials/order-credential.gateway.js';
import type { ChainRecord } from '../orders/orders.gateway.js';

export const PRODUCT_CREDENTIAL_TYPE = CredentialTypeCode.PRODUCT;

export type ChainProductOrder = ChainOrderItem & {
  /** Assigned carrier of the ProductDelivery record, if any. */
  distributor?: string;
  /** Unix seconds; set once the delivery is complete. */
  deliveredAt?: number;
};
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
      distributor:
        delivery?.distributor && delivery.distributor !== ZeroAddress
          ? String(delivery.distributor)
          : undefined,
      deliveredAt: Number(delivery?.deliveredAt ?? 0) || undefined,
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

  /**
   * The order's latest carrier assignment, or undefined after a decline. A normal accept is not a
   * new assignment. An unreadable log throws, so access fails closed.
   * shortcut: the index holds confirmed blocks only, so a decline and re-selection both younger than
   * CHAIN_EVENT_CONFIRMATIONS still show the previous assignment; an assignment counter in
   * ProductDelivery would close that at the next redeploy.
   */
  async assignment(orderId: string) {
    const latest = (await this.chain.events('productDelivery', 'ProductDeliveryChanged'))
      .filter((event) => {
        const stage = Number(event.stage);
        // Selection emits stage 2 (mode 1) or 3 (mode 2); stage 1 is a decline.
        return (
          String(event.orderId).toLowerCase() === orderId.toLowerCase() &&
          (stage === 1 || stage === (Number(event.mode) === 1 ? 2 : 3))
        );
      })
      .at(-1);
    if (!latest || Number(latest.stage) === 1) return undefined;
    return { marker: String(latest.transactionHash), distributor: String(latest.distributor) };
  }

  async isActiveManufacturer(wallet: string) {
    return Boolean(await this.chain.read('stakeholders', 'isAuthorized', [wallet, 3]));
  }

  async isActiveDistributor(wallet: string) {
    return Boolean(await this.chain.read('stakeholders', 'isAuthorized', [wallet, 4]));
  }

  async isActiveRetailer(wallet: string) {
    return Boolean(await this.chain.read('stakeholders', 'isAuthorized', [wallet, 5]));
  }

  async isBatchParticipant(wallet: string, batchId: string) {
    const target = wallet.toLowerCase();
    const targetBatch = batchId.toLowerCase();
    let product: ChainRecord | undefined;
    try {
      product = await this.chain.read('products', 'getProduct', [batchId]);
    } catch (cause) {
      const failure = cause as { code?: string };
      if (failure.code !== 'CALL_EXCEPTION') throw cause;
    }
    if (product?.manufacturer && String(product.manufacturer).toLowerCase() === target) {
      return true;
    }
    if (!this.chain.events) return false;
    const [buyerEvents, sellerEvents, deliveryEvents] = await Promise.all([
      this.chain.events('orders', 'OrderRequested', [null, wallet]),
      this.chain.events('orders', 'OrderRequested', [null, null, wallet]),
      this.chain.events('productDelivery', 'ProductDeliveryChanged', [null, wallet]),
    ]);
    const orderIds = new Set(
      [...buyerEvents, ...sellerEvents].map((event) => String(event.orderId ?? '')).filter(Boolean),
    );
    const deliveryOrderIds = new Set(
      deliveryEvents
        .map((event) => String(event.orderId ?? ''))
        .filter((orderId) => Boolean(orderId) && !orderIds.has(orderId)),
    );
    const concurrency = operationalReadConcurrency();
    const matchesBatch = async (orderId: string) => {
      const requested = await this.optional('orders', 'requestedBatch', [orderId]);
      return Boolean(requested && String(requested).toLowerCase() === targetBatch);
    };
    const directMatches = await mapBounded([...orderIds], concurrency, matchesBatch);
    if (directMatches.some(Boolean)) return true;

    const deliveryMatches = await mapBounded(
      [...deliveryOrderIds],
      concurrency,
      async (orderId) => {
        if (!(await matchesBatch(orderId))) return false;
        const delivery = await this.optional('productDelivery', 'get', [orderId]);
        return Boolean(
          delivery?.distributor && String(delivery.distributor).toLowerCase() === target,
        );
      },
    );
    return deliveryMatches.some(Boolean);
  }
}
