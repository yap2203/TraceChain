import { createHash, randomBytes } from 'node:crypto';

import { CompanyRole } from '@tracechain/shared';
import {
  createOrGetManufacturerIssuerDid,
  findManufacturerIssuerDid,
  issueProductSdJwt,
  verifyIssuedProductSdJwt,
  type DisclosedProductClaims,
} from '@tracechain/ssi';
import { decodeBytes32String, getAddress, hexlify, id } from 'ethers';

import { assertAuthorizationAvailable, type AuthService } from '../auth/auth.service.js';
import type { ProductCredentialReader } from '../orders/orders.service.js';
import type { ProductionFlowRepository } from '../production-flow/production-flow.repository.js';
import type { CredentialContentStore } from '../ssi/encrypted-credential.store.js';
import type { TraceChainAgentProvider } from '../ssi/ssi.service.js';
import {
  isDeadProductOrder,
  PRODUCT_CREDENTIAL_TYPE,
  type ChainProductCredential,
  type ChainProductOrder,
  type ProductCredentialGateway,
} from './product-credential.gateway.js';
import type {
  ProductCredentialRecord,
  ProductCredentialRepository,
  ProductCredentialStatus,
} from './product-credential.repository.js';

export class ProductCredentialError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}

interface Dependencies {
  agentProvider: TraceChainAgentProvider;
  authService: Pick<AuthService, 'getSession'>;
  contentStore: CredentialContentStore;
  ecosystemId: () => string;
  gateway: () => ProductCredentialGateway;
  products: Pick<ProductionFlowRepository, 'findPrivate'>;
  repository: ProductCredentialRepository;
  clock?: () => Date;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const sha256 = (value: string) => `0x${createHash('sha256').update(value).digest('hex')}`;
/** CredentialRegistry.CredentialStatus: 1 Active, 2 Suspended, 3 Revoked. */
const chainStatus = (status: number): ProductCredentialStatus =>
  status === 3 ? 'REVOKED' : status === 2 ? 'SUSPENDED' : 'REGISTERED';
const logDegraded = (message: string, error: unknown) =>
  console.warn(message, { name: (error as Error)?.name, code: (error as { code?: string })?.code });

export class ProductCredentialService implements ProductCredentialReader {
  private readonly pending = new Map<string, Promise<unknown>>();

  constructor(private readonly dependencies: Dependencies) {}

