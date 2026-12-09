import { createHash } from 'node:crypto';
import { ZeroHash, decodeBytes32String, id } from 'ethers';
import { CompanyRole } from '@tracechain/shared';
import type { ProductionFlowRepository } from '../production-flow/production-flow.repository.js';
import type { CredentialContentStore } from '../ssi/encrypted-credential.store.js';
import { CredentialRetrievalError } from '../ssi/encrypted-credential.store.js';
import type { OrdersGateway, ChainRecord } from './orders.gateway.js';
import type { PreparedTransaction } from '../blockchain/blockchain-gateway.service.js';
import { readProductAvailableAtLocation } from './product-inventory.js';
const same = (left?: string, right?: string) =>
  !!left && !!right && left.toLowerCase() === right.toLowerCase();
export class CustodyOfferError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 409,
  ) {
    super(message);
  }
}

export interface UnavailableCustodyOffer {
  offerId: string;
  code: string;
  reason: string;
}

const OFFER_LOOKUP_CONCURRENCY = 8;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]!);
    }
  });
  await Promise.all(runners);
  return results;
}
export interface CustodyOffer {
  offerId: string;
  operationId: string;
  chainId: number;
  ordersAddress: string;
  sender: string;
  distributor: string;
  kind: 1 | 2;
  batchId: string;
  metadataHash: string;
  quantity: string;
  unit: string;
  fromLocation: string;
  toLocation: string;
  expiresAt: number;
  createdAt: string;
  status:
    | 'REQUESTED'
    | 'ACCEPTED'
    | 'SCHEDULED'
    | 'REJECTED'
    | 'CANCELLED'
    | 'DISPATCHED'
    | 'RECEIVED'
    | 'EXPIRED';
  pickupAt?: number;
  /** Arranged by the Distributor with the pickup time. */
  vehicle?: string;
  /** Expected warehouse arrival, arranged by the Distributor with the pickup time. */
  expectedAt?: number;
  dispatchOperationId?: string;
  /** Read back from the chain; a prepared handoff time is never saved. */
  dispatchOccurredAt?: number;
  shipmentId?: string;
  needsShipmentLink?: boolean;
  /** Shipment ID the handoff will record, known once pickup is arranged, so the label can be
   * printed and attached before the goods leave. Not authoritative until dispatch confirms. */
  plannedShipmentId?: string;
  registrationBlockHash: string;
  reviewedAt?: string;
  reviewedBy?: string;
  pickupArrangedAt?: string;
  supplierCredentialId?: string;
  distributorCredentialId?: string;
}
interface Dependencies {
  batchReady?: (kind: 1 | 2, batchId: string, owner: string) => Promise<void>;
  gateway: OrdersGateway;
  repository: ProductionFlowRepository;
  store: CredentialContentStore;
  session: (sessionId?: string) => Promise<{ address: string; role?: string }>;
  prepare: (sessionId: string | undefined, input: any, signal?: AbortSignal) => Promise<any>;
  proofCheck: (sessionId: string | undefined, offer: CustodyOffer) => Promise<void>;
}
/** Starts `run` now; the returned thunk replays its result or error only when awaited, so a rejection is never unhandled or surfaced early. */
function deferred<T>(run: () => Promise<T>): () => Promise<T> {
  const settled = (async () => run())().then(
    (value: T) => ({ value }) as const,
    (error: unknown) => ({ error }) as const,
  );
  return async () => {
    const outcome = await settled;
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  };
}

