import { CredentialTypeCode } from '@tracechain/shared';
import { id, ZeroHash } from 'ethers';

import type { ChainRecord, OrdersGateway } from '../orders/orders.gateway.js';

export interface ChainOrderItem {
  order: ChainRecord;
  batchId: string;
  decision: number;
  deliveryStage: number;
}

export interface ChainOrderCredential {
  credentialHash: string;
  issuer: string;
  subject: string;
  credentialType: number;
  status: number;
  valid: boolean;
}

/** Live reads and wallet transactions over the same deployment as the order workflow. */
export abstract class OrderCredentialGateway {
  protected abstract readonly credentialType: number;
  protected abstract readonly revocationReason: string;

  constructor(protected readonly chain: OrdersGateway) {}

  /** Whether this wallet may currently register the credential. */
  abstract canIssue(issuer: string): Promise<boolean>;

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

  order(orderId: string): Promise<ChainRecord> {
    return this.chain.read('orders', 'getOrder', [orderId]);
  }

  async credential(credentialId: string): Promise<ChainOrderCredential | undefined> {
    if (
      Number(await this.chain.read('credentials', 'credentialTypeOf', [credentialId])) ===
      CredentialTypeCode.NONE
    )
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
      this.credentialType,
      input.expiresAt,
    ]);
  }

  prepareRevocation(issuer: string, credentialId: string) {
    return this.chain.prepare(issuer, 'credentials', 'revokeCredential', [
      credentialId,
      id(this.revocationReason),
    ]);
  }

  protected async optional(contract: string, method: string, args: unknown[] = []) {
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
