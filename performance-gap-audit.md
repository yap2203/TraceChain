# TraceChain Performance Optimization Audit

> Status as of 2026-12-08. Sections 1-4 and 6 were rewritten to match the code after the 2026-12-07 implementation (section 7). The original pre-implementation findings are superseded.

## 1. Executive Summary

Implemented and verified offline: incremental event indexing, persistent read-model and IPFS envelope caches, Multicall3 selectors and gateway targets, display-read caching on all domain gateways, server-side pagination for ingredient batches, custody offers and evidence, bounded worker pools, targeted `DisplaySnapshots` invalidation, and a shared frontend read cache.

Resolved on 2026-12-08:

- `OrderSummaryReader.list()` sorts and filters only an in-memory cached snapshot; stakeholder labels are resolved for the returned page only (unless a name search needs the full set). No further change needed.
- Remaining `Promise.all` fan-outs over record lists in `production-flow.service.ts` now use `mapBounded` (8 workers).
- Multicall falls back to single `eth_call`s and stops batching when the provider returns `-32603` for `aggregate3`.

Decisions recorded (design choices, not defects):

- `ReadModelGateway` (persistent public-view cache) stays Orders-only, where cold reads scale as `10 * orderCount`. Other gateways use the in-memory `display-read-cache`, because their per-call read counts are small and a persistent cache would add invalidation surface.
- `RPC_MULTICALL_ENABLED` now defaults to on (Sepolia only; `rpc-provider.ts`, `blockchain-env.ts`). It verifies the Multicall3 code hash and falls back to single calls, including on `-32603`. Set `RPC_MULTICALL_ENABLED=false` to disable. The live latency effect is unmeasured.
- Applied 2026-12-08 (second pass): the display read cache for the Ingredient, Production, Custody and Traceability gateways now invalidates only entries whose key or result names an event identifier (persists to `read-model/display.json`, uses the Orders read-model bounds of 15,000 entries / 10 min, and syncs the owning contract's event index at most every 5 s before serving a cached view, falling back to a live read if the sync fails); the IPFS store memoizes decrypted text for 15 s in memory (max 256 entries, never on disk); dashboard GETs (`/`, `/action-counts`, `/custody-offers`) use `private, no-cache` + `ETag` so the browser revalidates with `304`.
- Incremental updates for the other read models: an event drops only the entries it names, and entries read at least once since being stored are re-read ahead from the chain (at most 32 per scan), so the next request is served fresh without a cold read. Loads that a newer event overtook are returned to their waiters but never cached. Values are re-read, not patched from event arguments, so they always equal chain state.
- Still by design: `ReadModelGateway` itself stays Orders-only (its interface is the orders gateway); the other gateways use the display read cache above.

Not verified (needs live network): Sepolia / Pinata benchmarks and `CHAIN_EVENT_START_BLOCK` cold/incremental timing.

## 2. Implementation Matrix

| #   | Technique                             | Status                               | Notes                                                                                                                                                                                                  |
| --- | ------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Incremental blockchain event indexing | Implemented                          | `contract-events.ts`; skipped persistence on local chain `31337n`; unset `CHAIN_EVENT_START_BLOCK` triggers a warning.                                                                                 |
| 2   | Persistent local caching              | Implemented                          | Event index, `ReadModelGateway` (orders), IPFS envelopes (`cache/ipfs-envelopes.json`). `DisplaySnapshots` stays in memory.                                                                            |
| 3   | Materialized read models              | Implemented                          | `ReadModelGateway` for Orders; persisted, identifier-targeted display read cache for the other gateways.                                                                                               |
| 4   | CQRS-style read/write separation      | Implemented                          | `withDisplayReadScope` / `cachedDisplayRead` on the 4 remaining domain gateways; writes and auth bypass the cache.                                                                                     |
| 5   | RPC batching                          | Implemented (on by default, Sepolia) | Selectors and targets complete; falls back on `-32603`; live latency unmeasured.                                                                                                                       |
| 6   | Concurrency control                   | Implemented                          | Bounded pools (`mapBounded`, 8) in `production-flow.service.ts` and traceability.                                                                                                                      |
| 7   | Request deduplication                 | Implemented                          | Backend caches plus frontend `read-cache.ts` (including `product-traceability.api.ts` resolve; its QR configuration read stays uncached on purpose so a deployment is never kept across API restarts). |
| 8   | IPFS content caching                  | Implemented                          | Persistent ciphertext cache plus a 15 s in-memory decrypted-text memo.                                                                                                                                 |
| 9   | CID reuse                             | Implemented                          | `sharedCidByPlaintextHash` index.                                                                                                                                                                      |
| 10  | Lazy loading                          | Implemented (partial)                | Scoped state and paginated APIs exist; unscoped `OrdersService.state()` is still available.                                                                                                            |
| 11  | Pagination                            | Implemented                          | Pre-slice for ingredient batches, custody offers, evidence; `OrderSummaryReader` pages a cached snapshot and labels only the page.                                                                     |
| 12  | Atomic file writes                    | Implemented                          | `json-cache.ts`.                                                                                                                                                                                       |
| 13  | Rate limiting and retry backoff       | Implemented                          | `rpc-provider.ts`, IPFS store, auth.                                                                                                                                                                   |
| 14  | Automatic cache recovery              | Implemented                          | `.corrupt-*.bak` preservation.                                                                                                                                                                         |
| 15  | Cache invalidation                    | Implemented                          | Identifier-targeted invalidation in `DisplaySnapshots`, `ReadModelGateway` and the display read cache.                                                                                                 |
| 16  | Incremental read-model updates        | Implemented                          | `applyOrderPatch` / `updateEntry` for order rows; other read models drop only the entries an event names and re-read recently used ones ahead of demand.                                               |
| 17  | Frontend request caching              | Implemented                          | `read-cache.ts` (5s TTL, in-flight dedup, scope isolation, mutation invalidation).                                                                                                                     |

## 3. Workflow Coverage

| Workflow               | Event Index | ReadModelGateway | Display read cache | Multicall targets | Server pagination | Frontend cache    |
| ---------------------- | ----------- | ---------------- | ------------------ | ----------------- | ----------------- | ----------------- |
| Orders / dashboards    | Yes         | Yes              | Yes                | Yes (if enabled)  | Snapshot page     | Yes               |
| Ingredient batches     | Yes         | No               | Yes                | Yes (if enabled)  | Yes               | Yes               |
| Custody offers         | Yes         | Partial          | Yes                | Yes (if enabled)  | Yes               | Yes               |
| Evidence / VP requests | Yes         | No               | Yes                | Yes (if enabled)  | Yes               | Yes               |
| Traceability views     | Yes         | No               | Yes                | Yes (if enabled)  | No                | No (POST resolve) |

## 4. Remaining Bottlenecks

- Cold `OrdersService.state()` scales linearly in RPC reads (`10 * orderCount + 9`); see section 5.
- Possible later techniques: `ETag`/`304` for read-only dashboard endpoints; incremental `OrderSummaryReader` projection.

---

## 5. Actual Benchmark Results (Read-Only Vitest Run)

Executed command:
`npm.cmd exec --workspace @tracechain/api -- vitest run --testTimeout=15000 src/modules/orders/system-benchmark.test.ts src/modules/orders/read-model.test.ts src/modules/orders/custody-offers-onchain.test.ts src/modules/ssi/ipfs-request-volume.test.ts src/modules/ssi/ipfs-recovery.test.ts` (**5 files, 38 tests passed**; mocked EVM RPC and in-memory/mock IPFS).

- **Whole-system `OrdersService.state()` (`system-benchmark.test.ts`):**
  - `20 orders`: Cold `8.3 ms` (`209` contractReads, `15` eventQueries, `2` ipfsDownloads, `19` ipfsHits, `21` decrypts) → Warm `p50 1.5 ms / p95 1.6 ms` (`0` contractReads, `0` ipfsDownloads, `21` ipfsHits, `21` decrypts), Heap `61.0 MB` / RSS `140.9 MB`.
  - `100 orders`: Cold `19.6 ms` (`1,009` contractReads, `15` eventQueries, `2` ipfsDownloads, `99` ipfsHits, `101` decrypts) → Warm `p50 6.0 ms / p95 6.2 ms` (`0` contractReads, `0` ipfsDownloads, `101` ipfsHits, `101` decrypts), Heap `47.3 MB` / RSS `174.7 MB`.
  - `1,000 orders`: Cold `494.0 ms` (`10,009` contractReads, `15` eventQueries, `2` ipfsDownloads, `999` ipfsHits, `1,001` decrypts) → Warm `p50 52.8 ms / p95 53.9 ms` (`0` contractReads, `0` ipfsDownloads, `1,001` ipfsHits, `1,001` decrypts), Heap `111.6 MB` / RSS `227.5 MB`.
- **Scoped endpoint breakdown at 40 orders (`system-benchmark.test.ts`):**
  - `actionCounts`: Cold `3.6 ms` (`203` reads) → Warm `p50 0.0 ms / p95 0.0 ms` (`0` reads).
  - `browse`: Cold `0.4 ms` (`6` reads, `1` IPFS) → Warm `p50 0.0 ms / p95 0.0 ms` (`0` reads, `0` IPFS).
  - `shipment-workspace`: Cold `3.1 ms` (`160` reads) → Warm `p50 0.3 ms / p95 0.3 ms` (`0` reads, `0` IPFS).
  - `order-detail`: Cold `0.4 ms` (`1` read, `1` IPFS) → Warm `p50 0.2 ms / p95 0.2 ms` (`0` reads, `0` IPFS).
- **Bounded read-model retention (`read-model.test.ts`):** `15,500` unique order reads → `15,000` retained LRU entries, `3,075,104 B` saved JSON, `50.8 MB` heap.
- **Custody offers cold lookup (`custody-offers-onchain.test.ts`):** `140` related cold offers + `10` unrelated offers → `282.7 ms`, `140` downloads, `peakDownloads: 8`, `0` unrelated downloads.
- **IPFS request deduplication & caching (`ipfs-request-volume.test.ts`, `ipfs-recovery.test.ts`):** Initial list `3` downloads → revisit/refresh `0` downloads; `1` upload + `0` repeat downloads on shared cache (`31 ms` first → `0 ms` repeat).
- **Not Verified (external live network required):** Live cold/warm API server startup timing against Sepolia, live Sepolia RPC transport & Multicall3 latency, live Pinata/Filebase upload/download latency, and live incremental block-sync duration on Sepolia.

---

## 6. Remaining Checklist

1. **[Medium]** Benchmark multicall latency on Sepolia.
2. **[Medium]** Live Sepolia / Pinata run (`benchmark-orders.ts`) and `CHAIN_EVENT_START_BLOCK` validation.

---

## 7. Post-Audit Implementation Completed (2026-12-07)

The following items from the checklist above have now been implemented and verified in offline tests:

1. **Persistent IPFS Ciphertext LRU Cache** (`encrypted-credential.store.ts`, `app.ts`, `server.ts`, `ipfs-recovery.test.ts`):
   - Added `configureIpfsEnvelopeCacheStore`, `sharedIpfsEnvelopeCache`, `flushIpfsEnvelopeCache`, and debounced atomic persistence to `.tracechain/cache/ipfs-envelopes.json` with `.corrupt-*.bak` preservation. Verified 0 IPFS downloads after simulated restart (`6/6` in `ipfs-recovery.test.ts`).
2. **Complete Multicall3 Selectors & Gateway Targets** (`multicall-reads.ts`, `multicall-reads.test.ts`, and all 6 other gateways):
   - Added `getOffer(bytes32)`, `shipmentToOffer(bytes32)`, `getRoadShipment(bytes32)`, `locationTracked(bytes32)`, and `isValidTraceabilitySource(bytes32)` to `selectors`, and registered contract targets via `registerRpcMulticallTarget` across `BlockchainGatewayService`, `IngredientBatchGateway`, `ProductionFlowGateway`, `CustodyTransferGateway`, `ProductTraceabilityGateway`, and `CompanyProofGateway` (`9/9` in `multicall-reads.test.ts`, including `-32603` fallback).
3. **Targeted `DisplaySnapshots` Invalidation, Event-Driven Refresh & Server-Side Pagination** (`display-snapshots.ts`, `orders.service.ts`, `order-summaries.ts`, `ingredient-batch.service.ts`, `ingredient-batch.controller.ts`, `custody-offers.ts`, `orders.routes.ts`, `production-flow.service.ts`, `product-traceability.service.ts`):
   - Added predicate support to `DisplaySnapshots.invalidate(predicate?)`, hooked `onEventIndexUpdate` (`scan`/`reset`) to invalidate `OrdersService` and `OrderSummaryReader` snapshots, added `DisplaySnapshots` + optional `page`/`pageSize` pre-slice pagination to `IngredientBatchService.list` and `CustodyOffers.list`, and bounded `ProductionFlowService.listEvidence` and `ProductTraceabilityService` fan-outs to 8 concurrent workers.
4. **Shared Frontend Request Cache & Deduplication** (`apps/web/src/features/workspaces/shared/read-cache.ts`, `read-cache.test.ts`, `orders.api.ts`, `production-flow.api.ts`, `ingredient-batch.api.ts`, `custody-transfer.api.ts`, `blockchain.api.ts`, `order-credential.api.ts`, `product-credential.api.ts`):
   - Implemented `deduplicatedRead` (`5s` TTL in production/dev, in-flight deduplication, 128-entry LRU, scope isolation, and `invalidateReadCache` on mutations) across all feature API clients.
5. **Store-Level IPFS CID Reuse** (`encrypted-credential.store.ts`, `ipfs-recovery.test.ts`):
   - Added `sharedCidByPlaintextHash` (`cacheScope:sha256(plaintext)` -> `cid`, persisted in `cache/ipfs-envelopes.json` without storing any plaintext) and `invalidateEnvelope` cleanup; verified 0 duplicate uploads on identical plaintext (`7/7` in `ipfs-recovery.test.ts`).
6. **Evidence Server-Side Pagination** (`production-flow.service.ts`, `production-flow.controller.ts`):
   - Added optional `page`/`pageSize` pre-slice pagination to `ProductionFlowService.listEvidence` and `GET /api/production-flow/evidence`.
7. **Targeted Log-Identifier Invalidation & Incremental Row Patching** (`display-snapshots.ts`, `order-summaries.ts`, `orders.service.ts`, `read-model.test.ts`):
   - Added `DisplaySnapshots.invalidateWhere`, `DisplaySnapshots.updateEntry`, `extractLogIdentifiers` (preserving unrelated actors' cached snapshots during `onEventIndexUpdate` scans), and `OrderSummaryReader.applyOrderPatch` (`12/12` in `read-model.test.ts`).
8. **Incremental Event Indexing Restart Guard & Warning** (`contract-events.ts`, `contract-events.test.ts`):
   - Added one-time operator warning when `CHAIN_EVENT_START_BLOCK` is unset on non-local chains and verified restart recovery restores `fromBlock`/`lastProcessedBlock` from disk with `0` `getCode` calls.
9. **CQRS-Style Read/Write Separation Across All Domain Gateways** (`display-read-cache.ts`, `display-read-cache.test.ts`, `ingredient-batch.gateway.ts`, `production-flow.gateway.ts`, `product-traceability.gateway.ts`, `custody-transfer.gateway.ts`, `ingredient-batch.service.ts`, `production-flow.service.ts`, `product-traceability.service.ts`):
   - Added `withDisplayReadScope` / `cachedDisplayRead` (`AsyncLocalStorage`-scoped display cache, bypassed on writes/auth, invalidated on `onEventIndexUpdate`), wired across all 4 remaining domain gateways and their display-only service methods.
10. **Paginated Frontend API Helpers for Lazy Loading** (`ingredient-batch.api.ts`, `orders.api.ts`, `production-flow.api.ts`):
    - Added optional `{ page, pageSize, refresh }` query-parameter forwarding to `getIngredientBatches`, `getCustodyOffers`, and `listEvidenceRequests`.

> **Remaining External / Live-Network Item:** Live Sepolia + Pinata benchmarking (`CHAIN_EVENT_START_BLOCK` cold/incremental sync and `RPC_MULTICALL_ENABLED=true` latency) requires live credentials/network and remains **Not Verified** in offline automated suites.
