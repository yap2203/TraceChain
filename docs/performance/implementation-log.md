# Implementation log

## 1. Display-only VP verification memo
- `apps/api/src/modules/orders/custody-credential-vp.ts`: `verifyForDisplay`, `displayVerifications`,
  `clearDisplayVerifications`; used by `listForActor` only.
- Before: every list (custody list, single offer, orders state, VP list, `createRequest` duplicate check)
  re-retrieved and re-verified every SUBMITTED/VERIFIED VP. After: one verification per (requestId,
  responseHash) for up to 30 s; only definite outcomes cached; cleared on any confirmed event-index update;
  credential `exp` re-checked per hit. `verify()`, `respond()`, `getMaterial()` never use it.
- Security: staleness for display ≤ 30 s or the next event; `createRequest`'s duplicate check uses the same
  display result (same semantics as before, fresher than the cache window). Remaining limitation: a revocation
  not yet seen by the event index can show for ≤ 30 s on display lists.
- Tests: new regression test; test fixture setters clear the memo like a confirmed event does.

## 2. Display routes through the read model
- `orders.service.ts`: `listCustodyOffers` (+`refresh`), `getCustodyOfferForDisplay`, `listCustodyCredentialVp`
  now run in `gateway.display`; the live logic is `listCustodyOffersLive` / `getCustodyOffer` (unchanged, still
  used by actions). `orders.routes.ts` passes `?refresh=1`.

## 3. Multicall allow-list (`multicall-reads.ts`)
- Added `isCredentialValid(bytes32)`, `isValidCompanyRoleCredential(bytes32,address)`,
  `isAuthorized(address,uint8)`, `credentialHashOf(address)`: all `view`, explicit args, no `msg.sender`
  (CredentialRegistry.sol:162,175; StakeholderRegistry.sol:519,549).

## 4. Shared head lookup (`rpc-provider.ts`, `MultiRpcProvider.headBlock`)
- Pinned page reads share one `eth_blockNumber` per `CHAIN_EVENT_HEAD_CACHE_MS` (3 s default; 0 on local).

## 5. Frontend reconcile (`CustodyOffersWorkspace.tsx`, `orders.api.ts`)
- Reconcile reads `getCustodyOffer(offerId, {refresh:true})`, treats 404 as pending, replaces only that offer in
  state. `completePreparedWorkflow` still re-calls `prepare()`: it is how the server reports the next step of a
  multi-transaction workflow, so it was not changed.

## 6. Diagnostics (earlier): `RPC_TRANSPORT_LOG` (see docs/DEPLOYMENT.md).

## 7. Reviewer follow-ups (custody-credential-vp.ts, rpc-provider.ts)
- `createRequest` duplicate check verifies fresh (`listForActor(actor, true)`); memo writes are skipped if an event
  cleared the memo during the await (epoch); memo key includes `responseCid`; `headBlock` forgets an empty reply.

## 8. More display lists on the display read cache
- `production-flow.service.ts`: `listEvidence`, `listDistributors`, `listDistributorInventory`, `listRetailers`
  now wrap `*Live` bodies in `withDisplayReadScope` (same pattern as `listIngredients`). Cache is invalidated by
  chain events; actions and submit-time validation still use the live gateway.
- `custody-transfer.service.ts`: `listDiscrepancies` (admin display). `getTransfer` left live: it returns private
  details that gate custody actions.

## 9. Narrower frontend invalidation
- `invalidateOrderCaches()` no longer drops cached public traceability results (`product-traceability:` keys);
  `invalidateReadCache(scope?, exceptKeyPrefixes?)`. Everything else still clears, deliberately: an order action can
  change inventory, shipments and evidence lists. Test: `read-cache.except.test.ts`.

## 10. Information requests, head-block test, registration typo
- `GET /information-requests` now display-cached with `?refresh=1` (`orders.service.ts informationRequests`/`Live`,
  `orders.routes.ts`); the page's Refresh buttons pass refresh, initial load uses the cache.
- Test `rpc-provider.test.ts` "shares one eth_blockNumber lookup…": one lookup shared inside the window, retry
  after an empty reply (a first attempt that passed even with the cache off was discarded).
- `RegisterCompanyPage.tsx`: `form.wallet` -> `data.wallet` (committed typo; threw after confirmation and failed two
  existing web tests). Registration test passes alone; it timed out once in a full parallel run.

