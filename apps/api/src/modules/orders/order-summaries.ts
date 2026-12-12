import { decodeBytes32String } from 'ethers';
import { DisplaySnapshots } from './display-snapshots.js';
import { extractLogIdentifiers, onEventIndexUpdate } from '../blockchain/contract-events.js';
import { CompanyRole, requestStatus } from '@tracechain/shared';
import type { OrdersGateway, ChainRecord } from './orders.gateway.js';
import type { StakeholderDirectory } from '../stakeholder-directory/stakeholder-directory.service.js';

export interface OrderListQuery {
  page: number;
  pageSize: number;
  direction: 'all' | 'sent' | 'received';
  search: string;
  status: string;
  sort: 'newest' | 'oldest' | 'deadline' | 'updated';
  /** `true` re-reads everything; `'sync'` catches the event index up and re-reads only what new events touched. */
  refresh?: boolean | 'sync';
}
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export { extractLogIdentifiers } from '../blockchain/contract-events.js';

/** Display-only snapshots. Never consulted by action preparation or authorization. */
export class OrderSummaryReader {
  private snapshots = new DisplaySnapshots<ChainRecord[]>();
  constructor(
    private gateway: OrdersGateway,
    private directory?: StakeholderDirectory,
    private describe?: (row: ChainRecord) => Promise<ChainRecord | undefined>,
  ) {
    onEventIndexUpdate((update) => {
      if (update.kind === 'reset') {
        this.invalidate();
        return;
      }
      if (update.kind !== 'scan' || update.logs.length === 0) return;
      const { words, addresses } = extractLogIdentifiers(update.logs);
      if (words.size === 0 && addresses.size === 0) {
        this.invalidate();
        return;
      }
      this.snapshots.invalidateWhere((key, rows) => {
        const actor = key.split(':')[2]?.toLowerCase();
        if (actor && addresses.has(actor)) return true;
        if (!rows) return false;
        return rows.some(
          (row) =>
            words.has(String(row.orderId ?? '').toLowerCase()) ||
            words.has(String(row.itemId ?? '').toLowerCase()) ||
            words.has(String(row.delivery?.shipmentId ?? '').toLowerCase()),
        );
      });
    });
  }

  applyOrderPatch(orderId: string, patch: (row: ChainRecord) => ChainRecord): number {
    let updated = 0;
    for (const key of this.snapshots.keys()) {
      const changed = this.snapshots.updateEntry(key, (rows) =>
        rows.map((row) => (same(row.orderId, orderId) ? patch(row) : row)),
      );
      if (changed) updated++;
    }
    return updated;
  }

  invalidate() {
    this.snapshots.invalidate();
  }
  async actions(actor: string, role: string, refresh: boolean | 'sync' = false) {
    const key = `${this.gateway.chainId}:${this.gateway.address.toLowerCase()}:${actor.toLowerCase()}:${role}`;
    return this.snapshots.get(
      key,
      () =>
        this.gateway.display
          ? this.gateway.display(() => this.read(actor, role, undefined, false), refresh)
          : this.read(actor, role, undefined, false),
      refresh !== false,
    );
  }
  private async optional(contract: string, method: string, args: unknown[] = []) {
    try {
      return await this.gateway.read(contract, method, args);
    } catch (cause) {
      const error = cause as { code?: string; data?: string; value?: string };
      if (
        (error.code === 'CALL_EXCEPTION' && error.data === '0x') ||
        (error.code === 'BAD_DATA' && error.value === '0x')
      )
        return undefined;
      throw cause;
    }
  }

