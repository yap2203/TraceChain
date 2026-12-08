# TraceChain Independent Performance Audit

**Audit timestamp:** 2026-12-07T18:08:02+08:00  
**Git revision:** `23641066e2a1587655f11f85bd5d54713a7326da` (dirty working tree)  
**Raw evidence:** `tasks/audit-evidence/performance-benchmark.log`, `tasks/audit-evidence/tests-contracts.log`, `tasks/audit-evidence/contract-deploy-gas.log`

---

## 1. Before-and-After Comparison Table

| Operation | Before | After | Difference | Measurement method |
| --- | --- | --- | --- | --- |
| **Product approval gas** | 746,967 gas (2 txs, separate approval + selection) | 715,918 gas (1 tx, `approveProductDelivery`) | **-31,049 gas (-4.16%)**, -1 wallet tx | Local Hardhat EDR (`packages/contracts/test/SupplyChainOrders.ts`, identical restored chain snapshot) |
| **Ingredient approval gas** | No comparable baseline recorded | 304,485 gas (1 tx, `decideRequest`) | **UNVERIFIED** (no baseline; -1 separate release tx) | Local Hardhat EDR (`SupplyChainOrders.ts`) |
| **Ingredient custody-order legs gas** | No comparable baseline recorded | 2,366,160 gas (6 txs) | **UNVERIFIED** (no baseline) | Local Hardhat EDR (`SupplyChainOrders.ts`) |
| **Product custody-order legs gas** | No comparable baseline recorded | 2,661,088 gas (5 txs) | **UNVERIFIED** (no baseline) | Local Hardhat EDR (`SupplyChainOrders.ts`) |
| **Suite deployment gas** | No comparable baseline recorded | 27,789,165 gas (incl. `CustodyOfferRegistry`) | **UNVERIFIED** (no baseline) | Local Hardhat EDR (`tasks/audit-evidence/measure-contracts.mts`) |
| **Cold API `state('s')` (20 orders)** | No comparable baseline recorded | 7.7 ms (209 contract reads, 15 event queries, 2 IPFS downloads, 19 cache hits, 21 decrypts) | **UNVERIFIED** (no baseline) | Vitest mocked-RPC/in-memory-IPFS (`apps/api/src/modules/orders/system-benchmark.test.ts`) |
| **Warm API `state('s')` (20 orders)** | No comparable baseline recorded | p50 1.5 ms / p95 1.7 ms (**0 contract reads**, 0 IPFS downloads, 21 cache hits, 21 decrypts) | **UNVERIFIED** (no baseline) | Same (`system-benchmark.test.ts` with `ReadModelGateway`, 5 warm iterations) |
| **Cold API `state('s')` (100 orders)** | No comparable baseline recorded | 10.3 ms (1,009 contract reads, 15 event queries, 2 IPFS downloads, 99 cache hits, 101 decrypts) | **UNVERIFIED** (no baseline) | Same (`system-benchmark.test.ts`) |
| **Warm API `state('s')` (100 orders)** | No comparable baseline recorded | p50 5.8 ms / p95 7.8 ms (**0 contract reads**, 0 IPFS downloads, 101 cache hits, 101 decrypts) | **UNVERIFIED** (no baseline) | Same (`system-benchmark.test.ts` with `ReadModelGateway`, 5 warm iterations) |
| **Cold API `state('s')` (1,000 orders)** | No comparable baseline recorded | 76.6 ms (10,009 contract reads, 15 event queries, 2 IPFS downloads, 999 cache hits, 1,001 decrypts) | **UNVERIFIED** (no baseline) | Same (`system-benchmark.test.ts`) |
| **Warm API `state('s')` (1,000 orders)** | No comparable baseline recorded | p50 48.6 ms / p95 50.8 ms (**0 contract reads**, 0 IPFS downloads, 1,001 cache hits, 1,001 decrypts) | **UNVERIFIED** (no baseline) | Same (`system-benchmark.test.ts` with `ReadModelGateway`, 5 warm iterations) |
| **Unrelated custody-offer decryptions on `state()`** | `loadStoredCustodyOffers` decrypted all local `transfers` records (`N` extra decrypts) | 0 extra decryptions (21 decrypts for 20 orders + 25 seeded offers) | **-25 decrypts** in benchmark fixture | Same (`system-benchmark.test.ts`) |
| **SSI VC / VP verification** | No comparable baseline recorded | VC verify p50 2.08 ms / p95 2.89 ms; VP verify p50 1.95 ms / p95 2.33 ms | **UNVERIFIED** (no baseline) | Vitest local (`packages/ssi/test/batch-sd-jwt.test.ts`, 20 iterations, reported in `implementation-log.md:476`) |

---

## 2. Detailed Metrics Coverage (Section 8)

### Measured in Automated Local Suites (Mocked RPC / In-Memory IPFS)
- **Cold & Warm API loading (`OrdersService.state`):** Measured in `system-benchmark.test.ts` for **20, 100, and 1,000 orders** (`4/4` tests passing).
- **Endpoint-level breakdown (40 orders, `system-benchmark.test.ts`, 18:08 run):**
  - `actionCounts` (dashboard): cold `3.8 ms` (`203` reads, `7` events, `0` IPFS, `0` decrypts); warm p50 `0.0 ms` / p95 `0.0 ms` (`0` reads, `0` IPFS), `86.5 MB` heap.
  - `browse` (catalogue): cold `0.4 ms` (`6` reads, `9` events, `1` IPFS download, `1` decrypt); warm p50 `0.0 ms` / p95 `0.0 ms` (`0` reads, `0` IPFS), `86.7 MB` heap.
  - `shipment-workspace` (shipments): cold `2.7 ms` (`160` reads, `13` events, `0` IPFS downloads, `1` hit, `1` decrypt); warm p50 `0.2 ms` / p95 `0.3 ms` (`0` reads, `0` IPFS), `90.5 MB` heap.
  - `order-detail` (orders + detail): cold `0.4 ms` (`1` read, `15` events, `1` IPFS download, `1` hit, `2` decrypts); warm p50 `0.2 ms` / p95 `0.2 ms` (`0` reads, `15` events, `0` IPFS downloads, `2` hits, `2` decrypts), `91.5 MB` heap.
