# TraceChain — Post-Action Performance Audit (draft for review)

Scope: the time TraceChain adds **before the wallet signature and after the receipt** for six action
groups. No implementation code was changed. No live-network claim is made: no Sepolia/Pinata run was
possible in this session, and `docs/live-test-2026-12-03/` is **empty**.

Provenance tags: **Live** (real network; none exist), **Offline-mock** (real code and local crypto; chain
and IPFS are mocks, so _call counts and CPU are real, network latency is not_), **Static** (read from
source, not run), **Not measured**.

## 1. What was measured (Offline-mock)

Harness: a temporary copy of `custody-credential-vp.test.ts` plus one extra test that counted calls on
`gateway.read` (a mock of the chain gateway) and `contentStore.retrieveAndDecrypt` (a mock of IPFS)
around the real `CustodyCredentialVpService`. **The temporary file was deleted; nothing remains in the
repo.** `ms` is local CPU only (SD-JWT and wallet-proof verification, stubbed did:ethr resolver). One run, one
sample per row, one dev machine, no variance estimate — indicative only. Because the chain gateway is
also a mock, "chain reads" are counts of calls the service _issues_; whether each is a live RPC is
established separately from the code path in §3.

| Call (1 INGREDIENT_BATCH request)                               | CPU ms  | Chain reads | IPFS retrieves |
| --------------------------------------------------------------- | ------- | ----------- | -------------- |
| `createRequest` (no existing VP)                                | 3.1–3.3 | 4           | 1              |
| `getMaterial`                                                   | 2.1     | 2           | 2              |
| `respond`                                                       | 8.8     | 3           | 2              |
| `listRequests` (1 SUBMITTED), first                             | 6.7     | 3           | 3              |
| `listRequests`, identical repeat                                | 6.5     | **3**       | **3**          |
| `createRequest` while 1 SUBMITTED exists (rejects as duplicate) | 6.6     | **7**       | **4**          |
| `verify`                                                        | 6.6     | 3           | 3              |
| `listRequests` (1 VERIFIED)                                     | 6.6     | 3           | 3              |
| `availableRequestClaims` (added this session)                   | 0.7     | 4           | 1              |

Reading: a repeat list costs the same as the first (no result reuse in the service); with one existing VP,
`createRequest` rises from 4→7 reads and 1→4 retrieves. Cost is per VP (linear). Real-network cost =
counts × per-call latency, which is **not measured and not computed here**.

Not measured: Sepolia RPC latency, Pinata/IPFS latency, MetaMask time, block inclusion, real did:ethr
resolution, frontend render time, any per-action total. The mocked order-read benchmark figures are in
`performance-gap-audit.md` and were not re-run.

## 2. Instrumentation that already exists (and how far it reaches)

- **Frontend trace** (`apps/web/src/features/blockchain/transaction-timing.ts`). Enabled by `?txTiming=1`,
  `localStorage['tracechain:tx-timing']='1'` or `window.__TRACECHAIN_TX_TIMING__`; logs in
  `window.__TRACECHAIN_TX_TIMING_LOGS__` and the console. `submitProductionTransaction` starts a trace itself
  (`production-flow.transaction.ts:67`), so **every caller of it records wallet-approval+broadcast and
  submission→mined-receipt**. `reconcileRecord` claims the pending trace (`reconcile-record.ts:25`), which is set after confirmation at
  `production-flow.transaction.ts:224` (so only flows through `submitProductionTransaction` get it), so
  flows that reconcile also record `receiptToVisibleMs` and per-attempt requests. `prepareMs` is captured
  only through `completePreparedWorkflow` (`production-flow.transaction.ts:285-286`).
- **Coverage by action (Static):**

| Action                                                                               | Trace coverage                                                                                  |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Product registration (`CreateProductBatchPage.tsx:563` → `completePreparedWorkflow`) | **Full**: prepare, wallet, mined, receipt→visible                                               |
| Ingredient registration (`ingredient-batch-transaction.ts:58`)                       | **Untraced**: calls `sendPreparedTransaction` directly, bypassing `submitProductionTransaction` |
| Custody offer create/accept (`CustodyOffersWorkspace.tsx:691-720`)                   | Wallet+mined+visible (reconciles); prepare not captured                                         |
| Order create/approve (`OrdersPage.tsx:345,383` + `reconcileRequest`)                 | Wallet+mined+visible; prepare not captured                                                      |
| Delivery release (`ShipmentsWorkspace.tsx:394` + reconciles at `:413,1391,1477`)     | Wallet+mined+visible; prepare not captured                                                      |
| Receipt confirmation (`receipt-confirmation.ts:65` → `sendPreparedTransaction`)      | **Untraced** (bypasses `submitProductionTransaction`)                                           |
| VC attachment (`orders.api.ts:616,640`)                                              | Wallet+mined only; no reconcile, so no visible time                                             |
| VP respond/verify (`InformationRequestsWorkspace.tsx:963,1170`)                      | Wallet+mined; visible time depends on the page reload                                           |