  async list(actor: string, role: string, query: OrderListQuery) {
    // The reader belongs to exactly one gateway/deployment. Include role and wallet for privacy.
    const key = `${this.gateway.chainId}:${this.gateway.address.toLowerCase()}:${actor.toLowerCase()}:${role}`;
    const snapshot = await this.snapshots.get(
      key,
      () =>
        this.gateway.display
          ? this.gateway.display(() => this.read(actor, role, undefined, false), query.refresh)
          : this.read(actor, role, undefined, false),
      query.refresh !== undefined && query.refresh !== false,
    );
    let rows = snapshot.value
      .filter((row) =>
        query.direction === 'sent'
          ? same(row.buyer, actor)
          : query.direction === 'received'
            ? same(row.seller, actor)
            : true,
      )
      .map((row) => {
        const delivery = row.delivery;
        if (
          delivery &&
          ((Number(delivery.stage) === 1 &&
            Number(delivery.assignmentDeadline) <= Date.now() / 1000) ||
            ([1, 2, 3].includes(Number(delivery.stage)) &&
              (Number(row.expiresAt) <= Date.now() / 1000 || Number(row.status) === 3)))
        )
          return { ...row, delivery: { ...delivery, stage: '6' } };
        return row;
      });
    const counts = { all: rows.length, attention: 0, evidence: 0, approved: 0, closed: 0 };
    for (const row of rows) counts[requestStatus(row).group]++;
    const search = query.search.trim().toLowerCase();
    if (search) rows = await this.labelRows(rows);
    // Name/reference searching must cover the complete authorized set, not just this page.
    // Resolve optional display metadata only when it is needed for a search.
    if (search) await this.describeRows(rows);
    const filtered = rows
      .filter((row) => {
        const state = requestStatus(row);
        return (
          (query.status === 'all' || query.status === state.group || query.status === state.key) &&
          (!search ||
            [
              row.item.name,
              row.item.batchReference,
              row.buyerName,
              row.sellerName,
              row.orderId,
              row.requestedBatch,
            ].some((value) =>
              String(value ?? '')
                .toLowerCase()
                .includes(search),
            ))
        );
      })
      .sort((a, b) => {
        const time = (row: ChainRecord) =>
          Number(
            query.sort === 'deadline'
              ? row.expiresAt
              : query.sort === 'updated'
                ? row.updatedAt
                : row.requestedBlock,
          ) || 0;
        const difference =
          query.sort === 'oldest' || query.sort === 'deadline'
            ? time(a) - time(b)
            : time(b) - time(a);
        return difference || a.orderId.localeCompare(b.orderId);
      });
    const page = Math.min(query.page, Math.max(1, Math.ceil(filtered.length / query.pageSize)));
    const selected = filtered.slice((page - 1) * query.pageSize, page * query.pageSize);
    // Searching already described every row; otherwise only the page being shown needs it.
    if (!search) await this.describeRows(selected);
    const orders = search ? selected : await this.labelRows(selected);
    return {
      actor,
      role,
      chainId: this.gateway.chainId,
      ordersAddress: this.gateway.address,
      orders,
      catalogue: orders.map((row) => row.item),
      locations: [],
      shipments: [],
      pagination: { page, pageSize: query.pageSize, total: filtered.length, counts },
      readModel: snapshot.readModel,
    };
  }

  private described = new Map<string, ChainRecord>();
  /** Real name and batch reference, read from the batch; one read per item, four at a time. */
  private async describeRows(rows: ChainRecord[]) {
    if (!this.describe) return;
    let cursor = 0;
    const labels = new Map<string, Promise<ChainRecord | undefined>>();
    await Promise.all(
      Array.from({ length: Math.min(4, rows.length) }, async () => {
        while (cursor < rows.length) {
          const row = rows[cursor++];
          const key = `${row.itemId}:${row.requestedBatch ?? ''}:${row.proposedBatch ?? ''}`;
          const known = this.described.get(key);
          let label = labels.get(key);
          if (!label) {
            label = known ? Promise.resolve(known) : this.describe!(row);
            labels.set(key, label);
          }
          // A batch whose details cannot be read keeps its placeholder instead of failing the list.
          const summary = await label.catch(() => undefined);
          if (summary) {
            row.item = { ...row.item, ...summary };
            if (!known) {
              // Batch metadata is bound to its on-chain hash, so a read name never goes stale.
              this.described.set(key, summary);
              if (this.described.size > 500)
                this.described.delete(this.described.keys().next().value!);
            }
          }
        }
      }),
    );
  }
  private async labelRows(rows: ChainRecord[]): Promise<ChainRecord[]> {
    const identities =
      (await this.directory?.resolveMany([
        ...new Set(rows.flatMap((row) => [row.buyer, row.seller])),
      ])) ?? [];
    const name = (wallet: string) =>
      identities.find((identity) => same(identity.walletAddress, wallet))?.companyName;
    return rows.map((row) => ({
      ...row,
      buyerName: name(row.buyer),
      sellerName: name(row.seller),
    }));
  }
  async confirmed(actor: string, role: string, orderId: string, transactionHash?: string) {
    const indexed = (await this.gateway.events('orders', 'OrderRequested', [orderId])).find(
      (entry) =>
        same(entry.orderId, orderId) &&
        (!transactionHash || same(entry.transactionHash, transactionHash)),
    );
    // The event index lags the chain; a mined receipt already proves the request exists.
    const mined =
      indexed || !transactionHash
        ? undefined
        : await this.gateway.receiptEvent?.('orders', 'OrderRequested', transactionHash);
    const event = indexed ?? (mined && same(mined.orderId, orderId) ? mined : undefined);
    if (!event) return undefined;
    const rows = await this.read(actor, role, [event]);
    const row = rows.find((row) => same(row.orderId, orderId));
    return row ? { ...row, transactionHash: event.transactionHash } : undefined;
  }

