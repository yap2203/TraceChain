import { createHash, randomUUID } from 'node:crypto';
import { decodeBytes32String, getAddress, id, ZeroHash } from 'ethers';
import { CompanyRole, parseWalletPresentation, verifyWalletPresentation } from '@tracechain/shared';
import {
  issueBatchSdJwt,
  verifyBatchSdJwt,
  presentBatchSdJwt,
  verifyBatchDisclosure,
  PRODUCT_SELECTIVE_CLAIMS,
  readIngredientSdJwtClaims,
  findSupplierIssuerDid,
  verifyIssuedIngredientSdJwt,
  createOrGetManufacturerIssuerDid,
  type BatchCredentialClaims,
} from '@tracechain/ssi';
import { assertAuthorizationAvailable, type AuthService } from '../auth/auth.service.js';
import type { OrdersGateway, ChainRecord } from '../orders/orders.gateway.js';
import type { CredentialContentStore } from '../ssi/encrypted-credential.store.js';
import type { TraceChainAgentProvider } from '../ssi/ssi.service.js';
import type { ProductionFlowRepository } from '../production-flow/production-flow.repository.js';
import type { ProductAccessRepository } from '../product-credentials/product-access.repository.js';
import {
  ProductCredentialGateway,
  isDeadProductOrder,
} from '../product-credentials/product-credential.gateway.js';
import { OrderCredentialError } from './order-credential.service.js';
import type { ProductProofRequest } from '../product-credentials/product-presentation.request.js';

const hash = (s: string) => '0x' + createHash('sha256').update(s).digest('hex');
const same = (a: unknown, b: unknown) =>
  typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const fail = (code: string, message: string, status = 409): never => {
  throw new OrderCredentialError(code, message, status);
};
type Kind = 'ingredient' | 'product';
export interface BatchReference {
  model: 'batch-v1';
  credentialId: string;
  credentialHash: string;
  encryptedCredentialCid: string;
  credentialRegistry: string;
}
export const BATCH_ORDER_PROOF = 'tracechain:order-authorized-batch-evidence:v1';
const productField = (field: string) =>
  (
    ({
      productName: 'name',
      quantity: 'totalRegisteredQuantity',
      manufacturingDate: 'producedAt',
      expiryDate: 'expiresAt',
      ingredientBatchIds: 'ingredientLinks',
    }) as Record<string, string>
  )[field] ?? field;