- **Server-side timing already exists on every orders-router route.** The shared `action()` wrapper
  (`orders.routes.ts:~66-77`) runs each handler inside `timeOrderRead` and sets a `Server-Timing` header with
  elapsed time, RPC transport count and duration, queue, backoff, log-scan pages, IPFS downloads and
  duration, IPFS cache hits, failover and endpoints (`read-timing.ts:56-81`). That covers custody-offer, order
  and VP routes including POST/prepare. It is **absent** from the production-flow, custody-transfer and
  ingredient-batch routers (only `orders.routes.ts`, `blockchain.controller.ts` and the CORS exposed-header
  list in `app.ts` mention it). The frontend trace stores it per request (`serverTiming` field,
  `transaction-timing.ts`) for calls made through `timedFetch`. The trace is console/`window` only; the UI
  never shows it. (`REVALIDATED_PATHS`, `orders.routes.ts:28`, only sets HTTP `Cache-Control: private,
no-cache`; it is not a read cache.)

Consequence: a live breakdown with real RPC/IPFS counts and durations per request is capturable today with no
code change for orders-router actions (§8); ingredient registration and receipt confirmation are untraced on
the wallet side.

## 3. Shared write pipeline (traced once)

1. Prepare endpoint (simulation, IPFS store, credential issue).
2. MetaMask signature and inclusion — chain time, excluded from "app-added" time.
3. Wait: `sendPreparedTransaction` (`blockchain.api.ts:332`; wait wrapper `:340-360`) or the smart-wallet batch
   path (`wallet-batch.ts:90-111`: `POLL_MS = 3000` `:11`, first status check immediate, then 3 s sleeps,
   `CONFIRM_TIMEOUT_MS = 180000` `:12`).
4. Reconcile polling (`reconcile-record.ts`): default delays `[0,1500,3000,5000,8000,12000,15000,15000]`
   (`:29`), 90 s total bound (`:27`), 10 s per attempt (`:38`).
