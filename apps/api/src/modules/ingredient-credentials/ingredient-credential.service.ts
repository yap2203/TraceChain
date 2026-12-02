import { CompanyRole } from '@tracechain/shared';
import {
  createOrGetSupplierIssuerDid,
  findSupplierIssuerDid,
  issueIngredientOrderSdJwt,
  productQualitySchema,
  verifyIssuedIngredientOrderSdJwt,
  type DisclosedIngredientOrderClaims,
  type TraceChainAgent,
} from '@tracechain/ssi';
import { decodeBytes32String, getAddress, id } from 'ethers';
import { ZodError } from 'zod';

import type { IngredientBatchWorkflowRepository } from '../ingredient-batches/ingredient-batch.repository.js';
import type { OrderCredentialRecord } from '../order-credentials/order-credential.repository.js';
import {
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
import {
  INGREDIENT_CREDENTIAL_TYPE,
  isDeadIngredientOrder,
  type ChainIngredientOrder,
  type IngredientCredentialGateway,
} from './ingredient-credential.gateway.js';
import type { IngredientCredentialRecord } from './ingredient-credential.repository.js';

type Dependencies = OrderCredentialDependencies<
  IngredientCredentialRecord,
  IngredientCredentialGateway
> & { batches: Pick<IngredientBatchWorkflowRepository, 'find'> };

/** The Supplier's per-order credential, held by the ordering Manufacturer. */
export class IngredientCredentialService
  extends OrderCredentialService<
    ChainIngredientOrder,
    IngredientCredentialRecord,
    DisclosedIngredientOrderClaims,
    IngredientCredentialGateway
  >
  implements ProductCredentialReader
{
  protected readonly policy: OrderCredentialPolicy = {
    credentialType: INGREDIENT_CREDENTIAL_TYPE,
    codePrefix: 'INGREDIENT_CREDENTIAL',
    label: 'Ingredient Credential',
    issuer: 'Supplier',
    issuerRole: CompanyRole.SUPPLIER,
    orderNoun: 'ingredient',
  };

  constructor(private readonly ingredient: Dependencies) {
    super(ingredient);
  }

  protected chainOrder(gateway: IngredientCredentialGateway, orderId: string, order: ChainRecord) {
    return gateway.ingredientOrder(orderId, order);
  }

  protected isDead(order: ChainIngredientOrder, now: number) {
    return isDeadIngredientOrder(order, now);
  }

  protected async requirePreconditions(order: ChainIngredientOrder) {
    const gateway = this.ingredient.gateway();
    const [activeBuyer, usable] = await Promise.all([
      gateway.isActiveManufacturer(order.order.buyer),
      gateway.sourceValid(order.batchId),
    ]);
    if (!activeBuyer)
      throw this.error('BUYER_NOT_ACTIVE', 'The buyer is not an active Manufacturer.');
    // Not isUsable: stock already moved to a warehouse leaves nothing available at the Supplier.
    if (!usable)
      throw this.error(
        'INGREDIENT_NOT_USABLE',
        'This ingredient batch is suspended, recalled, expired or has no valid batch credential.',
      );
  }

  protected async batchState(gateway: IngredientCredentialGateway, batchId: string) {
    const ingredientSourceValid = await gateway.sourceValid(batchId);
    return {
      fields: { ingredientSourceValid },
      blockedReason: ingredientSourceValid ? null : 'INGREDIENT_NOT_USABLE',
    };
  }

  protected expired() {
    return this.error('INGREDIENT_EXPIRED', 'This ingredient batch has expired.');
  }

  protected async createIssuerDid(agent: TraceChainAgent, wallet: string) {
    return (await createOrGetSupplierIssuerDid(agent, wallet)).identifier.did;
  }

  protected findIssuerDid(agent: TraceChainAgent, wallet: string) {
    return findSupplierIssuerDid(agent, wallet);
  }

  protected verifySigned(agent: TraceChainAgent, sdJwt: string, expected: SignedExpectation) {
    return verifyIssuedIngredientOrderSdJwt(agent, sdJwt, expected);
  }

  protected claimedIssuerWallet(claims: DisclosedIngredientOrderClaims) {
    return claims.supplierWallet;
  }

  protected record(base: OrderCredentialRecord, batchId: string): IngredientCredentialRecord {
    return { ...base, batchId };
  }

  protected batchOf(record: IngredientCredentialRecord) {
    return record.batchId;
  }

  protected async draft(
    orderId: string,
    value: ChainIngredientOrder,
  ): Promise<OrderCredentialDraft> {
    const batch = await this.ingredient.gateway().batch(value.batchId);
    const supplierWallet = getAddress(value.order.seller);
    if (!same(batch.supplier, supplierWallet))
      throw this.error(
        'INGREDIENT_CREDENTIAL_CONFLICT',
        'The ordered batch belongs to another Supplier.',
      );
    const expiresAt = Number(batch.expiresAt);
    if (expiresAt <= this.now()) throw this.expired();
    const metadata = await this.batchMetadata(value.batchId, batch);
    const incomplete = () =>
      this.error(
        'INGREDIENT_METADATA_INCOMPLETE',
        'The recorded ingredient details are incomplete or invalid, so no credential can be signed.',
      );
    const text = (entry: unknown) =>
      typeof entry === 'string' && entry.trim() ? entry : undefined;
    const quality = productQualitySchema.optional().safeParse(metadata.quality);
    if (!quality.success) throw incomplete();
    const category = text(metadata.category);
    const entries = (
      Array.isArray(metadata.certificationEntries) ? metadata.certificationEntries : []
    ).map(({ documents: _documents, ...entry }) => entry);
    const names = Array.isArray(metadata.certifications) ? metadata.certifications : [];
    return {
      expiresAt,
      sign: async (agent, { credentialId, ecosystemId, issuerDid, holderWallet, issuedAt }) => {
        try {
          return await issueIngredientOrderSdJwt(agent, {
            claims: {
              credentialId,
              ecosystemId,
              orderId,
              batchId: value.batchId,
              supplierWallet,
              batchCredentialId: batch.credentialId,
              batchReference: String(metadata.batchId),
              ingredientName: text(metadata.ingredientName)!,
              manufacturerWallet: holderWallet,
              allocatedQuantity: String(value.order.requested),
              unit: decodeBytes32String(batch.unit),
              origin: text(metadata.originDetails?.countryName) ?? text(metadata.origin)!,
              productionDate: new Date(Number(batch.producedAt) * 1000).toISOString(),
              expiryDate: new Date(expiresAt * 1000).toISOString(),
              ...(category ? { category } : {}),
              ...(entries.length ? { certificationEntries: entries } : {}),
              ...(names.length ? { certificationDetails: names } : {}),
              ...(quality.data ? { quality: quality.data } : {}),
            },
            holderWallet,
            issuerDid,
            issuedAt,
            expiresAt,
          });
        } catch (error) {
          if (error instanceof ZodError) throw incomplete();
          throw error;
        }
      },
    };
  }

  /** Signed claims come only from metadata that matches the on-chain hash, batch and Supplier. */
  private async batchMetadata(batchId: string, batch: ChainRecord) {
    try {
      const local = await this.ingredient.batches.find(batchId);
      const serialized =
        local && same(local.metadataHash, batch.metadataHash)
          ? await this.ingredient.contentStore.decrypt(local.encryptedPayload)
          : await this.ingredient.contentStore.retrieveAndDecrypt!(batch.encryptedCid);
      const { metadata } = JSON.parse(serialized);
      if (!same(sha256(JSON.stringify(metadata)), batch.metadataHash))
        throw new Error('Hash mismatch.');
      if (
        !same(id(String(metadata.batchId)), batchId) ||
        !same(String(metadata.supplierWallet), batch.supplier)
      )
        throw new Error('Wrong batch.');
      return metadata as Record<string, any>;
    } catch {
      throw this.error(
        'INGREDIENT_METADATA_UNAVAILABLE',
        'The ingredient details could not be retrieved and checked. Retry.',
        503,
      );
    }
  }
}
