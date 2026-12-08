import { ZeroAddress, ZeroHash } from 'ethers';
import {
  mapBounded,
  operationalReadConcurrency,
} from '../blockchain/blockchain-gateway.service.js';
import type { ChainRecord, OrdersGateway } from '../orders/orders.gateway.js';

export interface ChainProductOrder {
  order: ChainRecord;
  batchId: string;
  decision: number;
  deliveryStage: number;
  distributor?: string;
  deliveredAt?: number;
}

export function isDeadProductOrder(value: ChainProductOrder, now: number) {
  if (value.decision === 2 || value.deliveryStage === 6) return true;
  if (value.deliveryStage >= 4 || BigInt(value.order.dispatched) > 0n) return false;
  return Number(value.order.status) === 3 || Number(value.order.expiresAt) <= now;
}

export class ProductCredentialGateway {
  constructor(private readonly chain: OrdersGateway) {}
  async assertDeployment() {
    await this.chain.assertDeployment?.();
  }
  async supported() {
    return Number(await this.chain.read('credentials', 'productCredentialPolicy')) === 1;
  }
  /** Undefined when the order is not for a finished product. */
  async productOrder(orderId: string, order: ChainRecord): Promise<ChainProductOrder | undefined> {
    const item = await this.chain.read('orders', 'getItem', [order.itemId]);
    if (Number(item.kind) !== 2) return undefined;
    const [decision, requested, delivery] = await Promise.all([
      this.chain.read('orders', 'requestDecision', [orderId]),
      this.chain.read('orders', 'requestedBatch', [orderId]),
      this.chain.read('productDelivery', 'get', [orderId]),
    ]);
    return {
      order,
      batchId: requested,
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
    return { product: await this.chain.read('products', 'getProduct', [batchId]) };
  }

  async isActiveManufacturer(wallet: string) {
    return Boolean(await this.chain.read('stakeholders', 'isAuthorized', [wallet, 3]));
  }

  async isBatchParticipant(wallet: string, batchId: string) {
    return (await this.findBatchOrder(wallet, batchId)) !== undefined;
  }

  async isOrderParticipant(wallet: string, batchId: string, orderId: string, manufacturer: string) {
    const [order, requested] = await Promise.all([
      this.chain.read('orders', 'getOrder', [orderId]),
      this.chain.read('orders', 'requestedBatch', [orderId]),
    ]);
    if (
      String(requested).toLowerCase() !== batchId.toLowerCase() ||
      Number(order.status) === 0 ||
      String(order.seller).toLowerCase() !== manufacturer.toLowerCase()
    )
      return false;
    const item = await this.chain.read('orders', 'getItem', [order.itemId]);
    if (Number(item.kind) !== 2) return false;
    const target = wallet.toLowerCase();
    if ([order.buyer, order.seller].some((party) => String(party).toLowerCase() === target))
      return true;
    const delivery = await this.chain.read('productDelivery', 'get', [orderId]);
    return (
      Number(delivery.stage) > 0 &&
      Number(delivery.stage) !== 6 &&
      String(delivery.distributor).toLowerCase() === target
    );
  }

  /** Discovery runs once at request creation; later reads validate the exact process order. */
  async findBatchOrder(wallet: string, batchId: string): Promise<string | undefined> {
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
      return ZeroHash;
    }
    if (!this.chain.events) return undefined;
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
    const matchesBatch = async (orderId: string, partiesOnly = false) => {
      const requested = await this.chain.read('orders', 'requestedBatch', [orderId]);
      if (!requested || String(requested).toLowerCase() !== targetBatch) return false;
      const order = await this.chain.read('orders', 'getOrder', [orderId]);
      if (String(order.seller).toLowerCase() !== String(product?.manufacturer).toLowerCase())
        return false;
      const item = await this.chain.read('orders', 'getItem', [order.itemId]);
      return (
        Number(item.kind) === 2 &&
        (!partiesOnly ||
          [order.buyer, order.seller].some((party) => String(party).toLowerCase() === target))
      );
    };
    const directMatches = await mapBounded([...orderIds], concurrency, (orderId) =>
      matchesBatch(orderId, true),
    );
    const directIndex = directMatches.findIndex(Boolean);
    if (directIndex >= 0) return [...orderIds][directIndex];

    const deliveryMatches = await mapBounded(
      [...deliveryOrderIds],
      concurrency,
      async (orderId) => {
        if (!(await matchesBatch(orderId))) return false;
        const delivery = await this.chain.read('productDelivery', 'get', [orderId]);
        return Boolean(
          Number(delivery?.stage) > 0 &&
          Number(delivery?.stage) !== 6 &&
          delivery?.distributor &&
          String(delivery.distributor).toLowerCase() === target,
        );
      },
    );
    const deliveryIndex = deliveryMatches.findIndex(Boolean);
    return deliveryIndex >= 0 ? [...deliveryOrderIds][deliveryIndex] : undefined;
  }
}
