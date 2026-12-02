import { id, ZeroHash } from 'ethers';

import type { ChainRecord, OrdersGateway } from '../orders/orders.gateway.js';

export const PRODUCT_CREDENTIAL_TYPE = 4;

export interface ChainProductOrder {
  order: ChainRecord;
  batchId: string;
  decision: number;
  deliveryStage: number;
}

export interface ChainProductCredential {
  credentialHash: string;
  issuer: string;
  subject: string;
  credentialType: number;
  status: number;
  valid: boolean;
}

/**
 * Cancelled or rejected, or expired with nothing dispatched. A dispatched or delivered order stays
 * alive after expiry or closure; delivery stage 6 is an explicit or reconciled cancellation.
 */
export function isDeadProductOrder(value: ChainProductOrder, now: number) {
  if (value.decision === 2 || value.deliveryStage === 6) return true;
  if (value.deliveryStage >= 4 || BigInt(value.order.dispatched) > 0n) return false;
  return Number(value.order.status) === 3 || Number(value.order.expiresAt) <= now;
}

/** Live reads and wallet transactions over the same deployment as the order workflow. */
export class ProductCredentialGateway {
  constructor(private readonly chain: OrdersGateway) {}

  get deployment() {
    return `${this.chain.chainId}:${this.chain.address.toLowerCase()}`;
  }

  async assertDeployment() {
    await this.chain.assertDeployment?.();
  }

  /** False only for a verified older registry; an RPC failure or wrong address throws. */
  async supported() {
    const policy = await this.optional('credentials', 'productCredentialPolicy');
    if (policy !== undefined) return Number(policy) === 1;
    // An empty response also comes from an address without the registry, which must not ungate.
    if (!(await this.chain.credentialRegistryLinked?.()))
      throw new Error('The configured credential registry could not be confirmed.');
    return false;
  }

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

  order(orderId: string): Promise<ChainRecord> {
    return this.chain.read('orders', 'getOrder', [orderId]);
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

  async credential(credentialId: string): Promise<ChainProductCredential | undefined> {
    if (Number(await this.chain.read('credentials', 'credentialTypeOf', [credentialId])) === 0)
      return undefined;
    const [record, valid] = await Promise.all([
      this.chain.read('credentials', 'getCredential', [credentialId]),
      this.chain.read('credentials', 'isCredentialValid', [credentialId]),
    ]);
    return {
      credentialHash: record.credentialHash,
      issuer: record.issuer,
      subject: record.subject,
      credentialType: Number(record.credentialType),
      status: Number(record.status),
      valid: Boolean(valid),
    };
  }

  /** Plain reads: an RPC failure must throw, never read as "not by the administrator". */
  async administratorRevoked(credentialId: string) {
    return Boolean(await this.chain.read('credentials', 'administratorRevoked', [credentialId]));
  }

  async administratorSuspended(credentialId: string) {
    return Boolean(await this.chain.read('credentials', 'administratorSuspension', [credentialId]));
  }

  /** The credential ID already holding this hash. */
  async hashHolder(credentialHash: string): Promise<string | undefined> {
    const holder = await this.chain.read('credentials', 'credentialIdByHash', [credentialHash]);
    return holder === ZeroHash ? undefined : holder;
  }

  prepareRegistration(
    issuer: string,
    input: {
      credentialId: string;
      credentialHash: string;
      encryptedCid: string;
      holderWallet: string;
      expiresAt: number;
    },
  ) {
    return this.chain.prepare(issuer, 'credentials', 'registerCredential', [
      input.credentialId,
      input.credentialHash,
      input.encryptedCid,
      input.holderWallet,
      PRODUCT_CREDENTIAL_TYPE,
      input.expiresAt,
    ]);
  }

  prepareRevocation(issuer: string, credentialId: string) {
    return this.chain.prepare(issuer, 'credentials', 'revokeCredential', [
      credentialId,
      id('PRODUCT_ORDER_DEAD'),
    ]);
  }

  private async optional(contract: string, method: string, args: unknown[] = []) {
    try {
      return await this.chain.read(contract, method, args);
    } catch (cause) {
      const failure = cause as { code?: string; data?: string; value?: string };
      if (
        (failure.code === 'CALL_EXCEPTION' && failure.data === '0x') ||
        (failure.code === 'BAD_DATA' && failure.value === '0x')
      )
        return undefined;
      throw cause;
    }
  }
}