- **RPC logical calls & event queries:** Cold `state()` issues `10 * orderCount + 9` reads (209 / 1,009 / 10,009 reads); with `ReadModelGateway` wired, warm `state()` issues **0 contract reads** across 20, 100, and 1,000 orders.
- **IPFS downloads, cache hits & encryption/decryption:** `IpfsEncryptedCredentialStore` (`encrypted-credential.store.ts:46-51`) uses a 24h TTL, 512-entry, 64 MB bounded envelope cache. In `system-benchmark.test.ts`, warm reads achieved 100% cache hit rate (0 IPFS downloads), while AES-256-GCM decryption still ran on every warm read (21 / 101 / 1,001 decrypts) because plaintext is not cached persistently.
- **Memory usage:** Heap used 55.3 MB / RSS 137.5 MB (20 orders); 63.6 MB / 158.1 MB (100 orders); 83.2 MB / 194.4 MB (1,000 orders).
- **Bounded concurrency on list/source reads:**
  - `IngredientBatchService.list` (`ingredient-batch.service.ts:502`): bounded to chunks of 8 concurrent batches.
  - `ProductionFlowService.listRetailerEvidenceOptions` (`production-flow.service.ts:185`): bounded to 2 Product and 2 linked Ingredient reads per level.
  - `CustodyOffers.list` (`custody-offers.ts`) & `OrdersService.listCustodyOffers` (`orders.service.ts`): bounded to 8 concurrent lookups/enrichments (`custody-offers-cold-140` in `custody-offers-onchain.test.ts`: 140 related cold offers + 10 unrelated offers -> `140` downloads, `0` unrelated downloads, `peakDownloads: 8`, `292.2 ms`, `0` `IPFS_BUSY`/timeouts).
- **Read-model retention & streamed IPFS size bounds:**
  - `ReadModelGateway` (`read-model.ts`): 10-minute TTL + 15,000-entry LRU cap (`READ_MODEL_LIMITS.maxEntries = 15_000`; `read-model-bounded-15500` in `read-model.test.ts`: 15,500 unique order reads -> `15,000` retained entries, `3,075,104` B saved JSON, `62.2 MB` heap).
  - `IpfsEncryptedCredentialStore.downloadEnvelope` (`encrypted-credential.store.ts`): `MAX_ENVELOPE_RESPONSE_BYTES = 24 MiB` enforced while streaming before `JSON.parse` or decryption.
- **`updateLocation` gas (`SupplyChainOrders.ts`):** `70,714` gas before -> `72,146` gas after (+1,432 gas for minimal `LocationUpdated(bytes32 indexed location, bytes32 detailsHash)`). `SupplyChainOrders` runtime size: `18,317` B.

### Inspection of `OrdersService.loadStoredCustodyOffers` & Shipment Isolation
- **Removal confirmed:** `OrdersService.loadStoredCustodyOffers` has **0 occurrences** in `apps/api/src/`.
- **Replacement:** `OrdersService.offerByShipmentId(shipmentId)` (`orders.service.ts:3863-3924`) uses `CustodyOfferRegistry.shipmentToOffer(shipmentId)` -> `CustodyOfferRegistry.getOffer(offerId)` -> `store.retrieveAndDecrypt(encryptedCid)` with a per-call `offerByShipmentCache` and graceful degradation if an offer CID is unavailable.
- **Shipment isolation verified:** Confirmed in `fresh-backend-recovery.test.ts:674` and `system-benchmark.test.ts:22` — current shipment loading does **not** download or decrypt unrelated historical custody-offer records.

### Unmeasured / Unverified Metrics
- **Actual RPC transport requests (vs logical calls) & real-network latency:** `apps/api/src/scripts/benchmark-orders.ts` exists for live Alchemy/Infura multicall comparison, but was not executed against live Sepolia/IPFS here (external network dependency).
- **Event-index synchronization & Backend restart recovery timing:** `contract-events.ts` disables persistent `event-index` on local chain `31337n`; live RPC event-index sync timing is unmeasured.

---

## 3. Unresolved Bottlenecks & Limitations
1. **Cold `state()` linear reads (`10 * orderCount + 9`):** With `ReadModelGateway` wired, warm `contractReads` is **0** across 20, 100, and 1,000 orders, though cold `state()` still issues 10,009 reads and warm `state()` still runs 1,001 AES-GCM decryptions at 1,000 orders (48.6 ms warm p50).
2. **Mocked vs Real Network Distinction:** All automated latency/cache/recovery benchmarks (`system-benchmark.test.ts`, `fresh-backend-recovery.test.ts`) mock EVM RPC and IPFS HTTP transport (or use localhost HTTP), so real network variance, Filebase/Pinata pinning latency, and Sepolia block confirmation times remain unverified.
