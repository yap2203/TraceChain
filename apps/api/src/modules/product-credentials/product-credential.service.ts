import { CompanyRole } from '@tracechain/shared';
import {
  createOrGetManufacturerIssuerDid,
  findManufacturerIssuerDid,
  issueProductSdJwt,
  productQualitySchema,
  verifyIssuedProductSdJwt,
  type DisclosedProductClaims,
  type TraceChainAgent,
} from '@tracechain/ssi';
import { decodeBytes32String, getAddress, id } from 'ethers';

import type { OrderCredentialRecord } from '../order-credentials/order-credential.repository.js';
import {
  matchesOrderCredential,
  OrderCredentialError,
  OrderCredentialService,
  same,
  sha256,
  type OrderCredentialDependencies,
  type OrderCredentialDraft,
  type OrderCredentialPolicy,
  type SignedExpectation,
} from '../order-credentials/order-credential.service.js';
import type { ChainRecord } from '../orders/orders.gateway.js';
import type { ProductCredentialReader } from '../orders/orders.service.js';
import type { ProductionFlowRepository } from '../production-flow/production-flow.repository.js';
import type { ProductAccessRepository } from './product-access.repository.js';
import {
  isDeadProductOrder,
  PRODUCT_CREDENTIAL_TYPE,
  type ChainProductCredential,
  type ChainProductOrder,
  type ProductCredentialGateway,
} from './product-credential.gateway.js';
import type { ProductCredentialRecord } from './product-credential.repository.js';

export { revokedByAdministrator } from '../order-credentials/order-credential.service.js';
export { OrderCredentialError as ProductCredentialError };

export function isOurs(
  chain: ChainProductCredential,
  record: ProductCredentialRecord,
  order: { seller?: string; buyer?: string },
) {
  return matchesOrderCredential(chain, record, order, PRODUCT_CREDENTIAL_TYPE);
}

type Dependencies = OrderCredentialDependencies<
  ProductCredentialRecord,
  ProductCredentialGateway
> & {
  products: Pick<ProductionFlowRepository, 'findPrivate'>;
  grants?: ProductAccessRepository;
};