  async prepare(sessionId: string | undefined, orderId: string) {
    const { gateway, order, actor } = await this.requireManufacturer(sessionId, orderId);
    return this.serial(`order:${orderId.toLowerCase()}`, async () => {
      if (!(await gateway.canIssue(actor)))
        throw new ProductCredentialError(
          'PRODUCT_CREDENTIAL_PERMISSION_REQUIRED',
          'An active Manufacturer with the Product Credential permission is required.',
          403,
        );
      const key = this.key(orderId);
      let record = (await this.dependencies.repository.list())[key];
      let registered = record && (await gateway.credential(record.credentialId));
      const holder = record && (await gateway.hashHolder(record.credentialHash));
      // Our registration can be mined between the two reads: look at the ID again.
      if (record && !registered && holder && same(holder, record.credentialId))
        registered = await gateway.credential(record.credentialId);
      const ours = !!(record && registered && this.isOurs(registered, record, order.order));
      if (record && registered && ours) {
        const state = chainStatus(registered.status);
        await this.observe(key, record, state);
        // Revocation is final on chain, so a live order gets a replacement below.
        if (state !== 'REVOKED' || isDeadProductOrder(order, this.now()))
          return { state, credentialId: record.credentialId };
        // Only the current ID matters: earlier ones were already revoked, which is final.
        if (await gateway.administratorRevoked(record.credentialId))
          throw new ProductCredentialError(
            'PRODUCT_CREDENTIAL_REVOKED_BY_ADMINISTRATOR',
            'The administrator revoked this Product Credential, so it cannot be replaced.',
          );
      }

      if (order.decision !== 1)
        throw new ProductCredentialError(
          'ORDER_NOT_APPROVED',
          'Approve this order and wait for the approval to be confirmed first.',
        );
      if (isDeadProductOrder(order, this.now()))
        throw new ProductCredentialError('ORDER_DEAD', 'This order is cancelled or expired.');
      const [activeBuyer, transferable] = await Promise.all([
        gateway.isActiveRetailer(order.order.buyer),
        gateway.isTransferable(order.batchId),
      ]);
      if (!activeBuyer)
        throw new ProductCredentialError(
          'BUYER_NOT_ACTIVE',
          'The buyer is not an active Retailer.',
        );
      if (!transferable)
        throw new ProductCredentialError(
          'PRODUCT_NOT_TRANSFERABLE',
          'This product batch is suspended, recalled, expired or has an invalid ingredient source.',
        );

      if (!record) {
        record = await this.issue(orderId, order);
        await this.dependencies.repository.create(key, record);
      } else {
        if (
          !same(record.issuerWallet, order.order.seller) ||
          !same(record.holderWallet, order.order.buyer) ||
          !same(record.productBatchId, order.batchId)
        )
          throw new ProductCredentialError(
            'PRODUCT_CREDENTIAL_CONFLICT',
            'The saved credential does not match this order.',
          );
        if (ours) {
          const fresh = {
            ...(await this.issue(orderId, order)),
            // One collision replacement per order, across revocations.
            replacedCredentialId: record.replacedCredentialId,
            revokedCredentialIds: [...(record.revokedCredentialIds ?? []), record.credentialId],
          };
          await this.dependencies.repository.update(key, record.credentialId, fresh);
          record = fresh;
        }
        // The ID is held by a record that is not ours, or another ID holds the hash.
        else if (registered || (holder && !same(holder, record.credentialId))) {
          if (record.replacedCredentialId)
            throw new ProductCredentialError(
              'CREDENTIAL_ID_CONFLICT',
              'A replacement credential ID was also taken. Ask the API operator to investigate.',
            );
          const fresh = {
            ...(await this.issue(orderId, order)),
            replacedCredentialId: record.credentialId,
            revokedCredentialIds: record.revokedCredentialIds,
          };
          await this.dependencies.repository.update(key, record.credentialId, fresh);
          record = fresh;
        } else await this.observe(key, record, 'PENDING');
      }
      if (record.expiresAt <= this.now())
        throw new ProductCredentialError('PRODUCT_EXPIRED', 'This product batch has expired.');
      const prepared = record;
      return {
        state: 'REGISTRATION_REQUIRED' as const,
        credentialId: prepared.credentialId,
        transaction: await this.simulated(() => gateway.prepareRegistration(actor, prepared)),
      };
    });
  }

  async prepareRevocation(sessionId: string | undefined, orderId: string) {
    const { gateway, order, actor } = await this.requireManufacturer(sessionId, orderId);
    if (!isDeadProductOrder(order, this.now()))
      throw new ProductCredentialError(
        'ORDER_STILL_ACTIVE',
        'Only a cancelled, rejected or expired order releases its credential for revocation.',
      );
    const key = this.key(orderId);
    const record = (await this.dependencies.repository.list())[key];
    const registered = record && (await gateway.credential(record.credentialId));
    if (!record || !registered || !this.isOurs(registered, record, order.order))
      throw new ProductCredentialError(
        'PRODUCT_CREDENTIAL_NOT_REGISTERED',
        'There is no registered credential to revoke.',
      );
    if (chainStatus(registered.status) === 'REVOKED') {
      await this.observe(key, record, 'REVOKED');
      return { state: 'REVOKED' as const, credentialId: record.credentialId };
    }
    if (await this.suspendedByAdministrator(gateway, record.credentialId, registered.status))
      throw new ProductCredentialError(
        'PRODUCT_CREDENTIAL_ADMINISTRATOR_SUSPENDED',
        'The administrator suspended this credential, so only the administrator can revoke it.',
      );
    return {
      state: 'REVOCATION_REQUIRED' as const,
      credentialId: record.credentialId,
      transaction: await this.simulated(() =>
        gateway.prepareRevocation(actor, record.credentialId),
      ),
    };
  }