5. Invalidation (§5 #6).
6. Page reload (`onChanged` / `load()`).

**Which reconcile reads depend on the event index?** Classified from the server code path:

| Reconcile caller                                                                               | Server read                                                                                                                 | Index-backed or live?                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Order (`request-reconciliation.ts:88` → `GET /confirmed/:orderId`, `orders.routes.ts:201-210`) | `confirmed()` reads `gateway.events('orders','OrderRequested',[id])` and matches the tx hash (`order-summaries.ts:213-222`) | **Event-index backed** (Static)                                                                                                                                          |
| Custody offers (`CustodyOffersWorkspace.tsx:698`, `getCustodyOffers()` `orders.api.ts:328`)    | `GET /custody-offers`; `listCustodyOffers` (`orders.service.ts:374`) has no `gateway.display()` wrapper                     | **Live reads** outside the cache scope (`read-model.ts:339-341` bypasses the cache when no mode is set); `REVALIDATED_PATHS` is HTTP-only; event reads inside not traced |
| Product/ingredient workflows (`production-flow.transaction.ts:309-328`)                        | re-calls `prepare()` (a POST)                                                                                               | **Probably live** (POST runs outside `withDisplayReadScope`, `display-read-cache.ts:228-229`); events inside not traced                                                  |
| VP list (`listCustodyCredentialVp`, `orders.service.ts:1434`)                                  | `CustodyCredentialVpService` gets `ordersGateway` (`app.ts:524`), a `ReadModelGateway`; no `display()` wrapper              | **Live RPC reads** per call (Static)                                                                                                                                     |

Event-index reads (`gateway.events` → `queryContractEvents`, `contract-events.ts:120-126`) **sync themselves**:
`syncContractEvents` (`:214-233`) loops `scanAll` until the index reaches `confirmedHead`, even outside any
display scope. So the lag is not "≤5 s display sync"; it is: the head is `rawHead − CHAIN_EVENT_CONFIRMATIONS`
(default **2**, `.env.example:29`, `:173-174`), the head lookup is cached for `CHAIN_EVENT_HEAD_CACHE_MS`
(default 3000 ms, `:253`), and the request blocks while a scan catches up. Scans are `eth_getLogs`, the only
"bulk" RPC class (`rpc-provider.ts:263-265`), paced at `RPC_BULK_MIN_REQUEST_INTERVAL_MS=1000` with bulk
concurrency 2. The 5 s sync interval (`display-read-cache.ts:10`, `read-model.ts:20`) applies only to cached
page-display reads. All figures are derived from configuration, not measured.

## 4. Per-action matrix (6 actions × stages)

Tag then finding; "shared" = §3 only. "NT" = not traced.

| Stage                   | Ingredient/product registration                                                                            | Custody offer create/accept                                                                                                  | Order create/approve                                                                        | Delivery release / receipt                                                         | VC attachment                                                                                                       | VP request/respond/verify                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Frontend prep           | Static: `completePreparedWorkflow`                                                                         | Static: `request()` clears scope cache on POST `orders.api.ts:81`                                                            | Static: same                                                                                | Static: same                                                                       | Static: `orders.api.ts:600`                                                                                         | Static: modal fetches unavailable claims on open `CredentialPanelWithModal.tsx:144` (added this session) |
| Backend processing      | Static: product prepare loops over links, ≥3 sequential awaits each `production-flow.service.ts:2429-2470` | Static: create = 16 awaits, **0 `Promise.all`**, ~10 sequential chain reads then one IPFS store `custody-offers.ts:572-748`  | Static: `orders.service.ts:4944-5120` 15 awaits, 0 parallel (await count is a coarse proxy) | Static: receipt prepare 3 awaits `custody-transfer.service.ts:141-214`; release NT | NT                                                                                                                  | Offline-mock §1                                                                                          |
| RPC count/duration      | Not measured                                                                                               | Not measured                                                                                                                 | Not measured                                                                                | Not measured                                                                       | Not measured                                                                                                        | Offline-mock counts §1; duration Not measured                                                            |
| Tx submit/confirm       | shared                                                                                                     | shared                                                                                                                       | shared                                                                                      | shared                                                                             | shared                                                                                                              | on-chain registry writes; shared                                                                         |
| IPFS upload/retrieve    | Static: `store()` `production-flow.service.ts:2501`                                                        | Static: `encryptAndStore` `custody-offers.ts:~730`                                                                           | NT                                                                                          | Static: `storeWorkflow` `custody-transfer.service.ts:~181`                         | NT                                                                                                                  | Offline-mock retrieves §1                                                                                |
| Credential issue/verify | Not measured                                                                                               | n/a                                                                                                                          | n/a                                                                                         | n/a                                                                                | n/a                                                                                                                 | Offline-mock CPU 3–9 ms/call, stub resolver                                                              |
| Indexer sync            | Static: shared lag; workflow reconcile may be live                                                         | Live-read list (§3)                                                                                                          | Index-backed (§3)                                                                           | NT                                                                                 | NT                                                                                                                  | VP list is live                                                                                          |
| Cache invalidation      | §5 #6                                                                                                      | §5 #6                                                                                                                        | `OrdersPage.tsx:267,423`                                                                    | §5 #6                                                                              | `invalidateOrderCaches` only                                                                                        | none server-side                                                                                         |
| Frontend refetch/render | Static: reconcile re-calls prepare per attempt `production-flow.transaction.ts:309-328`                    | Static: whole offers list per attempt `CustodyOffersWorkspace.tsx:698-720`; `getCustodyOffer(id)` exists `orders.api.ts:345` | Static: single order                                                                        | Static: `ShipmentsWorkspace.tsx:413,1391,1477`                                     | Static: `onChanged()` called right after (`CredentialPanelWithModal.tsx:511`); no reconcile for the company-role VC | Static: full list reload                                                                                 |
| Total time to success   | Not measured (Live capturable)                                                                             | same                                                                                                                         | same                                                                                        | same                                                                               | same                                                                                                                | same                                                                                                     |

## 5. Findings (ranked by structural cost; none is a confirmed bottleneck)

1. **VP list/duplicate-check re-verifies every VP on every call (Offline-mock counts + Static code path).**
   `listForActor` (`custody-credential-vp.ts:876`) retrieves the request and response from IPFS and re-runs
   wallet-proof, SD-JWT and chain reads for every SUBMITTED/VERIFIED VP, with unbounded `Promise.all`. It is
   called by `listRequests` (`:861`) **and** by `createRequest`'s duplicate check (`:706`). Its chain reads
   are live RPCs (§3 table, `read-model.ts:339-341`), and the VP routes never enter a cached scope. Measured
   (mock): 3 reads+3 retrieves per VP per list; `createRequest` 4→7 reads, 1→4 retrieves with one VP.
   IPFS retrieves are partly absorbed by the envelope cache (`encrypted-credential.store.ts:386-395`,
   `plaintextMemo :309`); chain reads are not cached on this path. The duplicate check only needs request
   references, not verified presentations. _Confirm live with the zero-gas step 0 in §8; live latency decides rank vs #2._
2. **Receipt→visible mismatch on index-backed reconcile (Static; confirm live).** Order reconcile reads the
   event index, which self-syncs to `rawHead − 2` (§3); a request can also block on an `eth_getLogs` catch-up
   scan (1 s pacing). Its schedule is the default `[0,1500,3000,5000,8000,12000,
15000,15000]`. The product/ingredient workflow budget is `[0,1500,3000,5000]` = 9.5 s total
   (`production-flow.transaction.ts:324`). Whether that budget is enough versus the confirmation depth is a
   structural question only live `receiptToVisibleMs` can answer — **not claimed as a duration.** (The `/custody-offers`
   handler, `orders.routes.ts:264-276`, does not parse `refresh`, so a refresh flag would not change that path.)
3. **Reconcile polls the whole dataset or re-runs prepare (Static).** Custody-offer reconcile fetches the full
   offers list per attempt (`CustodyOffersWorkspace.tsx:698-720`, delays `[1500,3000,5000]`, so the
   _first_ visibility check cannot happen before 1.5 s even if the data is ready), although
   `getCustodyOffer(offerId)` exists. Workflow reconcile re-invokes `prepare()` per attempt. Confirm via
   `reconcileAttempts[].requests`.
4. **Sequential independent awaits in prepare paths (Static).** Product prepare awaits chain reads link by link
   (`production-flow.service.ts:2429-2470`); custody-offer create does ~10 sequential reads
   (`custody-offers.ts:599-684`) with 0 parallelism. Cost scales with link count. Confirm by timing prepare for
   1 vs 4 ingredients.
5. **Possible stale poll from the 5 s frontend cache (Static, hypothesis).** GETs through `deduplicatedRead`
   are cached 5 s (`read-cache.ts:2`). Cleared only by non-GET `request()` (`orders.api.ts:81`) and
   `invalidateOrderCaches` (`:127-132`); receipt confirmation (`action-counts.ts:173`) does not. A page load
   during the wallet prompt could seed an entry the first poll reuses. Confirm: first reconcile attempt
   "pending" with ~0 ms duration.
6. **Broad invalidation (Static).** Every non-GET orders request clears the scope's cache
   (`orders.api.ts:81`); `invalidateOrderCaches` clears all caches unscoped (`:127-132`);
   `invalidateNavigationActions` marks every source failed and refreshes (`action-counts.ts:173-179`).
   Correctness-safe; the refetch cost per action is unmeasured.
7. **Company-role VC attachment has no reconcile (Static; narrowed).** `CredentialPanelWithModal.tsx:497-511`
   and `OptionalCompanyVcSection.tsx:615-629` call `onChanged()` directly after the receipt. The product-batch
   attachment flow _does_ reconcile (`ProductCredentialPanel.tsx:67`, `ProductBatchCredential.tsx:96`). Whether
   the first reload shows stale state depends on whether the page's read is index-backed — **not verified.**
8. **Added this session (Static + Offline-mock).** `unavailableRequestClaims` in `createRequest`
   (`custody-credential-vp.ts:692`) adds an IPFS retrieve + decrypt and chain reads (first table row; no
   pre-change baseline measured), and `availableRequestClaims` repeats it on modal open (4 reads, 1 retrieve).
   `ecosystemAdminWallet` is read once and cached (`app.ts:473-479`) — **ruled out** as repeated RPC.
   `describeIssuer` → `companyName` (`:2682`) runs per listed row via `stakeholderDirectory.resolve`
   (`app.ts:542`); its cost was not measured.

## 6. Checked and not supported / not examined

- _Per-request RPC pacing as a global floor:_ default `RPC_MIN_REQUEST_INTERVAL_MS=100` applies to normal
  reads; 1000 ms pacing applies only to `eth_getLogs` (Static).
- _Full indexer sync after a tx:_ **not found in the code read** (`lastProcessedBlock` tracking exists in
  `contract-events.ts`). I did not trace what `invalidateNavigationActions` → `entry.refresh(true)` triggers
  server-side, nor when a `reset` index update fires — so this is **not ruled out**.
- _did:ethr resolution per verification:_ not examined; the mock stubbed the resolver. Real cost **Not
  measured**.
- Delivery-release and VC-attachment backend prepare, and receipt confirmation beyond the 3-await prepare:
  **not traced.**

## 7. Implemented but ineffective or unverified

- **Frontend 5 s TTL**: cleared by write-triggered invalidations and possibly stale for reconcile (#5, #6).
- **Transaction trace**: wired through `submitProductionTransaction` and reconcile, but invisible in the UI,
  absent for ingredient registration and receipt confirmation, and `prepareMs` only for workflows.
- **Display read cache / read model**: used by page reads only (`withDisplayReadScope` callers:
  `production-flow.service.ts:842,985`, `ingredient-batch.service.ts:729`,
  `product-traceability.service.ts:98`; `ReadModelGateway.display` in order summaries). The VP and
  custody-offer-list endpoints do not use them.
- Multicall and incremental indexing: not re-verified on write paths here.

## 8. Live measurement plan (needs the user's wallet)

Caveats: (1) this session's changes may not be deployed (the working tree is clean, but whether they were pushed and
redeployed to `tracechain-web.onrender.com` is unknown); finding #8 (the claim-availability checks) cannot be measured there. (2) Steps 1–6 are real Sepolia
transactions that create records and spend gas. (3) Before them, perform one action and confirm
`window.__TRACECHAIN_TX_TIMING_LOGS__` exists on the Render build.

**Step 0 (no gas, no new records):** sign in as a company that has several SUBMITTED/VERIFIED VP requests, open
Information requests, and read the `Server-Timing` header of `GET /api/orders/credential-vp` (browser
Network tab). It reports real RPC transports and duration, IPFS downloads and cache hits for the
re-verification loop (finding #1). The committed code already contains that loop (`listForActor` calls
`verifyPresentationPayload` per SUBMITTED/VERIFIED VP at HEAD), so the deployed build should show it if the Render
deploy includes that commit. Reload once more to see the warm figure. Step 0 needs VPs that already exist on
the deployed data; if none exist, do action 6 first, then step 0.

With `?txTiming=1`, copy `window.__TRACECHAIN_TX_TIMING_LOGS__` after each action:
1. create a product batch with 3 ingredients (fullest trace: prepare, wallet, mined, visible);
2. create and accept one custody offer;
3. create or approve one order;
4. release a delivery;
5. attach a Company Role VC;
6. respond to and verify one VP request.

Ingredient registration and receipt confirmation are untraced on the wallet side (they bypass
`submitProductionTransaction`) and their routers emit no `Server-Timing`, so only browser Network-tab
timings exist for them. Do not share cookies or a full HAR.

## 9. Recommended fixes, ranked (not implemented; savings deferred to live numbers)

1. Route ingredient registration and receipt confirmation through the existing trace, add Server-Timing to the production-flow/custody-transfer routers, and surface the trace summary (prerequisite for any claim).
2. `listForActor`: cheap reference-only path for the duplicate check; memoize verified results by
   `(requestId, responseHash, revocation state)`; bound concurrency.
3. Reconcile with single-record reads, no `prepare()` re-run, and cache clearing on receipt.
4. Parallelize independent chain reads in custody-offer create and product prepare (bounded).
5. Add a reconcile step after Company Role VC attachment if the page read is index-backed.
6. Narrow `invalidateOrderCaches` to the affected resources.

Expected improvement: **not stated** — no live latency exists. Item 2's effect is measurable offline as read
and retrieve counts (§1) and should be re-measured the same way after any change.

---

# Part B — `GET /api/orders/custody-offers`: why 22 RPC transports (6.31 s)

Source of the profile: user-supplied DevTools `Server-Timing` for the custody-offers request (user says all
pages are slow; load type "all"). **Live (user-reported):** total 6.31 s, RPC 22 transports / 6.14 s, queue
1.32 s, backoff 0, log scans 0, IPFS downloads 0, IPFS cache 11 hits, failover no. Number of offers and VPs
on that account, and the Render values of `RPC_READ_CONCURRENCY`, `RPC_MIN_REQUEST_INTERVAL_MS`,
`RPC_BATCH_MAX_COUNT`, `RPC_MULTICALL_ENABLED`, were **not provided** and are unknown.

## B1. What the live numbers already prove

- Scans and IPFS are not the cost: the 6.3 s is RPC. 6.14 s / 22 ≈ 280 ms per transport (derived).
- RPC sum (6.14 s) ≈ elapsed (6.31 s). `docs/DEPLOYMENT.md` says durations are sums that overlap, so a sum
  about equal to elapsed means the transports ran almost one after another (dependent waves, or concurrency
  effectively 1). That points at call *structure*, not slow individual calls. Queue (1.32 s) must not be added
  to RPC (documented).
- Server-Timing carries totals only: per-call method and duration are **not available live** and are not
  invented here.

## B2. Request call tree (Static, file:line)

`GET /custody-offers` (`orders.routes.ts:264`) → `action()` → `OrdersService.listCustodyOffers`
(`orders.service.ts:374`). It runs three things in parallel, with **no `display()` cache scope**, so
`ReadModelGateway.read` (`read-model.ts:339-341`) passes every call straight to the live gateway (no cache; in-flight dedup only exists in `cached` mode, `:355`):

1. `offers().list` (`custody-offers.ts:376`): `gateway.events('custodyOffers','CustodyOfferCreated')` (event
   index, no RPC), then **all** of the actor's offers (the web client calls it without paging,
   `orders.api.ts:328`; default page size only applies when a page param is sent), 8 at a time
   (`OFFER_LOOKUP_CONCURRENCY`, `:28`). Per offer `lookup` (`:150`) — **Offline, gateway-level, measured on
   one on-chain offer: 4 reads** = `custodyOffers.getOffer`, `products.getProduct`, `orders.locationOwner` ×2
   (+1 IPFS retrieve; registration comes from the event index).