export class ProductCredentialService
  extends OrderCredentialService<
    ChainProductOrder,
    ProductCredentialRecord,
    DisclosedProductClaims,
    ProductCredentialGateway
  >
  implements ProductCredentialReader
{
  protected readonly policy: OrderCredentialPolicy = {
    credentialType: PRODUCT_CREDENTIAL_TYPE,
    codePrefix: 'PRODUCT_CREDENTIAL',
    label: 'Product Credential',
    issuer: 'Manufacturer',
    issuerRole: CompanyRole.MANUFACTURER,
    orderNoun: 'product',
  };

  constructor(private readonly product: Dependencies) {
    super(product);
  }

  protected chainOrder(gateway: ProductCredentialGateway, orderId: string, order: ChainRecord) {
    return gateway.productOrder(orderId, order);
  }

  protected isDead(order: ChainProductOrder, now: number) {
    return isDeadProductOrder(order, now);
  }

  protected async requirePreconditions(order: ChainProductOrder) {
    const gateway = this.product.gateway();
    const [activeBuyer, transferable] = await Promise.all([
      gateway.isActiveRetailer(order.order.buyer),
      gateway.isTransferable(order.batchId),
    ]);
    if (!activeBuyer) throw this.error('BUYER_NOT_ACTIVE', 'The buyer is not an active Retailer.');
    if (!transferable)
      throw this.error(
        'PRODUCT_NOT_TRANSFERABLE',
        'This product batch is suspended, recalled, expired or has an invalid ingredient source.',
      );
  }

  protected async batchState(gateway: ProductCredentialGateway, batchId: string) {
    const fields = await gateway.productState(batchId);
    return {
      fields,
      blockedReason: fields.productTransferable === true ? null : 'PRODUCT_NOT_TRANSFERABLE',
    };
  }

  protected expired() {
    return this.error('PRODUCT_EXPIRED', 'This product batch has expired.');
  }

  protected createIssuerDid(agent: TraceChainAgent, wallet: string) {
    return createOrGetManufacturerIssuerDid(agent, wallet);
  }

  protected findIssuerDid(agent: TraceChainAgent, wallet: string) {
    return findManufacturerIssuerDid(agent, wallet);
  }

  protected verifySigned(agent: TraceChainAgent, sdJwt: string, expected: SignedExpectation) {
    const { batchId, ...rest } = expected;
    return verifyIssuedProductSdJwt(agent, sdJwt, { ...rest, productBatchId: batchId });
  }

  protected claimedIssuerWallet(claims: DisclosedProductClaims) {
    return claims.manufacturerWallet;
  }

  protected record(base: OrderCredentialRecord, batchId: string): ProductCredentialRecord {
    return { ...base, productBatchId: batchId };
  }

  protected batchOf(record: ProductCredentialRecord) {
    return record.productBatchId;
  }

  protected displayCredential(claims: DisclosedProductClaims) {
    // Both order participants may inspect signed evidence. Neither display needs a reusable VC.
    return { claims };
  }

  protected async dispatchEvidenceValid(
    orderId: string,
    record: ProductCredentialRecord,
    chain: ChainProductCredential,
  ) {
    const gateway = this.product.gateway();
    const order = await gateway.productOrder(orderId, await gateway.order(orderId));
    if (
      !order ||
      order.decision !== 1 ||
      !same(order.batchId, record.productBatchId) ||
      !(await gateway.isTransferable(order.batchId))
    )
      return false;
    return (await this.verifyRegistered(orderId, order, record, chain)).verification.verified;
  }

  protected async draft(orderId: string, value: ChainProductOrder): Promise<OrderCredentialDraft> {
    const { product, ingredientBatchIds } = await this.product.gateway().product(value.batchId);
    const issuerWallet = getAddress(value.order.seller);
    if (!same(product.manufacturer, issuerWallet))
      throw this.error(
        'PRODUCT_CREDENTIAL_CONFLICT',
        'The ordered batch belongs to another Manufacturer.',
      );
    const expiresAt = Number(product.expiresAt);
    if (expiresAt <= this.now()) throw this.expired();
    const metadata = await this.productMetadata(value.batchId, product);
    const optional = (name: string): string | undefined => {
      const entry = metadata[name];
      return typeof entry === 'string' && entry.trim() ? entry : undefined;
    };
    const productName = optional('productName');
    if (!productName)
      throw this.error(
        'PRODUCT_METADATA_INCOMPLETE',
        'This product batch has no recorded product name, so no credential can be signed.',
      );
    const quality = productQualitySchema.optional().safeParse(metadata.quality);
    if (!quality.success)
      throw this.error(
        'PRODUCT_METADATA_INCOMPLETE',
        'The recorded product quality details are invalid, so no credential can be signed.',
      );
    const category = optional('category');
    const productionLocationName = optional('productionLocationName');
    return {
      expiresAt,
      sign: (agent, { credentialId, ecosystemId, issuerDid, holderWallet, issuedAt }) =>
        issueProductSdJwt(agent, {
          claims: {
            credentialId,
            ecosystemId,
            orderId,
            productBatchId: value.batchId,
            manufacturerWallet: issuerWallet,
            batchReference: String(metadata.batchReference),
            productName,
            quantity: String(value.order.requested),
            unit: decodeBytes32String(product.unit),
            manufacturingDate: new Date(Number(product.producedAt) * 1000).toISOString(),
            expiryDate: new Date(expiresAt * 1000).toISOString(),
            ingredientBatchIds,
            ...(category ? { category } : {}),
            ...(productionLocationName ? { productionLocationName } : {}),
            ...(quality.data ? { quality: quality.data } : {}),
          },
          holderWallet,
          issuerDid,
          issuedAt,
          expiresAt,
        }),
    };
  }

  private retiredAccessGrant(): never {
    throw this.error(
      'CARRIER_ACCESS_GRANT_RETIRED',
      'Carrier access grants have been retired. Use the Verifiable Presentation request and verification flow instead.',
      410,
    );
  }

  /** Retired: carrier access grants are replaced by the Verifiable Presentation flow. */
  async accessGrant(_sessionId: string | undefined, _orderId: string) {
    return this.retiredAccessGrant();
  }

  /** Retired: carrier access grants are replaced by the Verifiable Presentation flow. */
  async saveAccessGrant(_sessionId: string | undefined, _orderId: string, _claims: string[]) {
    return this.retiredAccessGrant();
  }

  /** Retired: carrier access grants are replaced by the Verifiable Presentation flow. */
  async revokeAccessGrant(_sessionId: string | undefined, _orderId: string) {
    return this.retiredAccessGrant();
  }

  /** Retired: carrier access grants are replaced by the Verifiable Presentation flow. */
  async shared(_sessionId: string | undefined, _orderId: string) {
    return this.retiredAccessGrant();
  }

  /** Signed claims come only from metadata that matches the on-chain hash and batch. */
  private async productMetadata(batchId: string, product: Record<string, any>) {
    try {
      const local = await this.product.products.findPrivate('products', batchId);
      const serialized =
        local && same(local.contentHash, product.metadataHash)
          ? await this.product.contentStore.decrypt(local.payload)
          : await this.product.contentStore.retrieveAndDecrypt!(product.publicCid);
      if (!same(sha256(serialized), product.metadataHash)) throw new Error('Hash mismatch.');
      const metadata = JSON.parse(serialized) as Record<string, unknown>;
      if (!same(id(String(metadata.batchReference)), batchId)) throw new Error('Wrong batch.');
      return metadata;
    } catch {
      throw this.error(
        'PRODUCT_METADATA_UNAVAILABLE',
        'The product details could not be retrieved and checked.',
        503,
      );
    }
  }
}
