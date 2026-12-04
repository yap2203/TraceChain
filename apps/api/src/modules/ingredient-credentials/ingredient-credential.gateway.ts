import { CredentialTypeCode } from '@tracechain/shared';
import { id, ZeroHash } from 'ethers';

import {
  OrderCredentialGateway,
  type ChainOrderItem,
} from '../order-credentials/order-credential.gateway.js';
import type { ChainRecord } from '../orders/orders.gateway.js';

/** CredentialRegistry.CredentialType.Ingredient, shared with the batch credential. */
export const INGREDIENT_CREDENTIAL_TYPE = CredentialTypeCode.INGREDIENT;

export interface ChainIngredientOrder extends ChainOrderItem {
  /** Quantity sent from a Distributor warehouse; order.dispatched does not include it. */
  custodyDispatched: string;
  /** Quantity credited to the Manufacturer. */
  received: string;
}

/**
 * Rejected or cancelled, or expired or closed with nothing sent or received. Order status 3 also
 * means fully received, so it never counts on its own.
 */
export function isDeadIngredientOrder(value: ChainIngredientOrder, now: number) {
  if (value.decision === 2 || value.deliveryStage === 6) return true;
  if (
    value.deliveryStage >= 4 ||
    BigInt(value.custodyDispatched) > 0n ||
    BigInt(value.received) > 0n ||
    BigInt(value.order.dispatched) > 0n
  )
    return false;
  return Number(value.order.status) === 3 || Number(value.order.expiresAt) <= now;
}

export class IngredientCredentialGateway extends OrderCredentialGateway {
  protected readonly credentialType = INGREDIENT_CREDENTIAL_TYPE;
  protected readonly revocationReason = 'INGREDIENT_ORDER_DEAD';

  /** Undefined when the order is not for an ingredient. */
  async ingredientOrder(
    orderId: string,
    order: ChainRecord,
  ): Promise<ChainIngredientOrder | undefined> {
    const item = await this.chain.read('orders', 'getItem', [order.itemId]);
    if (Number(item.kind) !== 1) return undefined;
    const [decision, requested, deliveryPolicy, received] = await Promise.all([
      this.optional('orders', 'requestDecision', [orderId]),
      this.optional('orders', 'requestedBatch', [orderId]),
      this.optional('orders', 'ingredientDeliveryPolicy'),
      this.optional('orders', 'approvedReceivedQuantity', [orderId]),
    ]);
    const [delivery, custody] =
      Number(deliveryPolicy) === 1
        ? await Promise.all([
            this.chain.read('delivery', 'get', [orderId]),
            this.optional('delivery', 'custodyOrders', [orderId]),
          ])
        : [];
    return {
      order,
      batchId: requested && requested !== ZeroHash ? requested : order.proposedBatch,
      decision: Number(decision?.status ?? 0),
      deliveryStage: Number(delivery?.stage ?? 0),
      custodyDispatched: String(custody?.dispatched ?? 0),
      received: String(received ?? 0),
    };
  }

  batch(batchId: string) {
    return this.chain.read('ingredients', 'getBatch', [batchId]);
  }

  async sourceValid(batchId: string) {
    return Boolean(await this.chain.read('ingredients', 'isValidTraceabilitySource', [batchId]));
  }

  async canIssue(supplier: string) {
    const [authorized, permitted] = await Promise.all([
      this.chain.read('stakeholders', 'isAuthorized', [supplier, 2]),
      this.chain.read('stakeholders', 'hasPermission', [
        supplier,
        id('ISSUE_INGREDIENT_CREDENTIAL'),
      ]),
    ]);
    return Boolean(authorized) && Boolean(permitted);
  }

  async isActiveManufacturer(wallet: string) {
    return Boolean(await this.chain.read('stakeholders', 'isAuthorized', [wallet, 3]));
  }
}