  private async read(actor: string, role: string, exact?: ChainRecord[], labels = true) {
    const admin = role === CompanyRole.SYSTEM_ADMIN;
    const [events, listed, product, custodyPolicy] = await Promise.all([
      exact ?? this.gateway.events('orders', 'OrderRequested'),
      exact ? [] : this.gateway.events('orders', 'ItemListed'),
      this.optional('custody', 'productDeliveryPolicy'),
      this.optional('delivery', 'custodyPolicy'),
    ]);
    const warehouse = Number(custodyPolicy) === 1;
    const batches = new Map<string, Set<string>>();
    for (const entry of listed)
      if (entry.itemId && entry.batchId) {
        const values = batches.get(entry.itemId) ?? new Set<string>();
        values.add(entry.batchId);
        batches.set(entry.itemId, values);
      }
    // Inspect public event participants before fetching records. Distributor membership needs delivery state.
    const candidates = events.filter(
      (e) =>
        admin ||
        role === CompanyRole.DISTRIBUTOR ||
        same(e.buyer, actor) ||
        same(e.seller, actor) ||
        (!e.buyer && !e.seller),
    );
    const unique = [...new Map(candidates.map((e) => [e.orderId, e])).values()];

    // Phase 1: fetch every order in parallel. The multicall layer aggregates these
    // into aggregate3 RPCs, so one round-trip covers all orders instead of per-order
    // sequential round-trips inside limited-concurrency workers.
    const orders = await Promise.all(
      unique.map((event) => this.gateway.read('orders', 'getOrder', [event.orderId])),
    );

    // Phase 2: fetch all dependent reads for every order in parallel. Each order's
    // five reads run together, and all orders run together — cross-order deduplication
    // at the multicall transport layer collapses duplicate selectors into one call.
    const prepared = await Promise.all(
      orders.map(async (order, index) => {
        const event = unique[index];
        const [decision, received, delivery, productDelivery, custody] = await Promise.all([
          this.optional('orders', 'requestDecision', [event.orderId]),
          this.gateway.read('orders', 'approvedReceivedQuantity', [event.orderId]),
          warehouse ? this.gateway.read('delivery', 'get', [event.orderId]) : undefined,
          Number(product) === 1
            ? this.gateway.read('productDelivery', 'get', [event.orderId])
            : undefined,
          warehouse ? this.gateway.read('delivery', 'custodyOrders', [event.orderId]) : undefined,
        ]);
        return { order, event, decision, received, delivery, productDelivery, custody };
      }),
    );

    // Phase 3: authorization filter. Only authorized orders proceed to item reads.
    const authorized = prepared.filter(
      ({ order, delivery, productDelivery }) =>
        admin ||
        same(order.buyer, actor) ||
        same(order.seller, actor) ||
        same(delivery?.distributor, actor) ||
        same(productDelivery?.distributor, actor),
    );

    // Phase 4: fetch every item in parallel, deduplicated by itemId so shared items
    // across multiple orders cost a single contract read.
    const items = new Map<string, Promise<ChainRecord>>();
    const getItem = (itemId: string) => {
      let item = items.get(itemId);
      if (!item) {
        item = this.gateway.read('orders', 'getItem', [itemId]);
        items.set(itemId, item!);
      }
      return item!;
    };
    const rows = await Promise.all(
      authorized.map(
        async ({ order, event, decision, received, delivery, productDelivery, custody }) => {
          const value = await getItem(order.itemId);
          const knownBatches = [...(batches.get(order.itemId) ?? [])];
          const imageBatch =
            order.proposedBatch && !/^0x0+$/.test(order.proposedBatch)
              ? order.proposedBatch
              : knownBatches.length === 1
                ? knownBatches[0]
                : undefined;
          return {
            // Explicit whitelist: never include details CID, decrypted notes, evidence or documents.
            orderId: event.orderId,
            orderReference: event.orderId,
            buyer: order.buyer,
            seller: order.seller,
            itemId: order.itemId,
            proposedBatch: order.proposedBatch,
            requested: order.requested,
            allocated: order.allocated,
            dispatched: order.dispatched,
            status: order.status,
            expiresAt: order.expiresAt,
            identityChallenge: order.identityChallenge,
            identityCredentialHash: order.identityCredentialHash,
            identityValidUntil: order.identityValidUntil,
            decision: decision
              ? { status: decision.status, recordedAt: decision.recordedAt }
              : undefined,
            approvedReceivedQuantity: received,
            requestedBlock: event.blockNumber,
            updatedAt: decision?.recordedAt,
            custodyOrder:
              custody?.positionId && !/^0x0+$/.test(String(custody.positionId))
                ? {
                    dispatched: custody.dispatched,
                    received: custody.received,
                  }
                : undefined,
            delivery:
              Number(delivery?.stage) > 0
                ? {
                    stage: delivery.stage,
                    distributor: delivery.distributor,
                    assignmentDeadline: delivery.assignmentDeadline,
                  }
                : undefined,
            productDelivery:
              Number(productDelivery?.mode) > 0
                ? {
                    mode: productDelivery.mode,
                    stage: productDelivery.stage,
                    distributor: productDelivery.distributor,
                  }
                : undefined,
            item: {
              itemId: order.itemId,
              name: value.name,
              kind: value.kind,
              unit: decodeBytes32String(value.unit),
              batches: imageBatch ? [imageBatch] : [],
              imagePath: imageBatch
                ? `/catalogue/${Number(value.kind) === 1 ? 'ingredients' : 'products'}/${imageBatch}/image`
                : undefined,
            },
          };
        },
      ),
    );
    const identities =
      (labels
        ? await this.directory?.resolveMany([...new Set(rows.flatMap((r) => [r.buyer, r.seller]))])
        : []) ?? [];
    const name = (wallet: string) =>
      identities.find((i) => same(i.walletAddress, wallet))?.companyName;
    return rows.map((row) => ({
      ...row,
      buyerName: name(row.buyer),
      sellerName: name(row.seller),
    }));
  }
}
