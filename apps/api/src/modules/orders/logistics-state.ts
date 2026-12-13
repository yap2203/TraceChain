import { decodeBytes32String, solidityPackedKeccak256, ZeroHash } from 'ethers';
import { encodeShipmentQr } from '@tracechain/shared';
import type { OrdersGateway, ChainRecord } from './orders.gateway.js';
import { readProductInventorySnapshot } from './product-inventory.js';

export const LOGISTICS_READ_CONCURRENCY = 8;
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const unit = (value: string) => {
  try {
    return decodeBytes32String(value);
  } catch {
    return value;
  }
};

export async function mapBounded<T, R>(
  values: readonly T[],
  limit: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!values.length) return [];
  const results = new Array<R>(values.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, values.length) }, async () => {
      while (true) {
        const index = next++;
        if (index >= values.length) return;
        results[index] = await mapper(values[index]!, index);
      }
    }),
  );
  return results;
}

function uniqueByKey<T>(items: readonly T[], keyOf: (item: T) => string | undefined): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const item of items) {
    const key = keyOf(item)?.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  return unique;
}

export async function readLogistics(
  gateway: OrdersGateway,
  actor: string,
  admin = false,
  reviewSupported = false,
  productDeliverySupported = false,
  positionsOnly = false,
  view: 'workspace' | 'inventory' | 'shipments' | 'browse' = 'workspace',
  inventoryKind?: 'ingredient' | 'product',
  productSeller = false,
  /** Reads one shipment only; the visibility rules below are unchanged. */
  onlyShipmentId?: string,
  /** Lower-case batch ids; other batches' custody positions are not read at all. */
  onlyBatchIds?: ReadonlySet<string>,
) {
  const [warehouseEvents, positionEvents, shipmentEvents, productEvents, inventoryEvents] =
    await Promise.all([
      gateway.events('delivery', 'WarehouseRegistered'),
      view === 'inventory' && inventoryKind === 'product'
        ? []
        : gateway.events('delivery', 'CustodyPositionCreated'),
      positionsOnly || view === 'inventory' || view === 'browse'
        ? []
        : gateway.events('delivery', 'RoadShipmentDispatched'),
      positionsOnly || (view === 'inventory' && inventoryKind === 'ingredient')
        ? []
        : gateway.events('custody', 'TransferCreated'),
      positionsOnly ||
      view === 'shipments' ||
      (view === 'inventory' && inventoryKind === 'ingredient')
        ? []
        : gateway.events('custody', 'InventoryInitialized'),
    ]);

  const uniqueWarehouses = uniqueByKey(warehouseEvents, (e) => String(e.location ?? ''));
  const warehouses: ChainRecord[] = await mapBounded(
    uniqueWarehouses,
    LOGISTICS_READ_CONCURRENCY,
    async (entry) => ({
      ...(await gateway.read('delivery', 'warehouses', [entry.location])),
      location: entry.location,
    }),
  );
  const warehouseDistributors = new Set(
    warehouses.map((w) => String(w.distributor ?? '').toLowerCase()).filter(Boolean),
  );

  const uniquePositions = uniqueByKey(positionEvents, (e) => String(e.positionId ?? '')).filter(
    (e) => !onlyBatchIds || onlyBatchIds.has(String(e.batchId).toLowerCase()),
  );
  const rawPositions = await mapBounded(
    uniquePositions,
    LOGISTICS_READ_CONCURRENCY,
    async (entry) => {
      const result = await gateway.read('delivery', 'getPosition', [entry.positionId]);
      if (
        (positionsOnly || view === 'inventory') &&
        !admin &&
        !same(result.position.supplier, actor) &&
        !same(result.position.distributor, actor)
      )
        return null;
      return { entry, result };
    },
  );
  const keptPositions = rawPositions.filter((row): row is NonNullable<typeof row> => row !== null);

  const sourceChecks = new Map<string, Promise<unknown>>();
  const distributorChecks = new Map<string, Promise<unknown>>();
  const checkSource = (batchId: string) => {
    const key = batchId.toLowerCase();
    let pending = sourceChecks.get(key);
    if (!pending) {
      pending = gateway.read('ingredients', 'isValidTraceabilitySource', [batchId]);
      sourceChecks.set(key, pending);
    }
    return pending;
  };
  const checkDistributor = (distributor: string) => {
    const key = distributor.toLowerCase();
    let pending = distributorChecks.get(key);
    if (!pending) {
      pending = gateway.read('stakeholders', 'isAuthorized', [distributor, 4]);
      distributorChecks.set(key, pending);
    }
    return pending;
  };
  const positions = await mapBounded(
    keptPositions,
    LOGISTICS_READ_CONCURRENCY,
    async ({ entry, result }) => {
      const [sourceValid, distributorValid] =
        view === 'shipments'
          ? [false, false]
          : await Promise.all([
              checkSource(String(result.position.batchId)),
              checkDistributor(String(result.position.distributor)),
            ]);
      return {
        ...result.position,
        positionId: entry.positionId,
        reserved: result.reserved,
        available: result.available,
        unit: unit(result.position.unit),
        orderable: !!sourceValid && !!distributorValid,
        warehouseName: warehouses.find(
          (warehouse) => warehouse.location === result.position.location,
        )?.name,
      };
    },
  );
  if (positionsOnly)
    return {
      warehouses,
      positions,
      shipments: [],
      productStock: [],
      productPositions: [],
      inboundProductTransfers: [],
    };

  const qr = (shipmentId: `0x${string}`, kind: 'ingredient' | 'product') => {
    try {
      return encodeShipmentQr({
        shipmentId,
        kind,
        chainId: gateway.chainId,
        ordersAddress: gateway.address,
        publicAppUrl: process.env.VITE_PUBLIC_APP_URL ?? '',
      });
    } catch {
      return undefined;
    }
  };

  const uniqueShipments = uniqueByKey(shipmentEvents, (e) => String(e.shipmentId ?? '')).filter(
    (e) => !onlyShipmentId || same(String(e.shipmentId), onlyShipmentId),
  );
  const rawShipments = await mapBounded(
    uniqueShipments,
    LOGISTICS_READ_CONCURRENCY,
    async (event) => {
      const record = await gateway.read('delivery', 'getRoadShipment', [event.shipmentId]);
      const position = positions.find((entry) => entry.positionId === record.positionId);
      if (
        !admin &&
        !same(record.sender, actor) &&
        !same(record.recipient, actor) &&
        !same(position?.supplier, actor)
      )
        return null;
      return { event, record, position };
    },
  );
  const authorizedShipments = rawShipments.filter(
    (row): row is NonNullable<typeof row> => row !== null,
  );
  const shipments: ChainRecord[] = await mapBounded(
    authorizedShipments,
    LOGISTICS_READ_CONCURRENCY,
    async ({ event, record, position }) => ({
      ...record,
      ...(reviewSupported && Number(record.leg) === 1
        ? await (async () => {
            const [custodyDecision, delivery, batch] = await Promise.all([
              gateway.read('delivery', 'warehouseDecision', [event.shipmentId]),
              gateway.read('delivery', 'get', [event.shipmentId]),
              gateway.read('ingredients', 'getBatch', [record.batchId]),
            ]);
            return { custodyDecision, delivery, expiresAt: batch.expiresAt };
          })()
        : {}),
      kind: 'ingredient',
      shipmentId: event.shipmentId,
      unit: unit(record.unit),
      qrPayload: qr(event.shipmentId, 'ingredient'),
      warehouseName: position?.warehouseName,
      supplier: position?.supplier,
    }),
  );

  // Deduplicate transfers and pre-filter in browse view when event.recipient is present and not a warehouse.
  const uniqueTransfers = uniqueByKey(productEvents, (e) => String(e.transferId ?? '')).filter(
    (event) => {
      if (onlyShipmentId && !same(String(event.transferId), onlyShipmentId)) return false;
      if (view !== 'browse') return true;
      if (typeof event.recipient !== 'string' || !event.recipient) return true;
      return warehouseDistributors.has(event.recipient.toLowerCase());
    },
  );

  // Phase 2a: fetch getTransfer in bounded parallel.
  const transferRecords = await mapBounded(
    uniqueTransfers,
    LOGISTICS_READ_CONCURRENCY,
    async (event) => ({
      event,
      record: await gateway.read('custody', 'getTransfer', [event.transferId]),
    }),
  );

  // Phase 2b: in product-inventory view, filter by owner (deduplicated per productBatchId).
  let keptTransfers = transferRecords;
  if (view === 'inventory' && !admin) {
    const needingOwnerCheck = transferRecords.filter(
      ({ record }) => !same(record.sender, actor) && !same(record.recipient, actor),
    );
    if (needingOwnerCheck.length) {
      if (inventoryKind !== 'product') {
        const excluded = new Set(needingOwnerCheck.map((t) => t.event.transferId));
        keptTransfers = transferRecords.filter((t) => !excluded.has(t.event.transferId));
      } else {
        const ownerPromises = new Map<string, Promise<string>>();
        const ownerOf = (batchId: string) => {
          const key = batchId.toLowerCase();
          let pending = ownerPromises.get(key);
          if (!pending) {
            pending = gateway
              .read('products', 'getProduct', [batchId])
              .then((p) => String(p.manufacturer ?? ''));
            ownerPromises.set(key, pending);
          }
          return pending;
        };
        const ownerResults = await mapBounded(
          needingOwnerCheck,
          LOGISTICS_READ_CONCURRENCY,
          async ({ event, record }) => ({
            transferId: event.transferId,
            owned: same(await ownerOf(String(record.productBatchId)), actor),
          }),
        );
        const allowedIds = new Set(
          ownerResults.filter((r) => r.owned).map((r) => String(r.transferId)),
        );
        keptTransfers = transferRecords.filter(
          ({ event, record }) =>
            same(record.sender, actor) ||
            same(record.recipient, actor) ||
            allowedIds.has(String(event.transferId)),
        );
      }
    }
  }

  // Phase 2c: fetch receivingLocation for received transfers (status === 2) to warehouse distributors.
  const receivedForWarehouses =
    view === 'shipments'
      ? []
      : keptTransfers.filter(
          ({ record }) =>
            Number(record.status) === 2 &&
            warehouseDistributors.has(String(record.recipient ?? '').toLowerCase()),
        );
  const receivingLocationsByTransfer = new Map<string, string>();
  await mapBounded(receivedForWarehouses, LOGISTICS_READ_CONCURRENCY, async ({ event }) => {
    const location = String(await gateway.read('custody', 'receivingLocation', [event.transferId]));
    receivingLocationsByTransfer.set(String(event.transferId).toLowerCase(), location);
  });

  // Phase 2d: deduplicate locationStock keys across received warehouse transfers and fetch in bounded parallel.
  const locationStockCache = new Map<string, Promise<unknown>>();
  const readLocationStock = (batchId: string, distributor: string, location: string) => {
    const key = `${batchId}:${distributor}:${location}`.toLowerCase();
    let pending = locationStockCache.get(key);
    if (!pending) {
      pending = gateway.read('custody', 'locationStock', [batchId, distributor, location]);
      locationStockCache.set(key, pending);
    }
    return pending;
  };
  const positionCandidates: Array<{
    batchId: string;
    distributor: string;
    location: string;
    warehouseName?: string;
  }> = [];
  const seenPositions = new Set<string>();
  for (const { event, record } of receivedForWarehouses) {
    const location = receivingLocationsByTransfer.get(String(event.transferId).toLowerCase());
    if (!location) continue;
    const warehouse = warehouses.find(
      (entry) => same(entry.location, location) && same(entry.distributor, record.recipient),
    );
    const key = `${record.productBatchId}:${record.recipient}:${location}`.toLowerCase();
    if (warehouse && !seenPositions.has(key)) {
      seenPositions.add(key);
      positionCandidates.push({
        batchId: String(record.productBatchId),
        distributor: String(record.recipient),
        location,
        warehouseName: warehouse.name,
      });
    }
  }
  const positionStocks = await mapBounded(
    positionCandidates,
    LOGISTICS_READ_CONCURRENCY,
    async (candidate) => ({
      ...candidate,
      available: await readLocationStock(
        candidate.batchId,
        candidate.distributor,
        candidate.location,
      ),
    }),
  );
  const productPositions: ChainRecord[] = positionStocks
    .filter((entry) => BigInt(entry.available as string | bigint) > 0n)
    .map((entry) => ({
      positionId: solidityPackedKeccak256(
        ['bytes32', 'address', 'bytes32'],
        [entry.batchId, entry.distributor, entry.location],
      ),
      batchId: entry.batchId,
      distributor: entry.distributor,
      location: entry.location,
      warehouseName: entry.warehouseName,
      available: entry.available,
    }));

  // Phase 2e: product shipment details only for workspace / shipments views.
  const productBatches = new Set<string>();
  if (view === 'inventory') {
    for (const { record } of keptTransfers) {
      if (same(record.recipient, actor) || same(record.sender, actor))
        productBatches.add(String(record.productBatchId));
    }
  } else if (view !== 'browse') {
    // Only the Manufacturer's own batches can be on its orders, so other transfers need no order read.
    const ownBatches = new Set(
      productSeller && productDeliverySupported
        ? (await gateway.events('products', 'ProductCreated'))
            .filter((entry) => same(entry.manufacturer, actor))
            .map((entry) => String(entry.batchId ?? entry.productBatchId).toLowerCase())
        : [],
    );
    const withCarrier = await mapBounded(
      keptTransfers,
      LOGISTICS_READ_CONCURRENCY,
      async ({ event, record }) => {
        const directVisible = admin || same(record.sender, actor) || same(record.recipient, actor);
        // A Manufacturer also follows a delivery of its own order sent from Distributor stock.
        let sellsOrder = false;
        if (!directVisible && ownBatches.has(String(record.productBatchId).toLowerCase())) {
          const orderId = await gateway.read('custody', 'transferOrder', [event.transferId]);
          if (orderId && orderId !== ZeroHash) {
            const order = await gateway.read('orders', 'getOrder', [orderId]);
            sellsOrder = same(order.seller, actor);
          }
        }
        return {
          event,
          record,
          sellsOrder,
          carrier:
            productDeliverySupported && !directVisible
              ? await gateway.read('custody', 'productDeliveryCarrier', [event.transferId])
              : undefined,
        };
      },
    );
    const visibleTransfers = withCarrier.filter(
      ({ record, carrier, sellsOrder }) =>
        admin ||
        sellsOrder ||
        same(record.sender, actor) ||
        same(record.recipient, actor) ||
        same(carrier, actor),
    );
    for (const { record } of visibleTransfers) productBatches.add(String(record.productBatchId));
    const productShipments = await mapBounded(
      visibleTransfers,
      LOGISTICS_READ_CONCURRENCY,
      async ({ event, record, carrier }) => {
        const cachedTo = receivingLocationsByTransfer.get(String(event.transferId).toLowerCase());
        const [resolvedCarrier, vehicle, fromLocation, toLocation, confirmedBy, dispatchedAt] =
          await Promise.all([
            carrier !== undefined
              ? Promise.resolve(carrier)
              : productDeliverySupported
                ? gateway.read('custody', 'productDeliveryCarrier', [event.transferId])
                : Promise.resolve(undefined),
            gateway.read('custody', 'vehicleRegistration', [event.transferId]),
            gateway.read('custody', 'dispatchLocation', [event.transferId]),
            cachedTo !== undefined
              ? Promise.resolve(cachedTo)
              : gateway.read('custody', 'receivingLocation', [event.transferId]),
            gateway.read('custody', 'dispatchConfirmedBy', [event.transferId]),
            gateway.read('custody', 'reportedDispatchAt', [event.transferId]),
          ]);
        return {
          ...record,
          kind: 'product',
          carrier: resolvedCarrier,
          shipmentId: event.transferId,
          batchId: record.productBatchId,
          received: record.usable,
          fromLocation,
          toLocation,
          vehicle,
          confirmedBy,
          recordedAt: record.dispatchedAt,
          dispatchedAt,
          legacy: !vehicle,
          qrPayload: vehicle ? qr(event.transferId, 'product') : undefined,
        };
      },
    );
    shipments.push(...productShipments);
  }

  const inboundProductTransfers = keptTransfers
    .filter(
      ({ record }) =>
        Number(record.status) === 2 &&
        warehouseDistributors.has(String(record.recipient ?? '').toLowerCase()),
    )
    .map(({ event, record }) => ({
      transferId: String(event.transferId),
      batchId: String(record.productBatchId),
      distributor: String(record.recipient),
      toLocation: receivingLocationsByTransfer.get(String(event.transferId).toLowerCase()),
      credentialId:
        typeof record.recipientCredentialId === 'string' &&
        record.recipientCredentialId !== ZeroHash
          ? record.recipientCredentialId
          : undefined,
    }));

  if (
    view === 'shipments' ||
    view === 'browse' ||
    (view === 'inventory' && inventoryKind === 'ingredient')
  )
    return {
      warehouses,
      positions,
      shipments,
      productStock: [],
      productPositions,
      inboundProductTransfers,
    };

  const products = view === 'inventory' ? [] : await gateway.events('products', 'ProductCreated');
  products
    .filter((entry) => same(entry.manufacturer, actor))
    .forEach((entry) => productBatches.add(entry.batchId ?? entry.productBatchId));

  const productStock = await mapBounded(
    [...productBatches],
    LOGISTICS_READ_CONCURRENCY,
    async (batchId) => {
      const batch = await gateway.read('products', 'getProduct', [batchId]);
      const inventory = await readProductInventorySnapshot(
        gateway,
        batchId,
        actor,
        batch,
        inventoryEvents,
      );
      const locationIds = [
        ...new Set([
          ...productPositions
            .filter((p) => same(p.batchId, batchId) && same(p.distributor, actor))
            .map((p) => p.location),
          ...shipments
            .filter(
              (entry) =>
                entry.kind === 'product' &&
                entry.batchId === batchId &&
                // A delivery the Manufacturer only follows is not one of its stock locations.
                (!productSeller ||
                  [entry.sender, entry.recipient, entry.carrier].some((w) => same(w, actor))),
            )
            .map((entry) => (same(entry.recipient, actor) ? entry.toLocation : entry.fromLocation)),
        ]),
      ];
      return {
        batchId,
        productionLocation: inventory.productionLocation,
        producedAt: batch.producedAt,
        unit: unit(batch.unit),
        available: inventory.available,
        initialized: inventory.initialized,
        reserved: inventory.inventory.reserved,
        quantity: inventory.available,
        tracked: inventory.tracked,
        locations: await mapBounded(locationIds, LOGISTICS_READ_CONCURRENCY, async (loc) => ({
          location: loc,
          warehouseName: warehouses.find((warehouse) => same(warehouse.location, loc))?.name,
          available: await readLocationStock(batchId, actor, loc),
        })),
      };
    },
  );
  return {
    warehouses,
    positions,
    shipments,
    productStock,
    productPositions,
    inboundProductTransfers,
  };
}