2. `listCustodyVpForSession` → `custodyCredentialVp.listRequests` → `listForActor`
   (`custody-credential-vp.ts:876`): re-verifies every SUBMITTED/VERIFIED VP (Part A finding #1: 3 reads +
   3 IPFS retrieves each, measured offline). The error is swallowed (`.catch(() => [])`,
   `orders.service.ts:372`), so this cost is paid even when its result is empty.
3. `this.session()` (auth/authorization reads; **not traced**).

Then per offer, 8 workers, `offerView` (`orders.service.ts:293`), all `gateway.read` (live):

| Call | Reads | Note |
|---|---|---|
| `offerBatchSummary` (`:285`) | 1 (`ingredients.getBatch` or `products.getProduct`) | **repeats** lookup's `getProduct` for the same batch |
| `resolveIngredientCredential` (`custody-credential-vp.ts:281`, kind 1) | 3 (`getBatch` again, `getCredential`, `isCredentialValid`) | batch read a 3rd time |
| `resolveProductCredential` (`:340`, kind 2) | `getProduct` again + 1 IPFS retrieve | 3rd read of the product |
| `createCompanyCredentialResolver` ×2 (`company-credential-attachment.ts:23`) | 0 or 2 each (`getCredential`, `isCredentialValid`) | per-request memo by wallet+role+credential only |
| `locationDetails` ×2 (`:1608`) | 2 each (`locationDetailsHash`, `locationDetailsCid`) + IPFS retrieve | the likely source of IPFS hits; same location re-read per offer |
| `directory.resolveMany` | not traced | |