export class CustodyOffers {
  private locks = new Set<string>();
  constructor(private dependencies: Dependencies) {}
  private isOnChain() {
    return Boolean(this.dependencies.gateway.hasContract?.('custodyOffers'));
  }
  private async registration(
    kind: 1 | 2,
    batchId: string,
    shared?: Map<1 | 2, Promise<ChainRecord[]>>,
  ) {
    let events = shared?.get(kind);
    if (!events) {
      events = this.dependencies.gateway.events(
        kind === 1 ? 'ingredients' : 'products',
        kind === 1 ? 'IngredientBatchRegistered' : 'ProductCreated',
      );
      shared?.set(kind, events);
    }
    return (await events).find((event) => same(event.batchId ?? event.productBatchId, batchId))
      ?.blockHash as string | undefined;
  }
  private async exclusive<T>(key: string, action: () => Promise<T>) {
    if (this.locks.has(key))
      throw new CustodyOfferError(
        'OFFER_BUSY',
        'This custody request is being updated. Refresh before retrying.',
      );
    this.locks.add(key);
    try {
      return await action();
    } finally {
      this.locks.delete(key);
    }
  }
  private async save(offer: CustodyOffer) {
    const serialized = JSON.stringify(offer),
      contentHash = `0x${createHash('sha256').update(serialized).digest('hex')}`;
    const encrypted = await this.dependencies.store.encryptAndStore(serialized, offer.offerId);
    await this.dependencies.repository.savePrivate('transfers', {
      id: offer.offerId,
      owner: offer.sender,
      recordType: 'custody-offer',
      participants: [offer.sender, offer.distributor],
      contentHash,
      cid: encrypted.cid,
      ...(this.dependencies.store.retrieveAndDecrypt ? {} : { payload: encrypted.payload }),
    });
  }
  async lookup(
    offerId: string,
    actor?: string,
    registrations?: Map<1 | 2, Promise<ChainRecord[]>>,
  ): Promise<CustodyOffer | undefined> {
    const { repository, store, gateway } = this.dependencies;
    let serialized: string;
    let chainStatus: CustodyOffer['status'] | undefined;
    let chainOffer: ChainRecord | undefined;
    if (this.isOnChain()) {
      const onChainOffer = await gateway.read('custodyOffers', 'getOffer', [offerId]);
      if (!onChainOffer) return undefined;
      chainOffer = onChainOffer;
      const statusCode = Number(onChainOffer.status ?? 0);
      if (statusCode === 0) return undefined;
      if (actor && !same(onChainOffer.sender, actor) && !same(onChainOffer.distributor, actor))
        return undefined;
      const statusMap: Record<number, CustodyOffer['status']> = {
        1: 'REQUESTED',
        2: 'ACCEPTED',
        3: 'SCHEDULED',
        4: 'REJECTED',
        5: 'CANCELLED',
        6: 'DISPATCHED',
      };
      chainStatus = statusMap[statusCode];
      if (!chainStatus) return undefined;
      if (store.retrieveAndDecrypt) {
        try {
          serialized = await store.retrieveAndDecrypt(String(onChainOffer.encryptedCid));
        } catch (error) {
          throw new CustodyOfferError(
            'OFFER_UNAVAILABLE',
            error instanceof CredentialRetrievalError
              ? error.message
              : 'Custody request data is temporarily unavailable.',
            503,
          );
        }
      } else {
        throw new CustodyOfferError(
          'OFFER_STORAGE_UNAVAILABLE',
          'Custody request decryption store is unavailable.',
          503,
        );
      }
      if (
        !same(
          onChainOffer.detailsHash,
          `0x${createHash('sha256').update(serialized).digest('hex')}`,
        )
      )
        throw new CustodyOfferError(
          'OFFER_UNAVAILABLE',
          'Custody request data failed its integrity check.',
          503,
        );
    } else {
      const record = await repository.findPrivate('transfers', offerId);
      if (
        !record ||
        record.recordType !== 'custody-offer' ||
        (actor && !record.participants?.some((wallet) => same(wallet, actor)))
      )
        return undefined;
      try {
        serialized = record.payload
          ? await store.decrypt(record.payload)
          : await store.retrieveAndDecrypt!(record.cid);
      } catch (error) {
        throw new CustodyOfferError(
          'OFFER_UNAVAILABLE',
          error instanceof CredentialRetrievalError
            ? error.message
            : 'Custody request data could not be decrypted or decoded.',
          503,
        );
      }
      if (!same(record.contentHash, `0x${createHash('sha256').update(serialized).digest('hex')}`))
        throw new CustodyOfferError(
          'OFFER_UNAVAILABLE',
          'Custody request data failed its integrity check.',
          503,
        );
      if (!same(record.owner, (JSON.parse(serialized) as CustodyOffer).sender)) return undefined;
      if (
        !record.participants?.some((wallet) =>
          same(wallet, (JSON.parse(serialized) as CustodyOffer).distributor),
        )
      )
        return undefined;
    }
    const drop = (reason: string) => {
      if (process.env.NODE_ENV !== 'test')
        console.warn(`[CustodyOffers] Excluding offer ${offerId}: ${reason}`);
      return undefined;
    };
    const offer = JSON.parse(serialized) as CustodyOffer;
    const onChainLinked = Boolean(chainOffer?.shipmentId && !same(chainOffer.shipmentId, ZeroHash));
    if (chainOffer && chainStatus) {
      if (
        !same(offer.offerId, offerId) ||
        !same(chainOffer.sender, offer.sender) ||
        !same(chainOffer.distributor, offer.distributor) ||
        Number(chainOffer.kind) !== offer.kind ||
        !same(String(chainOffer.batchId), offer.batchId) ||
        String(chainOffer.quantity) !== String(offer.quantity) ||
        !same(String(chainOffer.fromLocation), offer.fromLocation) ||
        !same(String(chainOffer.toLocation), offer.toLocation) ||
        Number(chainOffer.expiresAt) !== Number(offer.expiresAt) ||
        offer.chainId !== gateway.chainId ||
        !same(offer.ordersAddress, gateway.address)
      )
        throw new CustodyOfferError(
          'OFFER_UNAVAILABLE',
          'Custody request data conflicts with on-chain offer terms.',
          503,
        );
      offer.status = chainStatus;
      offer.expiresAt = Number(chainOffer.expiresAt);
      if (Number(chainOffer.pickupAt) > 0) offer.pickupAt = Number(chainOffer.pickupAt);
      if (Number(chainOffer.expectedAt) > 0) offer.expectedAt = Number(chainOffer.expectedAt);
      if (chainOffer.shipmentId && !same(chainOffer.shipmentId, ZeroHash)) {
        offer.shipmentId = String(chainOffer.shipmentId);
      }
    } else if (
      !same(offer.offerId, offerId) ||
      offer.chainId !== gateway.chainId ||
      !same(offer.ordersAddress, gateway.address)
    )
      return drop('offer_context_mismatch');
    // A stale offer (reset chain, missing batch) is dropped here, before reads that would throw.
    const registrationBlockHash = await this.registration(offer.kind, offer.batchId, registrations);
    if (!registrationBlockHash || !same(registrationBlockHash, offer.registrationBlockHash))
      return drop(
        registrationBlockHash ? 'registration_block_mismatch' : 'registration_event_missing',
      );
    const [batch, fromOwner, toOwner] = await Promise.all([
      gateway.read(
        offer.kind === 1 ? 'ingredients' : 'products',
        offer.kind === 1 ? 'getBatch' : 'getProduct',
        [offer.batchId],
      ),
      gateway.read('orders', 'locationOwner', [offer.fromLocation]),
      gateway.read('orders', 'locationOwner', [offer.toLocation]),
    ]);
    if (
      !same(offer.kind === 1 ? batch.supplier : batch.manufacturer, offer.sender) ||
      !same(batch.metadataHash, offer.metadataHash)
    )
      return drop('batch_metadata_mismatch');
    if (!same(fromOwner, offer.sender) || !same(toOwner, offer.distributor))
      return drop('location_owner_mismatch');
    // Nothing is saved before the handoff is on chain, so only the chain says whether it happened.
    // Older records may hold a prepared ID and time that were never confirmed.
    const opId = offer.dispatchOperationId ?? offer.operationId;
    const candidates =
      offer.status === 'REJECTED' || offer.status === 'CANCELLED'
        ? []
        : offer.shipmentId
          ? [offer.shipmentId]
          : offer.status === 'SCHEDULED'
            ? this.shipmentIdCandidates(offer.sender, opId, offer.ordersAddress)
            : [];
    delete offer.shipmentId;
    delete offer.dispatchOccurredAt;
    // getTransfer reverts for unknown IDs; only a creation event makes it readable.
    const transferEvents =
      candidates.length && offer.kind === 2
        ? await gateway.events('custody', 'TransferCreated')
        : undefined;
    for (const candidate of candidates) {
      const recorded =
        offer.kind !== 2 ||
        (transferEvents ?? []).some((event) => same(event.transferId, candidate));
      if (!recorded) continue;
      const shipment = await gateway.read(
        offer.kind === 1 ? 'delivery' : 'custody',
        offer.kind === 1 ? 'getRoadShipment' : 'getTransfer',
        [candidate],
      );
      if (
        same(shipment.sender, offer.sender) &&
        same(shipment.recipient, offer.distributor) &&
        same(shipment.batchId ?? shipment.productBatchId, offer.batchId) &&
        String(shipment.quantity) === offer.quantity
      ) {
        const from =
          offer.kind === 1
            ? shipment.fromLocation
            : await gateway.read('custody', 'dispatchLocation', [candidate]);
        const to =
          offer.kind === 1
            ? shipment.toLocation
            : await gateway.read('custody', 'receivingLocation', [candidate]);
        if (!same(from, offer.fromLocation) || !same(to, offer.toLocation))
          return drop('shipment_route_mismatch');
        offer.shipmentId = candidate;
        // A product transfer's dispatchedAt is the mined time; the reported handoff is separate.
        offer.dispatchOccurredAt = Number(
          offer.kind === 1
            ? shipment.dispatchedAt
            : await gateway.read('custody', 'reportedDispatchAt', [candidate]),
        );
        offer.status =
          Number(shipment.status) === (offer.kind === 1 ? 3 : 2) ? 'RECEIVED' : 'DISPATCHED';
        break;
      } else if (Number(shipment.status) > 0)
        throw new CustodyOfferError(
          'OFFER_UNAVAILABLE',
          'The recorded shipment does not match this custody request.',
          503,
        );
    }
    if (
      !['DISPATCHED', 'RECEIVED', 'REJECTED', 'CANCELLED'].includes(offer.status) &&
      offer.expiresAt <= Date.now() / 1000
    )
      offer.status = 'EXPIRED';
    if (offer.status === 'SCHEDULED' && !offer.shipmentId)
      offer.plannedShipmentId = this.shipmentIdFor(offer.sender, opId);
    else delete offer.plannedShipmentId;
    if (this.isOnChain() && offer.shipmentId && !onChainLinked) offer.needsShipmentLink = true;
    else delete offer.needsShipmentLink;
    return offer;
  }
  async list(sessionId?: string, options?: { page?: number; pageSize?: number }) {
    const session = await this.dependencies.session(sessionId);
    const registrations = new Map<1 | 2, Promise<ChainRecord[]>>();
    const unavailableOffers: UnavailableCustodyOffer[] = [];
    const safeLookup = async (offerId: string) => {
      try {
        return await this.lookup(offerId, session.address, registrations);
      } catch (error) {
        const isOfferDataError =
          error instanceof CredentialRetrievalError ||
          error instanceof SyntaxError ||
          (error instanceof CustodyOfferError &&
            (error.code === 'OFFER_UNAVAILABLE' || error.code === 'OFFER_STORAGE_UNAVAILABLE'));
        if (!isOfferDataError) throw error;
        unavailableOffers.push({
          offerId,
          code: error instanceof CustodyOfferError ? error.code : 'OFFER_UNAVAILABLE',
          reason:
            error instanceof CustodyOfferError
              ? error.message
              : 'Custody request data is temporarily unavailable.',
        });
        return undefined;
      }
    };
    if (this.isOnChain()) {
      let created: ChainRecord[];
      try {
        created = await this.dependencies.gateway.events('custodyOffers', 'CustodyOfferCreated');
      } catch (error) {
        if (error instanceof Error && /not deployed/i.test(error.message)) {
          throw new CustodyOfferError(
            'CUSTODY_OFFER_REGISTRY_NOT_DEPLOYED',
            'The configured CustodyOfferRegistry contract is not deployed on this network. Deploy it or clear CUSTODY_OFFER_REGISTRY_ADDRESS.',
            503,
          );
        }
        throw error;
      }
      const allOfferIds = [
        ...new Set(
          created
            .filter(
              (event) =>
                same(event.sender, session.address) || same(event.distributor, session.address),
            )
            .map((event) => String(event.offerId)),
        ),
      ];
      const paginated = options?.page !== undefined || options?.pageSize !== undefined;
      const pageSize = Math.min(100, Math.max(1, options?.pageSize ?? 25));
      const page = Math.min(
        Math.max(1, options?.page ?? 1),
        Math.max(1, Math.ceil(allOfferIds.length / pageSize)),
      );
      const offerIds = paginated
        ? [...allOfferIds].reverse().slice((page - 1) * pageSize, page * pageSize)
        : allOfferIds;
      const rows = (
        await mapWithConcurrency(offerIds, OFFER_LOOKUP_CONCURRENCY, safeLookup)
      ).filter((offer): offer is CustodyOffer => offer !== undefined);
      return {
        offers: rows.sort((left, right) => right.createdAt.localeCompare(left.createdAt)),
        unavailableOffers,
        ...(paginated ? { pagination: { page, pageSize, total: allOfferIds.length } } : {}),
      };
    }
    if (!this.dependencies.repository.listPrivate)
      throw new CustodyOfferError(
        'OFFER_STORAGE_UNAVAILABLE',
        'Custody request storage is unavailable.',
        503,
      );
    const allRecords = (await this.dependencies.repository.listPrivate('transfers')).filter(
      (record) =>
        record.recordType === 'custody-offer' &&
        record.participants?.some((wallet) => same(wallet, session.address)),
    );
    const paginated = options?.page !== undefined || options?.pageSize !== undefined;
    const pageSize = Math.min(100, Math.max(1, options?.pageSize ?? 25));
    const page = Math.min(
      Math.max(1, options?.page ?? 1),
      Math.max(1, Math.ceil(allRecords.length / pageSize)),
    );
    const records = paginated
      ? [...allRecords].reverse().slice((page - 1) * pageSize, page * pageSize)
      : allRecords;
    // Offers are independent; their chain reads batch through multicall when issued together.
    // Share event decoding only for this authenticated list. Actions/details still read afresh.
    const rows = (
      await mapWithConcurrency(
        records.map((record) => record.id),
        OFFER_LOOKUP_CONCURRENCY,
        safeLookup,
      )
    ).filter((offer): offer is CustodyOffer => offer !== undefined);
    return {
      offers: rows.sort((left, right) => right.createdAt.localeCompare(left.createdAt)),
      unavailableOffers,
      ...(paginated ? { pagination: { page, pageSize, total: allRecords.length } } : {}),
    };
  }
  /** Same derivation as the logistics dispatch (orders.service), so a printed label matches. */
  private shipmentIdFor(
    sender: string,
    operationId: string,
    ordersAddress = this.dependencies.gateway.address,
  ) {
    const { chainId } = this.dependencies.gateway;
    return id(`logistics:${chainId}:${ordersAddress}:${sender.toLowerCase()}:${operationId}`);
  }
  /** Checks current gateway address plus saved/lowercase variants so env casing changes still link. */
  private shipmentIdCandidates(sender: string, operationId: string, savedOrdersAddress?: string) {
    const addresses = [
      this.dependencies.gateway.address,
      ...(savedOrdersAddress ? [savedOrdersAddress] : []),
      this.dependencies.gateway.address.toLowerCase(),
    ];
    return [...new Set(addresses)].map((address) =>
      this.shipmentIdFor(sender, operationId, address),
    );
  }