  /** Full verification for the issuing Manufacturer and the holding Retailer only. */
  async detail(sessionId: string | undefined, orderId: string) {
    const { gateway, order, actor } = await this.participant(sessionId, orderId);
    const key = this.key(orderId);
    const [supported, records, productState] = await Promise.all([
      gateway.supported(),
      this.dependencies.repository.list(),
      gateway.productState(order.batchId),
    ]);
    const record = records[key];
    const orderDead = isDeadProductOrder(order, this.now());
    const chain = supported && record ? await gateway.credential(record.credentialId) : undefined;
    const ours = chain && record && this.isOurs(chain, record, order.order) ? chain : undefined;
    let status: ProductCredentialStatus | 'NOT_ISSUED' = record?.status ?? 'NOT_ISSUED';
    if (record && supported) {
      status = ours ? chainStatus(ours.status) : 'PENDING';
      await this.observe(key, record, status);
    }
    // Button flags only: a failed read hides the button, and prepare still fails closed.
    let replaceable = false;
    let revocable = orderDead && (status === 'REGISTERED' || status === 'SUSPENDED');
    try {
      if (record && status === 'REVOKED' && !orderDead)
        replaceable = !(await gateway.administratorRevoked(record.credentialId));
      if (record && ours && revocable)
        revocable = !(await this.suspendedByAdministrator(
          gateway,
          record.credentialId,
          ours.status,
        ));
    } catch (error) {
      logDegraded('Product credential administrator state could not be read', error);
      revocable = false;
    }
    const base = {
      orderId,
      supported,
      status,
      credentialId: record?.credentialId,
      orderDead,
      revocationRequired: revocable,
      ...productState,
      // Offers the button only; prepare enforces every precondition.
      replacementAvailable:
        replaceable && order.decision === 1 && productState.productTransferable === true,
    };
    if (!record || !ours) return { ...base, verification: null };

    const sdJwt = await this.storedSdJwt(record);
    const ecosystemId = this.ecosystemId();
    const agent = await this.agent();
    const issuerDid = await findManufacturerIssuerDid(agent, order.order.seller);
    let claims: DisclosedProductClaims | undefined;
    if (issuerDid && issuerDid === record.issuerDid)
      claims = await verifyIssuedProductSdJwt(agent, sdJwt, {
        issuerDid,
        ecosystemId,
        orderId,
        productBatchId: order.batchId,
        holderWallet: order.order.buyer,
        now: this.now(),
      }).catch(() => undefined);
    const checks = {
      hashMatches: same(sha256(sdJwt), ours.credentialHash),
      // isOurs already bound issuer, holder and type to the order.
      credentialValid: ours.valid,
      // Signature, trusted issuer DID, type, ecosystem, order, batch, holder and expiry.
      signedClaimsValid:
        !!claims &&
        same(claims.credentialId, record.credentialId) &&
        same(claims.manufacturerWallet, order.order.seller),
      orderActive: !orderDead,
    };
    return {
      ...base,
      verification: { verified: Object.values(checks).every(Boolean), checks },
      // The full SD-JWT lets its reader present it, so only the holder receives it.
      ...(same(actor, order.order.buyer) && claims && checks.hashMatches
        ? { credential: { sdJwt, claims } }
        : {}),
    };
  }

  supported() {
    return this.dependencies.gateway().supported();
  }

  /** Dispatch gate. Allowed on older deployments; RPC and record failures throw. */
  async dispatchState(orderId: string, order: { seller: string; buyer: string }) {
    const gateway = this.dependencies.gateway();
    if (!(await gateway.supported())) return 'ALLOWED' as const;
    const key = this.key(orderId);
    const record = (await this.dependencies.repository.list())[key];
    if (!record) return 'REQUIRED' as const;
    const chain = await gateway.credential(record.credentialId);
    if (!chain || !this.isOurs(chain, record, order)) return 'REQUIRED' as const;
    const status = chainStatus(chain.status);
    await this.observe(key, record, status);
    if (status === 'SUSPENDED') return status;
    return chain.valid ? ('ALLOWED' as const) : ('REQUIRED' as const);
  }

  /** Local records only, one file read for any number of orders. Display only. */
  async statuses(orderIds: string[]) {
    const found = new Map<string, ProductCredentialStatus>();
    try {
      const records = await this.dependencies.repository.list();
      for (const orderId of orderIds) {
        const record = records[this.key(orderId)];
        if (record) found.set(orderId, record.status);
      }
    } catch (error) {
      logDegraded('Product credential statuses could not be read', error);
    }
    return found;
  }