So per offer ≈ 4 (lookup) + ~9–13 (view) = **~13–17 logical reads (Static estimate; only the 4 is measured)**,
with the same batch read 3× and no sharing across offers or across concurrent endpoints.

## B3. Why logical reads become 22 transports, and why 1.32 s of queue

- **Multicall merges only inside a 15 ms window** (`multicall-reads.ts:~119-123`) and only for allow-listed
  selectors (`:13-84`). The per-offer work is dependent waves: lookup, then `offerView`, and inside `createCompanyCredentialResolver`
  `getCredential` is awaited before `isCredentialValid`, while `locationDetails` runs after the first
  `Promise.all`. Each wave becomes ≥1 transport, so deeper chains mean more transports, not fewer.
- **`isCredentialValid(bytes32)` is not in the Multicall allow-list** (the list has `effectiveStatus`,
  `getCredential`, but not `isCredentialValid`), so each call is its own `eth_call` transport (Static; read
  from `multicall-reads.ts:13-84`). It is called for every ingredient offer (`custody-credential-vp.ts:~305`) and every attached company credential.
- **One extra `eth_blockNumber` per GET** to pin reads to a confirmed block (`rpc-provider.ts:733-760`,
  `pinsConfirmedReads`), plus a one-time Multicall code check (`multicall-reads.ts:~151`).
