# Benchmark results

All figures are **Offline, mocked chain and IPFS (counts real, latency not)**. No live measurements exist; live
before/after is BLOCKED until a redeploy with `RPC_TRANSPORT_LOG=1`.

| Case | Before | After | Source |
|---|---|---|---|
| `listRequests`, 1 SUBMITTED VP, cold | 3 chain reads, 3 IPFS retrieves | same (first verification) | `custody-credential-vp.test.ts` "lists and duplicate-checks without re-reading…" |
| `listRequests`, same VP, repeat | 3 reads, 3 retrieves | **0 reads, 1 retrieve** (request reference only) | same |
| `createRequest` duplicate check with 1 existing VP | 7 reads, 4 retrieves (measured earlier, Part A) | shares the same memo; not re-measured | audit Part A table |
| `eth_blockNumber` per GET | 1 per request, repeated when reads start concurrently | 1 per `CHAIN_EVENT_HEAD_CACHE_MS` window per provider (code only; no count test yet) | `rpc-provider.ts` `headBlock()` |
| Multicall allow-list | `isCredentialValid` etc. each a separate transport | aggregated when issued in one 15 ms window (code only; no count test yet) | `multicall-reads.ts` |
| Custody-offer reconcile | full offers list per attempt | one offer per attempt (`getCustodyOffer(id,{refresh})`) | `CustodyOffersWorkspace.test.tsx` |

Not measured: transports and time for `GET /custody-offers`, `/credential-vp`, `state()` (needs the live log).

## Live measurements: localhost API against Sepolia (2026-12-08)

Source: same-origin GETs from the signed-in supplier tab in Chrome DevTools, reading the `Server-Timing` header.
Single run each, so there is no variance estimate. Each case ran once in the order shown (cold, then warm), so "warm" means an immediate repeat call. Primary RPC, one log endpoint.

| Endpoint | Call | Total | Transports | Log scan |
|---|---|---|---|---|
| `/orders/custody-offers` | cold | 6419 ms | 23 | 1 page, 254 ms |
| | warm | 4616 ms | 16 | 1 page, 291 ms |
| `/orders/credential-vp` | cold | 2709 ms | 10 | none |
| | warm | 2476 ms | 9 | none |
| `/orders/information-requests` | cold | 5154 ms | 19 | 1 page |
| | warm | 1897 ms | 6 | none |
| `/orders?scope=shipment-workspace` | cold | 5406 ms | 17 | none |
| | warm | **6 ms** | **0** | none |
| | `refresh=sync` | 4677 ms | 17 | 1 page |
| | `refresh=1` (live) | 7006 ms | 25 | none |