  private async suspendedByAdministrator(
    gateway: ProductCredentialGateway,
    credentialId: string,
    status: number,
  ) {
    return chainStatus(status) === 'SUSPENDED' && gateway.administratorSuspended(credentialId);
  }

  private async issue(orderId: string, value: ChainProductOrder): Promise<ProductCredentialRecord> {
    const { product, ingredientBatchIds } = await this.dependencies
      .gateway()
      .product(value.batchId);
    const issuerWallet = getAddress(value.order.seller);
    const holderWallet = getAddress(value.order.buyer);
    if (!same(product.manufacturer, issuerWallet))
      throw new ProductCredentialError(
        'PRODUCT_CREDENTIAL_CONFLICT',
        'The ordered batch belongs to another Manufacturer.',
      );
    const expiresAt = Number(product.expiresAt);
    if (expiresAt <= this.now())
      throw new ProductCredentialError('PRODUCT_EXPIRED', 'This product batch has expired.');
    const metadata = await this.productMetadata(value.batchId, product);
    const optional = (name: string): string | undefined => {
      const entry = metadata[name];
      return typeof entry === 'string' && entry.trim() ? entry : undefined;
    };
    const productName = optional('productName');
    if (!productName)
      throw new ProductCredentialError(
        'PRODUCT_METADATA_INCOMPLETE',
        'This product batch has no recorded product name, so no credential can be signed.',
      );
    const ecosystemId = this.ecosystemId();
    const agent = await this.agent();
    // Two orders of one Manufacturer must not race to create the same DID alias.
    const issuerDid = await this.serial(`issuer:${issuerWallet}`, () =>
      createOrGetManufacturerIssuerDid(agent, issuerWallet),
    );
    const credentialId = hexlify(randomBytes(32));
    const category = optional('category');
    const productionLocationName = optional('productionLocationName');
    const now = this.now();
    const sdJwt = await issueProductSdJwt(agent, {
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
      },
      holderWallet,
      issuerDid,
      issuedAt: now,
      expiresAt,
    });
    await verifyIssuedProductSdJwt(agent, sdJwt, {
      issuerDid,
      ecosystemId,
      orderId,
      productBatchId: value.batchId,
      holderWallet,
      now,
    });
    const stored = await this.dependencies.contentStore
      .encryptAndStore(
        JSON.stringify({ credentialFormat: 'SD_JWT_VC', sdJwt, version: 1 }),
        credentialId,
      )
      .catch(() => {
        throw new ProductCredentialError(
          'ENCRYPTED_STORAGE_UNAVAILABLE',
          'The encrypted Product Credential could not be stored. No transaction was prepared.',
          503,
        );
      });
    return {
      credentialId,
      credentialHash: sha256(sdJwt),
      encryptedCid: stored.cid,
      encryptedPayload: stored.payload,
      issuerDid,
      issuerWallet,
      holderWallet,
      productBatchId: value.batchId,
      expiresAt,
      status: 'PENDING',
    };
  }

  /** Signed claims come only from metadata that matches the on-chain hash and batch. */
  private async productMetadata(batchId: string, product: Record<string, any>) {
    try {
      const local = await this.dependencies.products.findPrivate('products', batchId);
      const serialized =
        local && same(local.contentHash, product.metadataHash)
          ? await this.dependencies.contentStore.decrypt(local.payload)
          : await this.dependencies.contentStore.retrieveAndDecrypt!(product.publicCid);
      if (!same(sha256(serialized), product.metadataHash)) throw new Error('Hash mismatch.');
      const metadata = JSON.parse(serialized) as Record<string, unknown>;
      if (!same(id(String(metadata.batchReference)), batchId)) throw new Error('Wrong batch.');
      return metadata;
    } catch {
      throw new ProductCredentialError(
        'PRODUCT_METADATA_UNAVAILABLE',
        'The product details could not be retrieved and checked.',
        503,
      );
    }
  }

  private async storedSdJwt(record: ProductCredentialRecord) {
    try {
      const { sdJwt } = JSON.parse(
        await this.dependencies.contentStore.decrypt(record.encryptedPayload),
      );
      if (typeof sdJwt !== 'string') throw new Error('Missing credential.');
      return sdJwt;
    } catch {
      throw new ProductCredentialError(
        'PRODUCT_CREDENTIAL_UNREADABLE',
        'The stored Product Credential could not be read.',
        503,
      );
    }
  }