- **Start spacing and the timing misfit.** The scheduler starts at most one transport per
  `minRequestIntervalMs` (default 100 ms; `rpc-provider.ts:1160-1166`). That floor alone does **not** explain the
  live numbers: RPC sum 6.14 s ≈ elapsed 6.31 s (non-RPC ≈ 0.17 s) means the transports barely overlapped, yet a
  queue of 1.32 s (~60 ms per transport) means they were ready and waiting for a slot. A pure serial await chain
  would show near-zero queue; real concurrency 4 would make the RPC sum exceed elapsed. The pattern fits
  **effective concurrency ≈ 1**. A k(k−1)/2 × 100 ms model I considered does **not** match and is dropped.
  What I verified: the code default is `RPC_READ_CONCURRENCY=4` (`rpc-provider.ts:1188`,
  `blockchain-env.ts:34`), so a value of 1 would have to come from Render's environment; and
  `MulticallReads.flush()` (`multicall-reads.ts:~166-215`) sends its groups (per block, chunks of 32) one after
  another with `await`, so multiple groups in one flush are serial. Which of these (or something I did not find)
  serializes the transports is **unresolved**; Render's `RPC_READ_CONCURRENCY` is the first thing to check.
  If concurrency is effectively 1, each transport removed saves about 280 ms (derived), which makes the
  dedup and allow-list items in B5 the right levers. If instead the structure is a long await chain,
  parallelizing independent awaits comes first.
