import { randomUUID } from 'node:crypto';

import { CompanyRole } from '@tracechain/shared';
import {
  createOrGetManufacturerIssuerDid,
  findManufacturerIssuerDid,
  issueProductSdJwt,
  presentProductSdJwt,
  PRODUCT_SELECTIVE_CLAIMS,
  productQualitySchema,
  verifyIssuedProductSdJwt,
  type DisclosedProductClaims,
  type TraceChainAgent,
} from '@tracechain/ssi';
import { decodeBytes32String, getAddress, id } from 'ethers';

import { assertAuthorizationAvailable } from '../auth/auth.service.js';
import type { OrderCredentialRecord } from '../order-credentials/order-credential.repository.js';
import {
  chainStatus,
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
import type { ProductAccessGrant, ProductAccessRepository } from './product-access.repository.js';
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
  grants: ProductAccessRepository;
};

/** A Distributor keeps access this long after delivery. */
const ACCESS_AFTER_DELIVERY = 30 * 24 * 60 * 60;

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

  /** The order's Manufacturer reads its grant. */
  async accessGrant(sessionId: string | undefined, orderId: string) {
    const batch = await this.resolveBatchIfPresent(orderId, { sessionId });
    if (batch.useBatch)
      return this.batchRuntime!.grant(sessionId, orderId, undefined, false, batch.resolved);
    const { gateway, order } = await this.requireIssuer(sessionId, orderId);
    return this.grantView(gateway, order, orderId);
  }

  /** Creates or replaces the grant for the carrier the chain currently assigns. */
  async saveAccessGrant(sessionId: string | undefined, orderId: string, claims: string[]) {
    const batch = await this.resolveBatchIfPresent(orderId, { sessionId });
    if (batch.useBatch)
      return this.batchRuntime!.grant(sessionId, orderId, claims, false, batch.resolved);
    const { gateway, order, actor } = await this.requireIssuer(sessionId, orderId);
    const key = this.key(orderId);
    await this.serial(`grant:${key}`, async () => {
      const record = await this.registeredRecord(gateway, order, orderId);
      if (!record)
        throw this.error(
          'PRODUCT_CREDENTIAL_NOT_REGISTERED',
          'Register the Product Credential before sharing it.',
        );
      const carrier = this.carrier(order);
      if (!carrier)
        throw this.error(
          'DISTRIBUTOR_NOT_ASSIGNED',
          'Access needs an assigned Distributor, from assignment until 30 days after delivery.',
        );
      if (!(await gateway.isActiveDistributor(carrier)))
        throw this.error(
          'DISTRIBUTOR_NOT_AUTHORIZED',
          'The assigned Distributor is not currently authorized, so access cannot be granted.',
        );
      const assignment = await gateway.assignment(orderId);
      if (!assignment || !same(assignment.distributor, carrier))
        throw this.error(
          'ASSIGNMENT_NOT_CONFIRMED',
          'The Distributor assignment is not confirmed yet. Retry shortly.',
        );
      const now = this.now();
      await this.storeGrant(key, {
        version: 1,
        grantId: randomUUID(),
        grantorWallet: actor,
        granteeWallet: getAddress(carrier),
        orderId: orderId.toLowerCase(),
        credentialId: record.credentialId,
        assignment: assignment.marker,
        claims: PRODUCT_SELECTIVE_CLAIMS.filter(
          // A quantity without its unit is ambiguous, so both are always shared.
          (claim) => claim === 'quantity' || claim === 'unit' || claims.includes(claim),
        ),
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
      });
    });
    return this.grantView(gateway, order, orderId);
  }

  /** Ends the grant, never the credential. Repeating it keeps the first revocation time. */
  async revokeAccessGrant(sessionId: string | undefined, orderId: string) {
    const batch = await this.resolveBatchIfPresent(orderId, { sessionId });
    if (batch.useBatch)
      return this.batchRuntime!.grant(sessionId, orderId, undefined, true, batch.resolved);
    const { gateway, order } = await this.requireIssuer(sessionId, orderId);
    const key = this.key(orderId);
    await this.serial(`grant:${key}`, async () => {
      const grant = (await this.product.grants.list())[key];
      if (!grant)
        throw this.error('ACCESS_GRANT_NOT_FOUND', 'There is no access grant to revoke.', 404);
      if (grant.revokedAt !== null) return;
      const now = this.now();
      await this.storeGrant(key, { ...grant, revokedAt: now, updatedAt: now });
    });
    return this.grantView(gateway, order, orderId);
  }

  /** The granted Distributor's view: chosen disclosures only, never the full SD-JWT. */
  async shared(sessionId: string | undefined, orderId: string) {
    const batch = await this.resolveBatchIfPresent(orderId, { sessionId, allowGrant: true });
    if (batch.useBatch) return this.batchRuntime!.shared(sessionId, orderId, batch.resolved);
    const session = await this.product.authService.getSession(sessionId, {
      includeCompanyIdentity: false,
    });
    assertAuthorizationAvailable(session);
    if (!session.authenticated || !session.authorizationReady || !session.address)
      throw this.error(
        'AUTHORIZATION_REQUIRED',
        'Sign in with an active authorized company wallet.',
        403,
      );
    if (session.role !== CompanyRole.DISTRIBUTOR)
      throw this.error('DISTRIBUTOR_REQUIRED', 'Only a Distributor reads shared credentials.', 403);
    // Wallets the grant does not name get one answer, so it never reveals whether an order exists.
    const notShared = () =>
      this.error(
        'ACCESS_NOT_SHARED',
        'No Product Credential is shared with your company for this order.',
        404,
      );
    // Said only to the wallet the grant names.
    const ended = () =>
      this.error(
        'ACCESS_ENDED',
        'Your access to this Product Credential has ended. Ask the Manufacturer if you still need it.',
        403,
      );
    const actor = getAddress(session.address);
    const key = this.key(orderId);
    // Checked before any chain read: strangers cannot probe orders.
    const grant = (await this.product.grants.list())[key];
    if (!grant || !same(grant.granteeWallet, actor)) throw notShared();
    if (grant.revokedAt !== null) throw ended();
    const gateway = this.product.gateway();
    await gateway.assertDeployment();
    const order = await gateway.productOrder(orderId, await gateway.order(orderId));
    const record = (await this.product.repository.list())[key];
    if (!order || !record || !(await this.grantActive(gateway, order, record, grant)))
      throw ended();
    const chain = await gateway.credential(record.credentialId);
    if (!chain || !this.isOurs(chain, record, order.order)) throw ended();
    const full = await this.verifyRegistered(orderId, order, record, chain);
    return {
      orderId,
      productBatchId: order.batchId,
      status: chainStatus(chain.status),
      expired: record.expiresAt <= this.now(),
      validUntil: record.expiresAt,
      ...(await gateway.productState(order.batchId)),
      verification: full.verification,
      ...(full.claims
        ? { credential: await this.partialCredential(orderId, order, record, grant, full.sdJwt) }
        : {}),
    };
  }

  private async partialCredential(
    orderId: string,
    order: ChainProductOrder,
    record: ProductCredentialRecord,
    grant: ProductAccessGrant,
    full: string,
  ) {
    const agent = await this.agent();
    const sdJwt = await presentProductSdJwt(agent, full, grant.claims);
    // Claims come from verifying the partial copy, never from the full one.
    const claims = await this.verifySigned(agent, sdJwt, {
      issuerDid: record.issuerDid,
      ecosystemId: this.ecosystemId(),
      orderId,
      batchId: order.batchId,
      holderWallet: order.order.buyer,
      now: this.now(),
    });
    if (
      sdJwt.split('~')[0] !== full.split('~')[0] ||
      PRODUCT_SELECTIVE_CLAIMS.some(
        (claim) => claims[claim] !== undefined && !grant.claims.includes(claim),
      )
    )
      throw this.error(
        'ACCESS_DISCLOSURE_FAILED',
        'The shared fields could not be prepared safely.',
        503,
      );
    return { claims };
  }

  /** The carrier that may hold access now: assigned, order alive, within the delivery window. */
  private carrier(order: ChainProductOrder) {
    const { deliveryStage: stage, deliveredAt } = order;
    if (stage < 2 || stage > 5 || this.isDead(order, this.now())) return undefined;
    if (stage === 5 && !(deliveredAt && this.now() <= deliveredAt + ACCESS_AFTER_DELIVERY))
      return undefined;
    return order.distributor;
  }

  /** The one validity rule behind both the Manufacturer's `active` and the Distributor's read. */
  private async grantActive(
    gateway: ProductCredentialGateway,
    order: ChainProductOrder,
    record: ProductCredentialRecord,
    grant: ProductAccessGrant,
  ) {
    const carrier = this.carrier(order);
    if (
      grant.revokedAt !== null ||
      grant.credentialId !== record.credentialId ||
      !same(grant.grantorWallet, order.order.seller) ||
      !carrier ||
      !same(carrier, grant.granteeWallet) ||
      !(await gateway.isActiveDistributor(grant.granteeWallet))
    )
      return false;
    const assignment = await gateway.assignment(grant.orderId);
    return assignment?.marker === grant.assignment && same(assignment.distributor, carrier);
  }

  private async registeredRecord(
    gateway: ProductCredentialGateway,
    order: ChainProductOrder,
    orderId: string,
  ) {
    const record = (await this.product.repository.list())[this.key(orderId)];
    const chain = record && (await gateway.credential(record.credentialId));
    return chain &&
      this.isOurs(chain, record, order.order) &&
      chainStatus(chain.status) !== 'REVOKED'
      ? record
      : undefined;
  }

  private async grantView(
    gateway: ProductCredentialGateway,
    order: ChainProductOrder,
    orderId: string,
  ) {
    const grant = (await this.product.grants.list())[this.key(orderId)];
    const record = await this.registeredRecord(gateway, order, orderId);
    return {
      available: !!record && !!this.carrier(order),
      assignedDistributorWallet: this.carrier(order) ?? null,
      grant: grant
        ? {
            grantId: grant.grantId,
            distributorWallet: grant.granteeWallet,
            claims: grant.claims,
            active: !!record && (await this.grantActive(gateway, order, record, grant)),
            revokedAt: grant.revokedAt,
            credentialExpired: record ? record.expiresAt <= this.now() : false,
            accessUntil:
              order.deliveryStage === 5 && order.deliveredAt
                ? order.deliveredAt + ACCESS_AFTER_DELIVERY
                : null,
          }
        : null,
    };
  }

  /** Callers hold the order's grant lock, so the record read here is the one replaced. */
  private async storeGrant(key: string, grant: ProductAccessGrant) {
    const current = (await this.product.grants.list())[key];
    if (current) await this.product.grants.update(key, current.grantId, grant);
    else await this.product.grants.create(key, grant);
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