  private async participant(sessionId: string | undefined, orderId: string) {
    const session = await this.dependencies.authService.getSession(sessionId, {
      includeCompanyIdentity: false,
    });
    assertAuthorizationAvailable(session);
    if (!session.authenticated || !session.authorizationReady || !session.address)
      throw new ProductCredentialError(
        'AUTHORIZATION_REQUIRED',
        'Sign in with an active authorized company wallet.',
        403,
      );
    const gateway = this.dependencies.gateway();
    await gateway.assertDeployment();
    const actor = getAddress(session.address);
    const raw = await gateway.order(orderId);
    const order =
      same(raw.seller, actor) || same(raw.buyer, actor)
        ? await gateway.productOrder(orderId, raw)
        : undefined;
    if (!order)
      throw new ProductCredentialError(
        'PRODUCT_CREDENTIAL_NOT_FOUND',
        'This product order is unavailable to your company.',
        404,
      );
    return { gateway, order, actor, role: session.role };
  }

  private async requireManufacturer(sessionId: string | undefined, orderId: string) {
    const value = await this.participant(sessionId, orderId);
    if (value.role !== CompanyRole.MANUFACTURER || !same(value.order.order.seller, value.actor))
      throw new ProductCredentialError(
        'MANUFACTURER_REQUIRED',
        'Only this order’s Manufacturer manages its credential.',
        403,
      );
    if (!(await value.gateway.supported()))
      throw new ProductCredentialError(
        'PRODUCT_CREDENTIAL_UPGRADE_REQUIRED',
        'Deploy the updated contract suite to issue Product Credentials.',
      );
    return value;
  }

  private isOurs(
    chain: ChainProductCredential,
    record: ProductCredentialRecord,
    order: { seller?: string; buyer?: string },
  ) {
    return (
      same(chain.credentialHash, record.credentialHash) &&
      same(chain.issuer, String(order.seller)) &&
      same(chain.subject, String(order.buyer)) &&
      chain.credentialType === PRODUCT_CREDENTIAL_TYPE
    );
  }

  /** Remembers the chain state for lists. A failed write never changes a decision. */
  private async observe(
    key: string,
    record: ProductCredentialRecord,
    status: ProductCredentialStatus,
  ) {
    if (record.status === status) return;
    try {
      await this.dependencies.repository.update(key, record.credentialId, { ...record, status });
    } catch (error) {
      logDegraded('Product credential status could not be saved', error);
    }
  }

  private key(orderId: string) {
    return `${this.dependencies.gateway().deployment}:${orderId.toLowerCase()}`;
  }

  private ecosystemId() {
    try {
      return this.dependencies.ecosystemId();
    } catch {
      throw new ProductCredentialError(
        'ECOSYSTEM_NOT_CONFIGURED',
        'Ask the API operator to configure TRACECHAIN_ECOSYSTEM_ID and TRACECHAIN_ECOSYSTEM_NAME.',
        503,
      );
    }
  }

  private async agent() {
    try {
      return await this.dependencies.agentProvider();
    } catch {
      throw new ProductCredentialError(
        'ISSUER_SERVICE_UNAVAILABLE',
        'The credential issuer service is not available.',
        503,
      );
    }
  }

  private async simulated<T>(prepare: () => Promise<T>) {
    try {
      return await prepare();
    } catch (error) {
      if ((error as { code?: string }).code !== 'CALL_EXCEPTION') throw error;
      throw new ProductCredentialError(
        'PRODUCT_CREDENTIAL_TRANSACTION_REJECTED',
        'The registry would reject this transaction. Refresh and check the Manufacturer permission.',
      );
    }
  }

  private now() {
    return Math.floor((this.dependencies.clock?.() ?? new Date()).getTime() / 1000);
  }

  // shortcut: serialises within one API process only, like the other JSON workflows.
  private async serial<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const next = (this.pending.get(key) ?? Promise.resolve())
      .catch(() => undefined)
      .then(operation);
    this.pending.set(key, next);
    try {
      return await next;
    } finally {
      if (this.pending.get(key) === next) this.pending.delete(key);
    }
  }
}