- The user ruled out blindly raising concurrency; the lever is fewer transports. If Render sets concurrency 1, restoring the documented default of 4 is a configuration correction backed by evidence, not a blind increase — decide after item 1 of B5.
- Batching: `RPC_BATCH_MAX_COUNT=1` in `.env.example` (code default 10, `rpc-provider.ts:1191`). Render's
  value decides whether non-Multicall calls batch; run `npm run benchmark:orders` in the Render shell for
  `aggregationConfirmed`, `multicallBatches`, `multicallReads` (no gas, no writes).

## B4. Answers to the nine questions

1. **Every RPC op:** B2 table (logical) — per-transport trace **not captured** (no live per-call data).
2. **Method / purpose / duration / caller:** method and caller from B2; duration not available per call.
3. **Indexer content:** `contract-events.ts` stores **raw logs per contract** (`lastProcessedBlock`, `logs`);
   there is **no derived read model for custody offers**. `ReadModelGateway`/`display-read-cache` cache
   per-call results only when inside `display()`/`withDisplayReadScope`, and this route is not (callers:
   `order-summaries.ts:74,100`, `action-summary.ts:178`, `orders.service.ts:2981`, production-flow
   `:842,985`, `ingredient-batch.service.ts:729`, `product-traceability.service.ts:98`).
4. **Repeated reads of unchanged state:** batch/product read up to 3×/offer; location details re-read per
   offer; credentials per company only within one request; nothing persists between requests on this route.
5. **Duplicates across concurrent endpoints:** `actionCounts` also calls `offers().list(sessionId)`
   (`orders.service.ts:140`), i.e. the same 4 reads per offer; it is memoized by `actionSnapshots` (hit rate
   not measured). Sibling-request Server-Timings were not provided, so cross-endpoint duplication is **not
   measured**.
6. **Effectiveness:** Multicall exists and is allow-listed but misses `isCredentialValid`; dependent waves
   defeat batching; whether Render batches at all is unknown (B3). In-flight dedup is disabled on this route
   (no mode set). Concurrency controls are effective but the 100 ms start gate bounds throughput.