const productClaims = (c: ChainRecord): ChainRecord => ({
  productName: c.name,
  batchReference: c.batchReference,
  quantity: c.totalRegisteredQuantity,
  unit: c.unit,
  manufacturingDate: c.producedAt ? new Date(c.producedAt * 1000).toISOString() : undefined,
  expiryDate: c.expiresAt ? new Date(c.expiresAt * 1000).toISOString() : undefined,
  ingredientBatchIds: c.ingredientLinks?.map((l: ChainRecord) => l.batchId),
  category: c.category,
  productionLocationName: c.productionLocationName,
  quality: c.quality,
  certifications: c.certifications,
});
interface Dependencies {
  gateway: () => OrdersGateway;
  agentProvider: TraceChainAgentProvider;
  authService: Pick<AuthService, 'getSession'>;
  contentStore: CredentialContentStore;
  repository: ProductionFlowRepository;
  grants: ProductAccessRepository;
  ecosystemId: () => string;
  clock?: () => number;
}
/** New-model batch evidence. Drafts are recovery hints; confirmed anchors never depend on them. */
export class BatchRuntime {
  private pending = new Map<string, Promise<unknown>>();
  private draftCache = new Map<string, { value: Promise<BatchReference>; until: number }>();
  constructor(private readonly d: Dependencies) {}
  private now() {
    return this.d.clock?.() ?? Math.floor(Date.now() / 1000);
  }
  private key(orderId: string) {
    const g = this.d.gateway();
    return `${g.chainId}:${g.address.toLowerCase()}:${orderId.toLowerCase()}`;
  }
  private async serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const prior = this.pending.get(key);
    if (prior) {
      await prior;
      return this.serial(key, work);
    }
    const value = work();
    this.pending.set(key, value);
    try {
      return await value;
    } finally {
      if (this.pending.get(key) === value) this.pending.delete(key);
    }
  }
  async actor(sessionId: string | undefined) {
    const s = await this.d.authService.getSession(sessionId, { includeCompanyIdentity: false });
    assertAuthorizationAvailable(s);
    if (!s.authenticated || !s.authorizationReady || !s.address)
      return fail(
        'AUTHORIZATION_REQUIRED',
        'Sign in with an active authorized company wallet.',
        403,
      );
    await this.d.gateway().assertDeployment?.();
    return { address: getAddress(s.address), role: s.role };
  }
  async context(kind: Kind) {
    const g = this.d.gateway();
    await g.assertDeployment?.();
    const [batchRegistry, credentialRegistry] = await Promise.all([
      g.read('orders', kind === 'ingredient' ? 'ingredients' : 'products'),
      g.read('ingredients', 'credentials'),
    ]);
    return {
      chainId: g.chainId,
      batchRegistry: getAddress(batchRegistry),
      credentialRegistry: getAddress(credentialRegistry),
      ecosystemId: this.d.ecosystemId(),
    };
  }
  async ready(kind: Kind, batchId: string, owner: string, allowLegacy = false) {
    try {
      const e = await this.resolve(kind, batchId, owner);
      if (!e.valid)
        return fail(
          'BATCH_EVIDENCE_REQUIRED',
          'Complete valid Batch VC registration before this operation.',
        );
    } catch (e) {
      if (allowLegacy && e instanceof OrderCredentialError && e.code === 'BATCH_UPGRADE_REQUIRED')
        return;
      throw e;
    }
  }
  private async retrieve(cid: string) {
    if (!cid || !this.d.contentStore.retrieveAndDecrypt)
      return fail(
        'BATCH_EVIDENCE_UNAVAILABLE',
        'Batch evidence cannot be retrieved. Retry later.',
        503,
      );
    try {
      return await this.d.contentStore.retrieveAndDecrypt(cid);
    } catch {
      return fail(
        'BATCH_EVIDENCE_UNAVAILABLE',
        'Batch evidence could not be downloaded or decrypted. Retry later.',
        503,
      );
    }
  }
  async productMetadata(batchId: string, product: ChainRecord) {
    const serialized = await this.retrieve(product.publicCid);
    try {
      const metadata = JSON.parse(serialized);
      if (
        !same(hash(serialized), product.metadataHash) ||
        !same(id(metadata.batchReference), batchId)
      )
        throw new Error();
      return metadata as ChainRecord;
    } catch {
      return fail('BATCH_METADATA_INVALID', 'Product metadata failed its hash or batch check.');
    }
  }
  async prepareProductDraft(
    owner: string,
    input: {
      batchId: string;
      batchReference: string;
      productName: string;
      quantity: string;
      unit: string;
      producedAt: number;
      expiresAt: number;
      ingredientLinks: Array<{ batchId: string; quantity: string }>;
      presentation?: Pick<
        BatchCredentialClaims,
        'category' | 'quality' | 'certifications' | 'productionLocationName'
      >;
    },
  ) {
    const g = this.d.gateway();
    if (
      !(await g.read('stakeholders', 'isAuthorized', [owner, 3])) ||
      !(await g.read('stakeholders', 'hasPermission', [owner, id('ISSUE_PRODUCT_CREDENTIAL')]))
    )
      return fail(
        'BATCH_ISSUANCE_PERMISSION_REQUIRED',
        'Active Manufacturer and Product Credential issuance permission are required.',
        403,
      );
    const context = await this.context('product');
    const draftId = id(
      `batch-v1:${context.ecosystemId}:${context.chainId}:${context.batchRegistry}:${input.batchId}`,
    );
    const claims: BatchCredentialClaims = {
      ...input.presentation,
      ...context,
      credentialModel: 'batch-v1',
      credentialId: draftId,
      batchKind: 'product',
      batchId: input.batchId,
      issuerWallet: getAddress(owner),
      batchReference: input.batchReference,
      name: input.productName,
      totalRegisteredQuantity: input.quantity,
      unit: input.unit,
      producedAt: input.producedAt,
      expiresAt: input.expiresAt,
      ingredientLinks: input.ingredientLinks,
    };
    const agent = await this.d.agentProvider();
    const issuerDid = await this.serial(`issuer:${owner}`, () =>
      createOrGetManufacturerIssuerDid(agent, owner),
    );
    const draftKey = hash(JSON.stringify([getAddress(owner), issuerDid, claims]));
    const nowMs = Date.now();
    const cached = this.draftCache.get(draftKey);
    if (cached) {
      if (cached.until > nowMs) return cached.value;
      this.draftCache.delete(draftKey);
    }
    const work = (async (): Promise<BatchReference> => {
      const sdJwt = await issueBatchSdJwt(agent, { claims, issuerDid, issuedAt: this.now() });
      await verifyBatchSdJwt(agent, sdJwt, { claims, issuerDid, now: this.now() });
      const stored = await this.d.contentStore.encryptAndStore(
        JSON.stringify({ version: 1, model: 'batch-v1', sdJwt }),
        draftId,
      );
      // Not saved locally: after confirmation the product metadata on chain names this reference.
      return {
        model: 'batch-v1',
        credentialId: draftId,
        credentialHash: hash(sdJwt),
        encryptedCredentialCid: stored.cid,
        credentialRegistry: context.credentialRegistry,
      };
    })();
    const pending = work.catch((error) => {
      const current = this.draftCache.get(draftKey);
      if (current?.value === pending) this.draftCache.delete(draftKey);
      throw error;
    });
    this.draftCache.set(draftKey, { value: pending, until: nowMs + 15 * 60 * 1000 });
    if (this.draftCache.size > 128) {
      const oldest = this.draftCache.keys().next().value;
      if (oldest) this.draftCache.delete(oldest);
    }
    return pending;
  }
  /** Internal live resolver; callers must authorize the order/company before exposing its result. */
  async resolve(kind: Kind, batchId: string, owner: string) {
    const g = this.d.gateway(),
      context = await this.context(kind);
    const batch = await g.read(
      kind === 'ingredient' ? 'ingredients' : 'products',
      kind === 'ingredient' ? 'getBatch' : 'getProduct',
      [batchId],
    );
    if (!same(kind === 'ingredient' ? batch.supplier : batch.manufacturer, owner))
      return fail('BATCH_OWNER_MISMATCH', 'The batch belongs to another company.');
    let metadata: ChainRecord, reference: BatchReference, token: string;
    if (kind === 'product') {
      metadata = await this.productMetadata(batchId, batch);
      reference = metadata.batchCredential;
      if (reference?.model !== 'batch-v1')
        return fail(
          'BATCH_UPGRADE_REQUIRED',
          'This older batch has no supported Batch VC. An approved upgrade is required; a per-order VC will not be issued.',
        );
      if (!same(reference.credentialRegistry, context.credentialRegistry))
        return fail(
          'BATCH_REFERENCE_INVALID',
          'The credential reference belongs to another deployment.',
        );
      try {
        token = JSON.parse(await this.retrieve(reference.encryptedCredentialCid)).sdJwt;
      } catch (e) {
        if (e instanceof OrderCredentialError) throw e;
        return fail('BATCH_CREDENTIAL_INVALID', 'The batch credential envelope is invalid.');
      }
    } else {
      const chain = await g.read('credentials', 'getCredential', [batch.credentialId]);
      const serialized = await this.retrieve(chain.encryptedCid);
      try {
        const envelope = JSON.parse(serialized);
        token = envelope.sdJwt;
        metadata = envelope.metadata;
        if (
          !same(hash(JSON.stringify(metadata)), batch.metadataHash) ||
          !same(id(metadata.batchId), batchId)
        )
          throw new Error();
      } catch {
        return fail(
          'BATCH_METADATA_INVALID',
          'Ingredient metadata failed its hash or batch check.',
        );
      }
      if (typeof token !== 'string' || !token)
        return fail(
          'BATCH_UPGRADE_REQUIRED',
          'This older ingredient uses a legacy credential format. An approved batch credential upgrade is required.',
        );
      const parsed = await readIngredientSdJwtClaims(token);
      if (parsed.credentialModel !== 'batch-v1')
        return fail(
          'BATCH_UPGRADE_REQUIRED',
          'This older ingredient credential has no deployment binding. An approved upgrade is required.',
        );
      reference = {
        model: 'batch-v1',
        credentialId: batch.credentialId,
        credentialHash: chain.credentialHash,
        encryptedCredentialCid: chain.encryptedCid,
        credentialRegistry: context.credentialRegistry,
      };
    }
    if (!token || !same(hash(token), reference.credentialHash))
      return fail('BATCH_CREDENTIAL_INVALID', 'Batch credential integrity failed.');
    const exists =
      Number(await g.read('credentials', 'credentialTypeOf', [reference.credentialId])) !== 0;
    const registered = exists
      ? await g.read('credentials', 'getCredential', [reference.credentialId])
      : undefined;
    if (
      registered &&
      (!same(registered.issuer, owner) ||
        !same(registered.subject, owner) ||
        Number(registered.credentialType) !== (kind === 'ingredient' ? 2 : 4) ||
        !same(registered.credentialHash, reference.credentialHash) ||
        registered.encryptedCid !== reference.encryptedCredentialCid ||
        Number(registered.expiresAt) !== Number(batch.expiresAt))
    )
      return fail(
        'BATCH_REGISTRATION_INVALID',
        'Registered evidence does not match the batch reference, issuer or subject.',
      );
    const expired = Number(batch.expiresAt) <= this.now();
    let claims: ChainRecord | undefined;
    // Expiry is reported independently. Never authenticate with historical-time verification.
    if (!expired) {
      const agent = await this.d
        .agentProvider()
        .catch(() =>
          fail(
            'ISSUER_SERVICE_UNAVAILABLE',
            'Issuer verification is temporarily unavailable.',
            503,
          ),
        );
      try {
        if (kind === 'product') {
          const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
          claims = await verifyBatchSdJwt(agent, token, {
            issuerDid: payload.iss,
            now: this.now(),
            claims: {
              ...Object.fromEntries(
                ['category', 'quality', 'certifications', 'productionLocationName']
                  .filter((key) => metadata[key] !== undefined && metadata[key] !== '')
                  .map((key) => [key, metadata[key]]),
              ),
              ...context,
              credentialModel: 'batch-v1',
              credentialId: reference.credentialId,
              batchKind: kind,
              batchId,
              issuerWallet: getAddress(owner),
              batchReference: metadata.batchReference,
              name: metadata.productName,
              totalRegisteredQuantity: String(batch.totalQuantity),
              unit: decodeBytes32String(batch.unit),
              producedAt: Number(batch.producedAt),
              expiresAt: Number(batch.expiresAt),
              ingredientLinks: await g.read('products', 'getIngredientLinks', [batchId]),
            },
          });
        } else {
          const result = await verifyIssuedIngredientSdJwt(agent, token, {
            issuerDid:
              (await findSupplierIssuerDid(agent, owner)) ??
              String((await readIngredientSdJwtClaims(token)).iss),
            supplierWallet: owner,
            now: this.now(),
            propagateResolutionErrors: true,
          });
          const c = result.payload;
          if (
            c.credentialModel !== 'batch-v1' ||
            c.vct !== 'urn:tracechain:credential:ingredient-batch:sd-jwt:v2' ||
            c.ecosystemId !== context.ecosystemId ||
            Number(c.chainId) !== context.chainId ||
            !same(c.credentialRegistry, context.credentialRegistry) ||
            !same(c.batchRegistry, context.batchRegistry) ||
            !same(c.batchId, batchId) ||
            !same(id(String(c.credentialId)), reference.credentialId) ||
            String(c.quantity) !== String(batch.totalQuantity) ||
            c.unit !== decodeBytes32String(batch.unit) ||
            Date.parse(String(c.productionDate)) / 1000 !== Number(batch.producedAt) ||
            Date.parse(String(c.expiryDate)) / 1000 !== Number(batch.expiresAt) ||
            !same((c.cnf as { wallet?: string })?.wallet, owner)
          )
            throw new Error();
          // Existing order-summary boundaries: never private origin, document CIDs or disclosure bundles.
          claims = Object.fromEntries(
            [
              'credentialId',
              'iss',
              'ingredientName',
              'batchReference',
              'category',
              'countryOfOrigin',
              'productionDate',
              'expiryDate',
              'quantity',
              'unit',
            ]
              .filter((key) => c[key] !== undefined)
              .map((key) => [key, c[key]]),
          );
        }
      } catch (e) {
        if ((e as { code?: string }).code === 'ISSUER_DID_UNAVAILABLE')
          return fail(
            'ISSUER_DID_UNAVAILABLE',
            'Issuer DID resolution is temporarily unavailable. Retry later.',
            503,
          );
        return fail(
          'BATCH_CREDENTIAL_INVALID',
          'Batch signature, type, ecosystem, deployment or batch binding failed verification.',
        );
      }
    }
    const [valid, issuerActive, transferable] = await Promise.all([
      registered ? g.read('credentials', 'isCredentialValid', [reference.credentialId]) : false,
      g.read('stakeholders', 'isAuthorized', [owner, kind === 'ingredient' ? 2 : 3]),
      g.read(
        kind === 'ingredient' ? 'ingredients' : 'products',
        kind === 'ingredient' ? 'isValidTraceabilitySource' : 'isTransferable',
        [batchId],
      ),
    ]);
    const status = !registered
      ? 'PENDING'
      : Number(registered.status) === 3
        ? 'REVOKED'
        : Number(registered.status) === 2
          ? 'SUSPENDED'
          : 'REGISTERED';
    return {
      kind,
      batchId,
      batch,
      metadata,
      reference,
      token,
      claims: status === 'REVOKED' ? undefined : claims,
      status,
      expired,
      valid: !!valid && !!issuerActive && !!transferable && !expired,
      transferable: !!transferable,
      issuerActive: !!issuerActive,
    };
  }
  private async orderContext(orderId: string, actor?: string) {
    const g = this.d.gateway();
    const order = await g.read('orders', 'getOrder', [orderId]);
    if (actor && !same(order.seller, actor) && !same(order.buyer, actor))
      return fail('NOT_FOUND', 'Order evidence not found.', 404);
    const [item, requested, decision] = await Promise.all([
      g.read('orders', 'getItem', [order.itemId]),
      g.read('orders', 'requestedBatch', [orderId]),
      g.read('orders', 'requestDecision', [orderId]),
    ]);
    const batchId = requested && requested !== ZeroHash ? requested : order.proposedBatch;
    if (!batchId || batchId === ZeroHash)
      return fail('BATCH_UPGRADE_REQUIRED', 'This order does not identify an exact batch.');
    const kind =
      Number(item.kind) === 1 ? 'ingredient' : Number(item.kind) === 2 ? 'product' : undefined;
    if (!kind) return fail('BATCH_TYPE_INVALID', 'Unsupported batch type.');
    const [evidence, decisionEvents, productOrder] = await Promise.all([
      this.resolve(kind, batchId, order.seller),
      Number(decision.status) === 1
        ? g.events('orders', 'RequestDecided', [orderId])
        : Promise.resolve(undefined),
      kind === 'product'
        ? new ProductCredentialGateway(g).productOrder(orderId, order)
        : Promise.resolve(undefined),
    ]);
    const event = decisionEvents?.find(
      (row) => same(row.requestId, orderId) && Number(row.status) === 1,
    );
    const delivered = BigInt(order.dispatched ?? '0') > 0n;
    const closed = productOrder
      ? isDeadProductOrder(productOrder, this.now())
      : Number(decision.status) === 2 ||
        (!delivered && (Number(order.status) === 3 || Number(order.expiresAt) <= this.now()));
    return { order, decision, evidence, event, closed };
  }
  /** A local legacy journal never overrides an authoritative new-model batch anchor. */
  async isBatchOrder(orderId: string, sessionId?: string, internal = false) {
    if (!internal) {
      const actor = await this.actor(sessionId),
        order = await this.d.gateway().read('orders', 'getOrder', [orderId]);
      const grant = (await this.d.grants.list())[this.key(orderId)];
      if (
        !same(actor.address, order.seller) &&
        !same(actor.address, order.buyer) &&
        !(
          actor.role === CompanyRole.DISTRIBUTOR &&
          grant &&
          same(grant.granteeWallet, actor.address)
        )
      )
        return fail('NOT_FOUND', 'Order evidence not found.', 404);
    }
    try {
      await this.orderContext(orderId);
      return true;
    } catch (e) {
      if (e instanceof OrderCredentialError && e.code === 'BATCH_UPGRADE_REQUIRED') return false;
      throw e;
    }
  }
  /** Resolves actor and orderContext once; returns undefined ONLY on BATCH_UPGRADE_REQUIRED. */
  async resolveOrderIfBatch(
    orderId: string,
    options: { sessionId?: string; internal?: boolean; allowGrant?: boolean } = {},
  ) {
    let actor: Awaited<ReturnType<BatchRuntime['actor']>> | undefined;
    if (!options.internal) {
      actor = await this.actor(options.sessionId);
      if (options.allowGrant) {
        const grant = (await this.d.grants.list())[this.key(orderId)];
        if (!(
          actor.role === CompanyRole.DISTRIBUTOR &&
          grant &&
          same(grant.granteeWallet, actor.address)
        )) {
          const order = await this.d.gateway().read('orders', 'getOrder', [orderId]);
          if (!same(actor.address, order.seller) && !same(actor.address, order.buyer))
            return fail('NOT_FOUND', 'Order evidence not found.', 404);
        }
      }
    }
    try {
      const context = await this.orderContext(
        orderId,
        options.internal || options.allowGrant ? undefined : actor!.address,
      );
      return { actor, context };
    } catch (e) {
      if (e instanceof OrderCredentialError && e.code === 'BATCH_UPGRADE_REQUIRED')
        return undefined;
      throw e;
    }
  }
  async detail(
    sessionId: string | undefined,
    orderId: string,
    pre?: {
      actor?: Awaited<ReturnType<BatchRuntime['actor']>>;
      context: Awaited<ReturnType<BatchRuntime['orderContext']>>;
    },
  ) {
    const actor = pre?.actor ?? (await this.actor(sessionId));
    const c = pre?.context ?? (await this.orderContext(orderId, actor.address)),
      e = c.evidence;
    if (
      actor.role !==
      (same(actor.address, c.order.seller)
        ? e.kind === 'ingredient'
          ? CompanyRole.SUPPLIER
          : CompanyRole.MANUFACTURER
        : e.kind === 'ingredient'
          ? CompanyRole.MANUFACTURER
          : CompanyRole.RETAILER)
    )
      return fail('ORDER_ROLE_REQUIRED', 'This company role cannot read this order evidence.', 403);
    const allowed = same(actor.address, c.order.seller) || (!!c.event && !c.closed);
    return {
      orderId,
      supported: true,
      model: 'batch-v1' as const,
      status: e.status,
      credentialId: e.reference.credentialId,
      validUntil: Number(e.batch.expiresAt),
      expired: e.expired,
      orderDead: c.closed,
      revocationRequired: false,
      replacementAvailable: false,
      attached: !!c.event,
      attachmentPending: Number(c.decision.status) === 1 && !c.event,
      orderedQuantity: String(c.order.requested),
      issuerWallet: c.order.seller,
      holderWallet: c.order.seller,
      batchValid: e.valid,
      verification: {
        verified: e.valid && !c.closed,
        checks: {
          hashMatches: true,
          credentialValid: e.valid,
          signedClaimsValid: !!e.claims,
          orderActive: !c.closed,
        },
      },
      ...(e.kind === 'product'
        ? { productTransferable: e.transferable }
        : { ingredientSourceValid: e.transferable }),
      credential: allowed && e.claims ? { claims: e.claims } : undefined,
      attachment: c.event
        ? {
            chainId: this.d.gateway().chainId,
            ordersContract: this.d.gateway().address,
            orderId,
            batchId: e.batchId,
            credentialId: e.reference.credentialId,
            credentialHash: e.reference.credentialHash,
            approvalTransactionHash: c.event.transactionHash,
          }
        : undefined,
    };
  }
  async approval(
    sessionId: string | undefined,
    orderId: string,
    pre?: {
      actor?: Awaited<ReturnType<BatchRuntime['actor']>>;
      context: Awaited<ReturnType<BatchRuntime['orderContext']>>;
    },
  ) {
    const actor = pre?.actor ?? (await this.actor(sessionId)),
      c = pre?.context ?? (await this.orderContext(orderId, actor.address));
    if (!same(c.order.seller, actor.address))
      return fail('SELLER_REQUIRED', 'Only the selling company approves this request.', 403);
    if (c.closed || !c.evidence.valid)
      return fail(
        'BATCH_EVIDENCE_REQUIRED',
        'Approval requires an active, verified Batch VC and transferable batch.',
      );
    return c.evidence.reference;
  }
  async dispatch(
    orderId: string,
    expected: { seller: string; buyer: string },
    pre?: { context: Awaited<ReturnType<BatchRuntime['orderContext']>> },
  ) {
    const c = pre?.context ?? (await this.orderContext(orderId));
    if (!same(c.order.seller, expected.seller) || !same(c.order.buyer, expected.buyer))
      return 'REQUIRED' as const;
    if (c.evidence.status === 'SUSPENDED') return 'SUSPENDED' as const;
    const buyerActive = await this.d
      .gateway()
      .read('stakeholders', 'isAuthorized', [
        c.order.buyer,
        c.evidence.kind === 'ingredient' ? 3 : 5,
      ]);
    return c.event && !c.closed && c.evidence.valid && buyerActive
      ? ('ALLOWED' as const)
      : ('REQUIRED' as const);
  }
  async registerProduct(sessionId: string | undefined, batchId: string) {
    const actor = await this.actor(sessionId),
      g = this.d.gateway();
    if (actor.role !== CompanyRole.MANUFACTURER)
      return fail(
        'MANUFACTURER_REQUIRED',
        'Only the Manufacturer registers its batch evidence.',
        403,
      );
    const e = await this.resolve('product', batchId, actor.address);
    if (e.status !== 'PENDING')
      return { state: 'COMPLETE' as const, credentialId: e.reference.credentialId };
    if (e.expired || !e.transferable || !e.issuerActive)
      return fail(
        'BATCH_NOT_ACTIVE',
        'Batch evidence cannot be registered for this inactive or expired batch.',
      );
    if (
      !(await g.read('stakeholders', 'hasPermission', [
        actor.address,
        id('ISSUE_PRODUCT_CREDENTIAL'),
      ]))
    )
      return fail(
        'BATCH_ISSUANCE_PERMISSION_REQUIRED',
        'Product Credential issuance permission is required.',
        403,
      );
    return {
      state: 'REGISTRATION_REQUIRED' as const,
      credentialId: e.reference.credentialId,
      transaction: await g.prepare(actor.address, 'credentials', 'registerCredential', [
        e.reference.credentialId,
        e.reference.credentialHash,
        e.reference.encryptedCredentialCid,
        actor.address,
        4,
        Number(e.batch.expiresAt),
      ]),
    };
  }
  async productDetail(sessionId: string | undefined, batchId: string) {
    const actor = await this.actor(sessionId);
    const e = await this.resolve('product', batchId, actor.address);
    return {
      actorWallet: actor.address,
      chainId: this.d.gateway().chainId,
      credentialRegistry: e.reference.credentialRegistry,
      batchId,
      credentialId: e.reference.credentialId,
      status: e.status,
      expired: e.expired,
      valid: e.valid,
      validUntil: Number(e.batch.expiresAt),
      registrationAvailable:
        e.status === 'PENDING' && !e.expired && e.transferable && e.issuerActive,
    };
  }
  async grant(
    sessionId: string | undefined,
    orderId: string,
    fields?: string[],
    revoke = false,
    pre?: {
      actor?: Awaited<ReturnType<BatchRuntime['actor']>>;
      context: Awaited<ReturnType<BatchRuntime['orderContext']>>;
    },
  ) {
    const actor = pre?.actor ?? (await this.actor(sessionId)),
      c = pre?.context ?? (await this.orderContext(orderId, actor.address)),
      g = this.d.gateway();
    if (!same(c.order.seller, actor.address) || c.evidence.kind !== 'product')
      return fail('MANUFACTURER_REQUIRED', 'Only this Manufacturer manages shared fields.', 403);
    const gateway = new ProductCredentialGateway(g),
      order = await gateway.productOrder(orderId, c.order);
    const assignment = await gateway.assignment(orderId),
      key = this.key(orderId);
    const old = (await this.d.grants.list())[key];
    const carrier = order?.distributor;
    const active = !!(
      c.event &&
      !c.closed &&
      c.evidence.valid &&
      order &&
      carrier &&
      [2, 3, 4, 5].includes(order.deliveryStage) &&
      (order.deliveryStage !== 5 ||
        (!!order.deliveredAt && this.now() <= order.deliveredAt + 30 * 86400)) &&
      assignment &&
      same(assignment.distributor, carrier) &&
      (await gateway.isActiveDistributor(carrier))
    );
    if (fields || revoke)
      await this.serial('grant:' + key, async () => {
        const current = (await this.d.grants.list())[key];
        if (revoke) {
          if (!current) return fail('ACCESS_NOT_SHARED', 'No shared access exists.', 404);
          if (current.revokedAt === null)
            await this.d.grants.update(key, current.grantId, {
              ...current,
              revokedAt: this.now(),
              updatedAt: this.now(),
            });
          return;
        }
        if (!active)
          return fail(
            'BATCH_ACCESS_UNAVAILABLE',
            'Verified evidence and a confirmed active carrier assignment are required.',
          );
        const allowed: readonly string[] = PRODUCT_SELECTIVE_CLAIMS;
        if (fields!.some((f) => !allowed.includes(f)))
          return fail('INVALID_SHARED_FIELDS', 'Unsupported shared field.', 400);
        const grant = {
          version: 2 as const,
          credentialModel: 'batch-v1' as const,
          credentialHash: c.evidence.reference.credentialHash,
          chainId: g.chainId,
          ordersContract: g.address,
          grantId: randomUUID(),
          orderId: orderId.toLowerCase(),
          credentialId: c.evidence.reference.credentialId,
          grantorWallet: actor.address,
          granteeWallet: getAddress(carrier!),
          assignment: assignment!.marker,
          claims: [...new Set(['quantity', 'unit', ...fields!])],
          revokedAt: null,
          createdAt: this.now(),
          updatedAt: this.now(),
        };
        if (current) await this.d.grants.update(key, current.grantId, grant);
        else await this.d.grants.create(key, grant);
      });
    const saved = fields || revoke ? (await this.d.grants.list())[key] : old;
    return {
      model: 'batch-v1',
      available: active,
      assignedDistributorWallet: carrier ?? null,
      grant: saved
        ? {
            grantId: saved.grantId,
            distributorWallet: saved.granteeWallet,
            claims: saved.claims,
            active:
              active &&
              saved.version === 2 &&
              saved.credentialModel === 'batch-v1' &&
              same(saved.credentialHash, c.evidence.reference.credentialHash) &&
              saved.chainId === g.chainId &&
              same(saved.ordersContract, g.address) &&
              saved.revokedAt === null &&
              saved.credentialId === c.evidence.reference.credentialId &&
              saved.assignment === assignment?.marker &&
              same(saved.granteeWallet, carrier),
            revokedAt: saved.revokedAt,
            credentialExpired: c.evidence.expired,
            accessUntil:
              order?.deliveryStage === 5 && order.deliveredAt
                ? order.deliveredAt + 30 * 86400
                : null,
          }
        : null,
    };
  }
  async shared(
    sessionId: string | undefined,
    orderId: string,
    pre?: {
      actor?: Awaited<ReturnType<BatchRuntime['actor']>>;
      context: Awaited<ReturnType<BatchRuntime['orderContext']>>;
    },
  ) {
    const actor = pre?.actor ?? (await this.actor(sessionId)),
      grant = (await this.d.grants.list())[this.key(orderId)];
    if (
      actor.role !== CompanyRole.DISTRIBUTOR ||
      !grant ||
      !same(grant.granteeWallet, actor.address)
    )
      return fail(
        'ACCESS_NOT_SHARED',
        'No evidence is shared with this company for this order.',
        404,
      );
    const c = pre?.context ?? (await this.orderContext(orderId)),
      gateway = new ProductCredentialGateway(this.d.gateway());
    const order = await gateway.productOrder(orderId, c.order),
      assignment = await gateway.assignment(orderId);
    if (
      grant.version !== 2 ||
      grant.credentialModel !== 'batch-v1' ||
      !same(grant.credentialHash, c.evidence.reference.credentialHash) ||
      grant.chainId !== this.d.gateway().chainId ||
      !same(grant.ordersContract, this.d.gateway().address) ||
      !c.event ||
      c.closed ||
      grant.revokedAt !== null ||
      grant.orderId !== orderId.toLowerCase() ||
      grant.credentialId !== c.evidence.reference.credentialId ||
      !same(grant.grantorWallet, c.order.seller) ||
      !same(order?.distributor, actor.address) ||
      assignment?.marker !== grant.assignment ||
      !same(assignment?.distributor, actor.address) ||
      !order ||
      isDeadProductOrder(order, this.now()) ||
      ![2, 3, 4, 5].includes(order.deliveryStage) ||
      (order.deliveryStage === 5 &&
        (!order.deliveredAt || this.now() > order.deliveredAt + 30 * 86400))
    )
      return fail('ACCESS_ENDED', 'Shared access has expired, ended or been revoked.', 403);
    if (!c.evidence.valid)
      return {
        orderId,
        model: 'batch-v1',
        productBatchId: c.evidence.batchId,
        status: c.evidence.status,
        expired: c.evidence.expired,
        validUntil: Number(c.evidence.batch.expiresAt),
        productStatus: ['NONE', 'ACTIVE', 'SUSPENDED', 'RECALLED'][Number(c.evidence.batch.status)],
        productTransferable: c.evidence.transferable,
        verification: { verified: false },
      };
    const c0 = c.evidence.claims!;
    const mapped: ChainRecord = {
      batchReference: c0.batchReference,
      productName: c0.name,
      quantity: String(c0.totalRegisteredQuantity),
      unit: c0.unit,
      manufacturingDate: new Date(c0.producedAt * 1000).toISOString(),
      expiryDate: new Date(c0.expiresAt * 1000).toISOString(),
      ingredientBatchIds: c0.ingredientLinks?.map((l: ChainRecord) => l.batchId),
      category: c0.category,
      productionLocationName: c0.productionLocationName,
      quality: c0.quality,
      certifications: c0.certifications,
    };
    return {
      orderId,
      model: 'batch-v1',
      orderedQuantity: String(c.order.requested),
      productBatchId: c.evidence.batchId,
      status: c.evidence.status,
      validUntil: Number(c.evidence.batch.expiresAt),
      verification: { verified: true },
      credential: {
        claims: Object.fromEntries(
          grant.claims
            .filter((field) => mapped[field] !== undefined)
            .map((field) => [field, mapped[field]]),
        ),
      },
    };
  }
  /** Returns only a request-limited disclosure set; never the reusable full credential. */
  async presentationCandidates(
    actor: string,
    request: ProductProofRequest,
    domain: { chainId: number; verifyingContract: string },
  ) {
    const g = this.d.gateway();
    const [isRetailer, isManufacturer] = await Promise.all([
      g.read('stakeholders', 'isAuthorized', [actor, 5]),
      g.read('stakeholders', 'isAuthorized', [actor, 3]),
    ]);
    if (
      (!isRetailer && !isManufacturer) ||
      !same(actor, request.presenter) ||
      request.ecosystemId !== this.d.ecosystemId() ||
      request.expiresAt <= this.now()
    )
      return fail('BATCH_PRESENTATION_UNAVAILABLE', 'The evidence request is not available.', 403);
    const fields = [...new Set([...request.requiredClaims, ...request.optionalClaims])];
    const result: ChainRecord[] = [];
    if (isManufacturer) {
      const own = await this.resolve('product', request.productBatchId, actor).catch(
        () => undefined,
      );
      if (own?.valid) {
        const token = await presentBatchSdJwt(await this.d.agentProvider(), own.token, [
          ...new Set(fields.map(productField)),
        ]);
        const mapped = productClaims(await readIngredientSdJwtClaims(token));
        result.push({
          model: 'batch-v1',
          orderId: request.productBatchId,
          credentialId: own.reference.credentialId,
          sdJwt: token,
          claims: Object.fromEntries(
            fields.filter((f) => mapped[f] !== undefined).map((f) => [f, mapped[f]]),
          ),
          walletContext: {
            ...domain,
            requestId: request.requestId,
            holder: actor,
            verifier: request.verifier,
            purpose: request.purpose,
            challenge: request.challenge + ':' + request.productBatchId.toLowerCase(),
            batchId: request.productBatchId,
            issuedAt: this.now(),
            expiresAt: Math.min(request.expiresAt, Number(own.batch.expiresAt)),
          },
        });
      }
    }
    const events = await g.events('orders', 'OrderRequested', [null, actor]);
    for (const orderId of new Set(events.map((e) => String(e.orderId)))) {
      const requested = await g.read('orders', 'requestedBatch', [orderId]);
      if (!same(requested, request.productBatchId)) continue;
      let c: Awaited<ReturnType<BatchRuntime['orderContext']>>;
      try {
        c = await this.orderContext(orderId, actor);
      } catch (e) {
        if (e instanceof OrderCredentialError && e.code === 'BATCH_UPGRADE_REQUIRED') continue;
        throw e;
      }
      if (!c.event || c.closed || !c.evidence.valid || !same(c.order.buyer, actor)) continue;
      const token = await presentBatchSdJwt(await this.d.agentProvider(), c.evidence.token, [
        ...new Set(fields.map(productField)),
      ]);
      const mapped = productClaims(await readIngredientSdJwtClaims(token));
      result.push({
        model: 'batch-v1',
        orderId,
        credentialId: c.evidence.reference.credentialId,
        sdJwt: token,
        claims: Object.fromEntries(
          fields.filter((f) => mapped[f] !== undefined).map((f) => [f, mapped[f]]),
        ),
        walletContext: {
          ...domain,
          requestId: request.requestId,
          holder: actor,
          verifier: request.verifier,
          purpose: request.purpose,
          challenge: request.challenge + ':' + orderId.toLowerCase(),
          batchId: request.productBatchId,
          issuedAt: this.now(),
          expiresAt: Math.min(request.expiresAt, Number(c.evidence.batch.expiresAt)),
        },
      });
    }
    return result;
  }
  async checkPresentation(
    request: ProductProofRequest,
    encoded: string,
    domain: { chainId: number; verifyingContract: string },
    signedAt: number,
  ) {
    let outer: ChainRecord, proof: NonNullable<ReturnType<typeof parseWalletPresentation>>;
    try {
      outer = JSON.parse(encoded);
      if (
        outer.format !== BATCH_ORDER_PROOF ||
        typeof outer.orderId !== 'string' ||
        !/^0x[\da-f]{64}$/i.test(outer.orderId)
      )
        throw new Error();
      proof = parseWalletPresentation(outer.presentation)!;
      if (!proof) throw new Error();
    } catch {
      return fail('BATCH_PRESENTATION_INVALID', 'The order-authorized batch proof is malformed.');
    }
    const agent = await this.d.agentProvider();
    const fields = [...request.requiredClaims, ...request.optionalClaims];
    let evidenceClaims: ChainRecord | undefined;
    let evidenceToken = '';
    let evidenceValid = false;
    let evidenceExpiresAt = 0;
    let presenterActive = false;
    let orderActive = false;
    let batchStatus = 0;
    let transferable = false;

    if (same(outer.orderId, request.productBatchId)) {
      presenterActive = Boolean(
        await this.d.gateway().read('stakeholders', 'isAuthorized', [request.presenter, 3]),
      );
      const own = await this.resolve('product', request.productBatchId, request.presenter).catch(
        () => undefined,
      );
      if (own?.valid && own.claims) {
        evidenceClaims = own.claims;
        evidenceToken = own.token;
        evidenceValid = true;
        evidenceExpiresAt = Number(own.batch.expiresAt);
        orderActive = Number(own.batch.status) === 1;
        batchStatus = Number(own.batch.status);
        transferable = own.transferable;
      }
    } else {
      const c = await this.orderContext(outer.orderId, request.presenter);
      if (
        c.evidence.kind !== 'product' ||
        !same(c.order.buyer, request.presenter) ||
        !same(c.evidence.batchId, request.productBatchId)
      )
        return fail('BATCH_PRESENTATION_INVALID', 'The proof is not authorized by this order.');
      presenterActive = Boolean(
        await this.d.gateway().read('stakeholders', 'isAuthorized', [request.presenter, 5]),
      );
      evidenceClaims = c.evidence.claims;
      evidenceToken = c.evidence.token;
      evidenceValid = Boolean(c.evidence.valid);
      evidenceExpiresAt = Number(c.evidence.batch.expiresAt);
      orderActive = Boolean(c.event) && !c.closed;
      batchStatus = Number(c.evidence.batch.status);
      transferable = Boolean(c.evidence.transferable);
    }
    if (request.ecosystemId !== this.d.ecosystemId())
      return fail('BATCH_PRESENTATION_INVALID', 'The proof belongs to another ecosystem.');

    let claims: ChainRecord | undefined;
    try {
      if (!presenterActive || !evidenceClaims || !evidenceValid) throw new Error();
      const { iss, vct, cnf, iat, exp, ...full } = evidenceClaims;
      const raw = await verifyBatchDisclosure(agent, proof.presentation, {
        claims: full as BatchCredentialClaims,
        issuerDid: iss,
        now: this.now(),
        fields: fields.map(productField),
      });
      if (proof.presentation.split('~')[0] !== evidenceToken.split('~')[0]) throw new Error();
      verifyWalletPresentation(proof, {
        ...domain,
        requestId: request.requestId,
        holder: request.presenter,
        verifier: request.verifier,
        purpose: request.purpose,
        challenge: request.challenge + ':' + outer.orderId.toLowerCase(),
        batchId: request.productBatchId,
        now: signedAt,
        expiresAt: Math.min(request.expiresAt, evidenceExpiresAt),
      });
      const mapped = productClaims(raw);
      claims = Object.fromEntries(
        fields.filter((f) => mapped[f] !== undefined).map((f) => [f, mapped[f]]),
      );
    } catch (e) {
      if ((e as { code?: string }).code === 'ISSUER_DID_UNAVAILABLE')
        return fail(
          'ISSUER_DID_UNAVAILABLE',
          'Issuer DID resolution is temporarily unavailable.',
          503,
        ); /* Invalid proofs remain invalid. */
    }
    const missing = request.requiredClaims.filter((f) => claims?.[f] === undefined);
    const checks = {
      signedClaimsValid: !!claims,
      credentialCurrent: true,
      matchesRegisteredCopy: !!claims,
      credentialValid: evidenceValid,
      orderActive,
      disclosureMatchesRequest: !!claims && !missing.length,
    };
    return {
      model: 'batch-v1' as const,
      verified: Object.values(checks).every(Boolean),
      checks,
      claims,
      productState: {
        productStatus: ['NONE', 'ACTIVE', 'SUSPENDED', 'RECALLED'][batchStatus],
        productTransferable: transferable,
      },
    };
  }
}