Findings (measured, not assumed):
- The shipment workspace read model serves a repeat call from cache with 0 transports.
- Custody offers, credential VP and information requests are **not** served from the display cache on repeat: 16, 9 and 6 transports remain, about 280 to 300 ms each. These paths keep live reads (session/role, proof and VP checks), so the cache does not cover them.
- A forced `refresh=sync` costs one event scan but still re-reads most of the page (17 transports); it is only cheaper than `refresh=1` (25).
- Per-transport latency is about 280 to 300 ms, so the primary RPC round trip is the floor. `receiptToVisibleMs` after a signed transaction is NOT measured (needs the user's MetaMask signature with `?txTiming=1`).

## Live re-measure after deployment/scan caching (2026-12-08)

Change: company-proof deployment check remembered after success; registry-deployed check remembered; display-only application scan shared for 30 s. Authorization reads untouched. Same method (one run each, Server-Timing).

| Endpoint | Before (repeat) | After (repeat) |
|---|---|---|
| `/orders/custody-offers` | 4616 ms, 16 transports | 1793 / 2042 ms, 7 transports (3 runs: 2014, 1793, 2042 ms) |
| `/orders/credential-vp` | 2476 ms, 9 transports | 2279 ms, 8 transports (first call 2060 ms, 7) |
| `/orders/information-requests` | 1897 ms, 6 transports | 1960 ms, 7 transports (no improvement; the 7th is likely an event-sync call) |

Remaining calls are mostly authorization reads (administrator/stakeholder, credential status, role), kept live by design, plus event sync. Single runs, no variance estimate. Post-transaction timing is still not measured.

## Page walk and re-measure (2026-12-08, Supplier and Manufacturer, localhost, Sepolia)

First visits (cold) were 1.2 to 4.8 s on the slowest calls (browse 4.8 s, shipment workspace 4.7 s, custody offers 3.8 s, profile 2 to 4 s), inflated by requests queueing behind one another on the serial RPC. Repeat calls of the page reads (browse, shipment workspace, custody inventory, custody offers) took 3 to 293 ms with 0 transports.

After the display-name lookup cache (30 s per wallet) and the shared `documents/me` request:

| Endpoint (repeat) | Result |
|---|---|
| `/blockchain/operations` | 2319 to 2445 ms, 8 to 13 transports (no change) |
| `/ingredient-batches/` | 2416 to 3494 ms (no change) |
| `/orders/profile` | 1420 to 2468 ms, 5 to 10 transports |
| `/applications/documents/me` | about 2.05 s per call (one request now shared in dev double-mount; not re-measured in the page) |

The repeat cost of these is the live authorization chain (stakeholder, credential id, status, credential and role: dependent reads, about 4 serial round trips at ~270 ms) plus event sync. They were not reduced. A `credentialIdByHash` cache could remove one hop but touches authorization and was not attempted. `/orders/traceability` stays at 35 to 40 transports on repeat and was not investigated further (dropped by the owner).

## After the credential-id cache (2026-12-08, single runs, repeat calls)

`credentialIdByHash` is write-once in `CredentialRegistry.sol`, so non-zero ids are remembered; status, role and permission stay live. Production-flow `getAccess` runs its independent reads together.

| Endpoint | Before | After |
|---|---|---|
| `/blockchain/operations` | 2319 to 2445 ms, 8 to 13 transports | 1766 to 2078 ms, 5 to 8 transports |
| `/ingredient-batches/` | 2416 to 3494 ms | 2254 to 2814 ms |
| `/orders/profile` | 1420 to 2468 ms | 1600 to 2093 ms |
| `/orders/custody-offers` | 1793 to 2042 ms (earlier run) | 2126 to 3298 ms |
| `/orders/information-requests` | about 1960 ms | 2032 to 3252 ms |

Single runs; RPC latency varies run to run (about 250 to 340 ms per call), so only `operations` shows a gain beyond that noise. The custody-offers and information-requests figures are higher than the earlier runs and are not explained by this change; treat them as noise or a slower RPC period until repeated.

## Application documents: one registry scan per request (2026-12-08, Retailer, single runs)

`GET /applications/:id/documents` scanned the registry twice (authorize, then read); it now reuses the authorized record.

| Call | Before | After |
|---|---|---|
| `/applications/<id>/documents` | 1.8 to 3.7 s (cold, in the page walk) | 1754 to 1798 ms (3 repeats) |
| `/applications/documents/me` | about 2.05 s | 1720 ms |

The remaining time is the single registry scan (3 serial reads) plus authorization. Not yet cached; the registry listing is also read by the admin lists, so a shared cache there was not attempted.

## First live transaction trace (2026-12-08, Supplier, Sepolia, `tracechain:tx-timing` on)

One action, signed by the owner in MetaMask (workflow `submitProductionTransaction`, on `/supplier/shipments?shipmentId=…`). Read from `__TRACECHAIN_TX_TIMING_LOGS__`.

| Metric | Value |
|---|---|
| Wallet approval + broadcast (not separable) | 3958 ms (includes the user's click time) |
| Submission to mined receipt | 5066 ms |
| **Receipt to visible in the page (`receiptToVisibleMs`)** | **6138 ms** |
| Total | 15194 ms |
| Receipt block / indexed read block at visibility | 12295591 / 12295589 |
| Reconcile attempts recorded | none (the trace did not list per-attempt requests for this caller) |

Single run, one workflow. `prepareMs` was not measured by this caller. Other workflows (custody offer, dispatch, receipt) have not been traced yet. The earlier assumption that visibility is floored near 24 s (confirmation depth 2) did not hold here: the page was current 6.1 s after the receipt.