7. **1.32 s queue:** B3; consistent with transports waiting on a single slot, cause unresolved, derived not measured.
8. **Event-driven incremental update:** possible and partly built — `display-read-cache` already refreshes
   recently read entries after an index update (`extractLogIdentifiers`, `MAX_REFRESH_PER_UPDATE = 32`,
   `display-read-cache.ts:14`). The custody-offers route does not use it. `CustodyOfferCreated` and offer
   state events give the offer id to invalidate.
9. **Post-action refresh:** after a custody-offer action the frontend reconciles by calling
   `getCustodyOffers()` (the whole list, `CustodyOffersWorkspace.tsx:698-720`) at +1.5/+4.5/+9.5 s, and every
   write clears the frontend cache (`orders.api.ts:81`). Each attempt is therefore a full ~22-transport load
   (Static; count is the user's live figure for one load, not a measured per-attempt value).

## B5. Prioritized plan (no changes made yet)

Constraints kept: chain stays authoritative; IPFS stays encrypted; no SQL/NoSQL; no raised concurrency; fresh
reads stay for `respond/verify/action/prepare`.

1. **Measure first (small, safe):** add a per-transport debug log (method, selector, Multicall count, caller
   label) behind an env flag, and ask for the sibling requests' Server-Timing plus the offer/VP counts and
   Render's RPC env values. Run `npm run benchmark:orders` on Render. *Without this the ranking below is
   structural, not measured.*
2. **Stop re-reading within one request (low risk):** pass `shared` per-request memo for batch/product/location
   details into `lookup` and `offerView` (the same `getProduct` is read up to 3×; the same location per
   offer); expect fewer logical reads, count verifiable offline.
3. **Add `isCredentialValid(bytes32)` to the Multicall allow-list** (read-only selector, same pattern as
   the others) — removes one transport per credential, verifiable offline by `multicallReads`.
4. **Do not verify VPs just to build the credential panel in the offers list:** use references/status for the
   panel and verify only on the detail view or `verify()`; or cache verified summaries keyed by
   `(requestId, responseHash)` and drop them on registry events and on credential revocation/validity events.
   **Security caution:** a cached "VERIFIED" that outlives a revocation is a regression; revocation events
   must invalidate, and `verify()`/`respond()` keep fresh reads.
5. **Run the list inside the existing display-read scope with event invalidation** (`withDisplayReadScope`)
   so unchanged offers are served from cache and only offers named by new confirmed events are re-read.
6. **Reconcile with `getCustodyOffer(offerId)`** (exists, `orders.api.ts:345`) instead of the full list, and
   page the list (pass `page/pageSize` from the UI).
7. **Share work between concurrent endpoints:** reuse the action-counts snapshot's offer lookups.

Expected improvement: **not stated** — only the logical read count per offer is measurable offline; transport
and time effects need item 1.


## B6. Cross-page costs ("all pages are slow")

- **VP re-verification is paid on more than the custody list.** `listForActor`/`listRequests` is called from
  `orders.service.ts:377` (custody list), `:420` (single offer), `:431` (after create), `:446` (after act),
  `:3923` (`state()`, the orders page state) and `custody-credential-vp.ts:706,861` (VP create and list).
  Every one re-retrieves and re-verifies every SUBMITTED/VERIFIED VP with live chain reads (Part A #1, 3 reads
  and 3 retrieves per VP measured offline). `orders.service.ts:377` and `:420-431` swallow its errors.
- **Per-GET block pin:** every timed GET spends one `eth_blockNumber` transport (`rpc-provider.ts:733-760`);
  at ~280 ms per transport and serialized, that is a fixed cost on every page (derived).
- **Session/authorization:** `getSession` is called up to three times in `listCustodyOffers`; authorization
  reads are memoized for `authorizationCacheMs` (`auth.service.ts:~346-352`), so repeated calls are cheap when
  cached; the cold cost was not traced.
- **Navigation counts:** `actionCounts` calls `offers().list` (same 4 reads per offer) on page changes.
- Not measured: other pages' Server-Timing; they were not provided.

## B7. Needed from the user to settle the ranking

Render's `RPC_READ_CONCURRENCY`, `RPC_MULTICALL_ENABLED`, `RPC_BATCH_MAX_COUNT`,
`RPC_MIN_REQUEST_INTERVAL_MS`; the number of custody offers and VPs on that account; Server-Timing for the other
requests in the same page load; and `npm run benchmark:orders` output from the Render shell (no gas). Only the
lookup step of this route (4 reads per offer) was measured; the `offerView` part is a static estimate.