  async get(sessionId: string | undefined, offerId: string) {
    const session = await this.dependencies.session(sessionId);
    const offer = await this.lookup(offerId, session.address);
    if (!offer)
      throw new CustodyOfferError(
        'OFFER_NOT_FOUND',
        'This custody request is not available to your company.',
        404,
      );
    return offer;
  }
  private async optionalCredentialRead(method: string, args: unknown[]) {
    try {
      return await this.dependencies.gateway.read('credentials', method, args);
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
  private async prepareOfferTransaction(actor: string, method: string, args: unknown[]) {
    try {
      return await this.dependencies.gateway.prepare(actor, 'custodyOffers', method, args);
    } catch (error) {
      const failure = error as {
        code?: unknown;
        data?: unknown;
        revert?: { name?: unknown };
      };
      if (failure?.code !== 'CALL_EXCEPTION') throw error;
      const revertName = typeof failure.revert?.name === 'string' ? failure.revert.name : undefined;
      if (revertName === 'Unauthorized') {
        throw new CustodyOfferError(
          'OFFER_UNAUTHORIZED',
          'Your wallet does not have on-chain permission for this custody offer.',
          403,
        );
      }
      if (revertName === 'AlreadyExists') {
        throw new CustodyOfferError(
          'OFFER_ALREADY_EXISTS',
          'This custody offer already exists on chain.',
          409,
        );
      }
      if (revertName === 'InvalidInput') {
        throw new CustodyOfferError(
          'INVALID_OFFER_INPUT',
          'The custody offer parameters are invalid.',
          400,
        );
      }
      if (revertName === 'InvalidState' || revertName === 'ShipmentMismatch') {
        throw new CustodyOfferError(
          'OFFER_STATE_CONFLICT',
          'This custody offer or batch is no longer in a valid state on chain.',
          409,
        );
      }
      if (!failure.data || failure.data === '0x') {
        throw new CustodyOfferError(
          'CUSTODY_OFFER_CONTRACT_MISMATCH',
          'The configured CustodyOfferRegistry contract could not simulate this offer. Check that CUSTODY_OFFER_REGISTRY_ADDRESS matches the current deployment.',
          503,
        );
      }
      throw error;
    }
  }
  async create(
    sessionId: string | undefined,
    input: {
      operationId: string;
      kind: 1 | 2;
      batchId: string;
      quantity: string;
      fromLocation: string;
      toLocation: string;
      distributor: string;
      expiresAt: number;
      supplierCredentialId?: string;
    },
  ) {
    const session = await this.dependencies.session(sessionId),
      { gateway } = this.dependencies;
    if (session.role !== (input.kind === 1 ? CompanyRole.SUPPLIER : CompanyRole.MANUFACTURER))
      throw new CustodyOfferError(
        'SENDER_ROLE_REQUIRED',
        'Only the owning Supplier or Manufacturer can offer its stock to custody.',
        403,
      );
    const offerId = id(
      `custody-offer:${gateway.chainId}:${gateway.address.toLowerCase()}:${session.address.toLowerCase()}:${input.operationId}`,
    );
    return this.exclusive(offerId, async () => {
      // Independent reads start together (and share a Multicall batch); results are consumed in the
      // original validation order so the first error, its code and status are unchanged.
      const batchRead = deferred(() =>
        gateway.read(
          input.kind === 1 ? 'ingredients' : 'products',
          input.kind === 1 ? 'getBatch' : 'getProduct',
          [input.batchId],
        ),
      );
      const batchCredentialRead = deferred(async () => {
        const { credentialId } = await batchRead();
        return typeof credentialId === 'string' && !same(credentialId, ZeroHash)
          ? this.optionalCredentialRead('isCredentialValid', [credentialId])
          : undefined;
      });
      const supplierCredentialRead =
        input.supplierCredentialId && !same(input.supplierCredentialId, ZeroHash)
          ? deferred(() =>
              this.optionalCredentialRead('isValidCompanyRoleCredential', [
                input.supplierCredentialId,
                session.address,
              ]),
            )
          : undefined;
      const authorizedRead = deferred(() =>
        gateway.read('stakeholders', 'isAuthorized', [input.distributor, 4]),
      );
      const warehouseRead = deferred(() =>
        gateway.read('delivery', 'warehouses', [input.toLocation]),
      );
      const fromOwnerRead = deferred(() =>
        gateway.read('orders', 'locationOwner', [input.fromLocation]),
      );
      const toOwnerRead = deferred(() =>
        gateway.read('orders', 'locationOwner', [input.toLocation]),
      );
      const productStockRead =
        input.kind === 2
          ? deferred(async () =>
              readProductAvailableAtLocation(
                gateway,
                input.batchId,
                session.address,
                input.fromLocation,
                await batchRead(),
              ),
            )
          : undefined;
      if (this.isOnChain()) {
        const existing = await gateway.read('custodyOffers', 'getOffer', [offerId]);
        if (Number(existing.status ?? 0) !== 0)
          throw new CustodyOfferError(
            'OFFER_EXISTS',
            'This request has already been created. Refresh to view it.',
          );
      } else if (await this.dependencies.repository.findPrivate('transfers', offerId))
        throw new CustodyOfferError(
          'OFFER_EXISTS',
          'This request has already been created. Refresh to view it.',
        );
      const batch = await batchRead();
      if (!same(input.kind === 1 ? batch.supplier : batch.manufacturer, session.address))
        throw new CustodyOfferError(
          'BATCH_NOT_FOUND',
          'Only your company’s stock can be offered.',
          404,
        );
      // Started only for the owner's own batch: it fetches and decrypts batch evidence from IPFS.
      const batchReadyRead = deferred(async () =>
        this.dependencies.batchReady?.(input.kind, input.batchId, session.address),
      );
      if (Number(batch.status) !== 1 || Number(batch.expiresAt) <= Date.now() / 1000)
        throw new CustodyOfferError(
          'SOURCE_UNAVAILABLE',
          'The source batch is not active and unexpired.',
        );
      if (input.kind === 1) {
        const credentialId =
          typeof batch.credentialId === 'string' ? batch.credentialId : undefined;
        if (!credentialId || same(credentialId, ZeroHash))
          throw new CustodyOfferError(
            'INGREDIENT_CREDENTIAL_INVALID',
            'This ingredient batch does not have a valid credential.',
          );
        const valid = await batchCredentialRead();
        if (valid === false)
          throw new CustodyOfferError(
            'INGREDIENT_CREDENTIAL_INVALID',
            'This ingredient batch credential is invalid, expired, or revoked.',
          );
      }
      let supplierCredentialId: string | undefined;
      if (supplierCredentialRead) {
        const valid = await supplierCredentialRead();
        if (valid === false)
          throw new CustodyOfferError(
            'INVALID_COMPANY_CREDENTIAL',
            'Only a valid Company Role credential issued to your wallet can be attached.',
            400,
          );
        if (valid !== undefined) supplierCredentialId = input.supplierCredentialId;
      }
      await batchReadyRead();
      if (
        !(await authorizedRead()) ||
        !same((await warehouseRead()).distributor, input.distributor)
      )
        throw new CustodyOfferError(
          'WAREHOUSE_UNAVAILABLE',
          'Choose an authorized Distributor warehouse.',
        );
      if (
        !same(await fromOwnerRead(), session.address) ||
        !same(await toOwnerRead(), input.distributor)
      )
        throw new CustodyOfferError(
          'LOCATION_NOT_OWNED',
          'The selected route does not belong to the sender and Distributor.',
          403,
        );
      const available =
        input.kind === 1 ? batch.availableQuantity : (await productStockRead!()).available;
      if (BigInt(input.quantity) > BigInt(available))
        throw new CustodyOfferError(
          'INSUFFICIENT_STOCK',
          'There is not enough available stock for this offer.',
        );
      if (input.expiresAt <= Date.now() / 1000 || input.expiresAt > Number(batch.expiresAt))
        throw new CustodyOfferError(
          'INVALID_DEADLINE',
          'Choose a future request deadline before the batch expires.',
          400,
        );
      const unit =
        typeof batch.unit === 'string' && batch.unit.startsWith('0x')
          ? decodeBytes32String(batch.unit)
          : String(batch.unit);
      const registrationBlockHash = await this.registration(input.kind, input.batchId);
      if (!registrationBlockHash)
        throw new CustodyOfferError(
          'REGISTRATION_UNAVAILABLE',
          'The source registration could not be checked. Refresh before creating the offer.',
          503,
        );
      const { supplierCredentialId: _ignoredCredentialId, ...offerInput } = input;
      const offer: CustodyOffer = {
        ...offerInput,
        offerId,
        chainId: gateway.chainId,
        ordersAddress: gateway.address,
        sender: session.address,
        metadataHash: batch.metadataHash,
        registrationBlockHash,
        unit,
        createdAt: new Date().toISOString(),
        status: 'REQUESTED',
        ...(supplierCredentialId ? { supplierCredentialId } : {}),
      };
      if (this.isOnChain()) {
        const serialized = JSON.stringify(offer);
        const contentHash = `0x${createHash('sha256').update(serialized).digest('hex')}`;
        const encrypted = await this.dependencies.store.encryptAndStore(serialized, offer.offerId);
        const transaction = await this.prepareOfferTransaction(session.address, 'createOffer', [
          offer.offerId,
          offer.kind,
          offer.batchId,
          offer.distributor,
          offer.quantity,
          offer.fromLocation,
          offer.toLocation,
          offer.expiresAt,
          contentHash,
          encrypted.cid,
        ]);
        return { offer, transaction };
      }
      await this.save(offer);
      return { offer };
    });
  }
  async act(
    sessionId: string | undefined,
    offerId: string,
    input: {
      action: 'accept' | 'reject' | 'schedule' | 'cancel';
      pickupAt?: number;
      vehicle?: string;
      expectedAt?: number;
      distributorCredentialId?: string;
    },
  ): Promise<{ offer: CustodyOffer; transaction?: PreparedTransaction }> {
    return this.exclusive(offerId, async () => {
      const session = await this.dependencies.session(sessionId),
        offer = await this.get(sessionId, offerId);
      if (
        !(await this.dependencies.gateway.read('stakeholders', 'isAuthorized', [
          offer.sender,
          offer.kind === 1 ? 2 : 3,
        ])) ||
        !(await this.dependencies.gateway.read('stakeholders', 'isAuthorized', [
          offer.distributor,
          4,
        ]))
      )
        throw new CustodyOfferError(
          'PARTICIPANT_UNAUTHORIZED',
          'The sender and Distributor must both remain authorized.',
        );
      if (input.action === 'cancel') {
        if (!same(offer.sender, session.address))
          throw new CustodyOfferError(
            'SENDER_REQUIRED',
            'Only the sending company can cancel this custody offer.',
            403,
          );
      } else if (
        session.role !== CompanyRole.DISTRIBUTOR ||
        !same(offer.distributor, session.address)
      )
        throw new CustodyOfferError(
          'DISTRIBUTOR_REQUIRED',
          'Only the assigned Distributor can review or schedule this offer.',
          403,
        );
      if (!['REQUESTED', 'ACCEPTED', 'SCHEDULED'].includes(offer.status) || offer.shipmentId)
        throw new CustodyOfferError(
          'OFFER_CLOSED',
          'This offer cannot be changed at its current stage.',
        );
      if (input.action !== 'reject' && input.action !== 'cancel')
        await this.dependencies.proofCheck(sessionId, offer);
      if (input.action === 'cancel') {
        offer.status = 'CANCELLED';
        offer.reviewedAt = new Date().toISOString();
        offer.reviewedBy = session.address;
      } else if (input.action === 'reject') {
        offer.status = 'REJECTED';
        offer.reviewedAt = new Date().toISOString();
        offer.reviewedBy = session.address;
      } else {
        if (input.action === 'accept' && offer.status !== 'REQUESTED')
          throw new CustodyOfferError(
            'OFFER_ALREADY_REVIEWED',
            'This offer has already been reviewed.',
          );
        // 'schedule' remains for offers accepted before acceptance carried the pickup time.
        if (input.action === 'schedule' && !['ACCEPTED', 'SCHEDULED'].includes(offer.status))
          throw new CustodyOfferError('ACCEPT_FIRST', 'Accept this offer before arranging pickup.');
        if (
          !input.pickupAt ||
          input.pickupAt <= Date.now() / 1000 ||
          input.pickupAt >= offer.expiresAt
        )
          throw new CustodyOfferError(
            'INVALID_PICKUP_TIME',
            'Choose a future pickup before the request expires.',
            400,
          );
        if (!input.vehicle)
          throw new CustodyOfferError(
            'PICKUP_VEHICLE_REQUIRED',
            'Enter the pickup vehicle registration.',
            400,
          );
        if (!input.expectedAt || input.expectedAt <= input.pickupAt)
          throw new CustodyOfferError(
            'INVALID_ARRIVAL_TIME',
            'Choose an expected warehouse arrival after the pickup time.',
            400,
          );
        if (input.distributorCredentialId && !same(input.distributorCredentialId, ZeroHash)) {
          const valid = await this.optionalCredentialRead('isValidCompanyRoleCredential', [
            input.distributorCredentialId,
            session.address,
          ]);
          if (valid === false)
            throw new CustodyOfferError(
              'INVALID_COMPANY_CREDENTIAL',
              'Only a valid Company Role credential issued to your wallet can be attached.',
              400,
            );
          if (valid !== undefined) offer.distributorCredentialId = input.distributorCredentialId;
        }
        offer.vehicle = input.vehicle;
        offer.expectedAt = input.expectedAt;
        if (input.action === 'accept') {
          offer.reviewedAt = new Date().toISOString();
          offer.reviewedBy = session.address;
        }
        offer.pickupAt = input.pickupAt;
        offer.pickupArrangedAt = new Date().toISOString();
        offer.status = 'SCHEDULED';
      }
      if (this.isOnChain()) {
        const serialized = JSON.stringify(offer);
        const contentHash = `0x${createHash('sha256').update(serialized).digest('hex')}`;
        const encrypted = await this.dependencies.store.encryptAndStore(serialized, offer.offerId);
        const method =
          input.action === 'cancel'
            ? 'cancelOffer'
            : input.action === 'reject'
              ? 'rejectOffer'
              : 'scheduleOffer';
        const args =
          method === 'scheduleOffer'
            ? [offerId, offer.pickupAt, offer.expectedAt, contentHash, encrypted.cid]
            : [offerId, contentHash, encrypted.cid];
        const transaction = await this.prepareOfferTransaction(session.address, method, args);
        return { offer, transaction };
      }
      await this.save(offer);
      return { offer };
    });
  }
  async prepareLinkShipment(sessionId: string | undefined, offerId: string, shipmentId?: string) {
    const session = await this.dependencies.session(sessionId);
    if (!this.isOnChain()) {
      return {
        offerId,
        ...(shipmentId ? { shipmentId } : {}),
        linked: true,
      };
    }
    const onChainOffer = await this.dependencies.gateway.read('custodyOffers', 'getOffer', [
      offerId,
    ]);
    if (!onChainOffer || Number(onChainOffer.status ?? 0) === 0) {
      throw new CustodyOfferError('OFFER_NOT_FOUND', 'This custody offer was not found.', 404);
    }
    if (
      !same(onChainOffer.sender, session.address) &&
      !same(onChainOffer.distributor, session.address)
    )
      throw new CustodyOfferError(
        'PARTICIPANT_UNAUTHORIZED',
        'Only an offer participant can link its shipment.',
        403,
      );
    const statusCode = Number(onChainOffer.status ?? 0);
    if (statusCode === 6 && onChainOffer.shipmentId && !same(onChainOffer.shipmentId, ZeroHash)) {
      return {
        offerId,
        shipmentId: String(onChainOffer.shipmentId),
        linked: true,
      };
    }
    if (statusCode !== 3 || (onChainOffer.shipmentId && !same(onChainOffer.shipmentId, ZeroHash))) {
      throw new CustodyOfferError('OFFER_CLOSED', 'This offer is not awaiting shipment linkage.');
    }
    const targetShipmentId = shipmentId ?? (await this.get(sessionId, offerId)).shipmentId;
    if (!targetShipmentId) {
      throw new CustodyOfferError(
        'SHIPMENT_NOT_FOUND',
        'Confirm physical handoff before linking the shipment to this offer.',
        409,
      );
    }
    const transaction = await this.prepareOfferTransaction(session.address, 'linkShipment', [
      offerId,
      targetShipmentId,
    ]);
    return {
      offerId,
      shipmentId: targetShipmentId,
      linked: false,
      transaction,
    };
  }
  async prepare(sessionId: string | undefined, offerId: string, signal?: AbortSignal) {
    return this.exclusive(offerId, async () => {
      const session = await this.dependencies.session(sessionId),
        offer = await this.get(sessionId, offerId);
      if (
        !(await this.dependencies.gateway.read('stakeholders', 'isAuthorized', [
          offer.sender,
          offer.kind === 1 ? 2 : 3,
        ])) ||
        !(await this.dependencies.gateway.read('stakeholders', 'isAuthorized', [
          offer.distributor,
          4,
        ]))
      )
        throw new CustodyOfferError(
          'PARTICIPANT_UNAUTHORIZED',
          'The sender and Distributor must both remain authorized.',
        );
      if (!same(offer.sender, session.address))
        throw new CustodyOfferError(
          'SENDER_REQUIRED',
          'Only the original sender confirms the physical handoff.',
          403,
        );
      if (offer.status !== 'SCHEDULED' || !offer.pickupAt)
        throw new CustodyOfferError(
          'PICKUP_NOT_ARRANGED',
          'The Distributor must accept and schedule pickup before handoff.',
        );
      await this.dependencies.proofCheck(sessionId, offer);
      // Only the Distributor arranges vehicle and arrival, with the pickup.
      await this.dependencies.batchReady?.(offer.kind, offer.batchId, offer.sender);
      const { vehicle, expectedAt } = offer;
      if (!vehicle || !expectedAt)
        throw new CustodyOfferError(
          'PICKUP_DETAILS_REQUIRED',
          'The Distributor must arrange the pickup vehicle and expected warehouse arrival first.',
          409,
        );
      // The handoff is recorded when the sender confirms it; only the chain keeps that time.
      const occurredAt = Math.floor(Date.now() / 1000);
      if (expectedAt <= occurredAt || expectedAt <= Date.now() / 1000)
        throw new CustodyOfferError(
          'ARRIVAL_TIME_PASSED',
          'The planned warehouse arrival has passed. Ask the Distributor to update the pickup arrangement.',
          409,
        );
      const operationId = offer.dispatchOperationId ?? offer.operationId;
      const input = {
        vehicle,
        occurredAt,
        expectedAt,
        operationId,
        action: offer.kind === 1 ? 'stock-dispatch' : 'product-dispatch',
        batchId: offer.batchId,
        quantity: offer.quantity,
        fromLocation: offer.fromLocation,
        toLocation: offer.toLocation,
        ...(offer.kind === 2 ? { recipient: offer.distributor } : {}),
      };
      const prepared = signal
        ? await this.dependencies.prepare(sessionId, input, signal)
        : await this.dependencies.prepare(sessionId, input);
      signal?.throwIfAborted();
      // Waiting can cross a session, offer or proof deadline. Recheck before returning calldata.
      const currentSession = await this.dependencies.session(sessionId);
      const current = await this.get(sessionId, offerId);
      if (
        !same(currentSession.address, session.address) ||
        current.status !== 'SCHEDULED' ||
        current.vehicle !== vehicle ||
        current.expectedAt !== expectedAt ||
        expectedAt <= Date.now() / 1000
      )
        throw new CustodyOfferError(
          'HANDOFF_CHANGED',
          'The offer or pickup arrangement changed while waiting. Refresh before retrying.',
          409,
        );
      await this.dependencies.proofCheck(sessionId, current);
      signal?.throwIfAborted();
      return { ...prepared, offerId };
    });
  }
}