## 11. Evaluated and deliberately not changed
- Custody-offer list pagination: tabs, search and duplicate guards need the whole list, so paging needs server-side
  filtering and counts (a UI behaviour change). Per-offer cost is now removed by the display cache and VP memo.
- Wider invalidation: an order action can alter inventory, shipments and evidence lists; clearing is kept.
- Polling: only two `setInterval`s exist and both are local clock ticks (no network).
- `recall`, `confirmedOrder`, `availableCustodyVpClaims`, `getTransfer`, `reviewEvidence`: stay live (security or
  post-action reads).

## 12. Gateway reads behind the display cache
- `production-flow.gateway.ts`: `getEvidenceRequest`, `getInventory`, `getTransfer`, and the per-account `roleOf` in
  `listActiveStakeholders` now use `cachedDisplayRead` (key = chain:contract:method:args). `cachedDisplayRead`
  bypasses the cache outside a display scope, so actions and validation still read live.
  Without this the display wrappers added in section 8 would have had no effect for these lists.
- `custody-transfer.gateway.ts`: `getDiscrepancy` likewise.
- Left live on purpose: blockchain admin lists (applications, credentials, role and personal permissions): admin only,
  and a displayed permission must not lag a granted change.

## 13. Correction after review
- The cached `roleOf` in `listActiveStakeholders` was reverted: production-flow registers event sync for credential,
  ingredient, evidence, product and custody contracts but not the stakeholder registry, so it would never invalidate.
- Authorization traced: `getAccess` reads the stakeholder and credential contracts directly; `requireSession` and
  `authorizedSession` use the stored session. None use `cachedDisplayRead`.

## 14. Custody-offer list: server tab filter and paging (sender view)
- `orders.service.ts listCustodyOffersLive`: with `tab` set, takes every offer's status (cached lookups), filters the
  tab, sorts newest first, slices the page, then hydrates only that page; `pagination` carries `total` and
  `counts: {current, history}`. `orders.routes.ts` reads `?tab=current|history`.
- `CustodyOffersWorkspace.tsx`: sender view fetches `{tab, page, pageSize}` unless a search is typed (then the full
  list, filtered locally as before); `PaginationBar` drives server pages; `renderOffers` is shared by both paths; a
  linked `?offerId=` outside the page is fetched with `getCustodyOffer`.
- Not paged: the Distributor (receiver) view, for the reason in completion-audit.md Task 10.

## 15. Post-action reconciliation across all pages
Cause found by reading the code (not measured): after any confirmed write, every list read re-read **everything live**
(`getOrders` set `refresh=1` on the first read of each view; reconcile loops passed `refresh:true`), so each attempt
rebuilt whole lists record by record; custody-handoff reconcile also fetched the full offers list and full state per attempt.
- New read mode `sync` (`read-model.ts display`, `display-read-cache.ts` mode `synced`): forces the event index to catch
  up (at most once a second), then serves every record the new events did not invalidate. Live (`1`) is unchanged and
  stays for manual Refresh buttons. Test: `read-model.test.ts` "sync mode forces the event sync…".
- `orders.routes.ts` `GET /` accepts `refresh=sync`; `refreshMode()` maps `1`/`sync` for custody offers, offer detail,
  information requests and credential-vp; production-flow and custody-transfer controllers honour `?refresh=1|sync` on any GET.
- Web: `getOrders` sends `sync` after a write (order lists keep `1`), reconcile sites in OrdersPage and ShipmentsWorkspace use
  `sync`; `noteWrite`/`refreshAfterWrite` (read-cache.ts) add `refresh=sync` for 10 minutes after the session's own write to
  production-flow, orders display lists and discrepancy reads (test: read-cache.except.test.ts, orders-fresh-read.test.ts).
- ShipmentsWorkspace custody handoff: each attempt reads one offer (`getCustodyOffer`, refresh); the full lists load once after.
- Post-action reloads in InformationRequestsWorkspace and CustodyOffersWorkspace now ask for fresh data (`load(true)`).
- Not changed: the retry schedule (`[0,1500,3000,5000,8000,12000,15000,15000]`). The floor is the confirmation depth
  (`CHAIN_EVENT_CONFIRMATIONS`, default 2): a write is readable once the head is two blocks past it. Lowering it is an
  operations choice with reorg trade-offs, not made here.
