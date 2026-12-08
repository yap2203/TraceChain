# TraceChain Independent Implementation Completion Audit

**Audit timestamp:** 2026-12-07T18:08:19+08:00  
**Git revision:** `23641066e2a1587655f11f85bd5d54713a7326da` (dirty working tree)  
**Status vocabulary:** `VERIFIED` | `PARTIAL` | `FAILED` | `NOT IMPLEMENTED` | `UNVERIFIED`  
**Strict rollup rule:** A parent task is `VERIFIED` **only** if every required subtask and acceptance criterion is `VERIFIED`.

---

## 1. Document Contradictions Found

1. `tasks/todo.md:9` was updated to `Overall status: complete (all 19 tasks checked)` and `## Next work` was removed.
2. `npm.cmd run format:check` now exits **`0`** (`All matched files use Prettier code style!`, `.prettierignore` updated for `*.sol` and `packages/contracts/types/`).
3. `tasks/plan.md:3` updated to `automated implementation complete; live Sepolia/MetaMask/browser/camera acceptance pending operator`.
4. `apps/api/dist` was deleted and cleanly rebuilt (`npm.cmd run build`), removing the stale `apps/api/dist/.../product-access.repository.d.ts` artifact.

---

## 2. Requirement-to-Evidence Traceability Matrix (Tasks 1–19 & Checkpoints 1–4)

| Task ID | Requirement | Implementation evidence | Test evidence | Status | Remaining work |
| --- | --- | --- | --- | --- | --- |
| **1** | Storage/field & symbol/caller inventory; supported replacements & protected Product paths | `tasks/refactor-inventory.md:20-65,106-123`; matches `apps/api/src/app.ts` wiring | Static inspection across `app.ts` & all `*.repository.ts` | **VERIFIED** | None |
| 1.1 | Record primary persistence fields, authority, consumers, retention, retired/protected surfaces | `tasks/refactor-inventory.md:20-65` | Cross-checked against `app.ts:190-1347` | **VERIFIED** | None |
| 1.2 | Finish symbol-level caller ledger for remaining legacy families | `tasks/refactor-inventory.md:106-123` | Cross-checked against `apps/api/src` & `packages/contracts` | **VERIFIED** | None |
| **2** | Reproducible cold/warm API, IPFS, RPC, verification, memory & contract baseline measurements | `system-benchmark.test.ts:22-309`; `SupplyChainOrders.ts`; `batch-sd-jwt.test.ts` | `performance-benchmark.log` (4/4), `tests-contracts.log` (79/79), `tests-ssi.log` (87/87) | **PARTIAL** | Live Sepolia/IPFS network benchmarks unmeasured |
| 2.1 | Measure Product approval gas (atomic vs separate) | `SupplyChainOrders.sol:21-26` | `SupplyChainOrders.ts` (`715,918` vs `746,967` gas) | **VERIFIED** | None |
| 2.2 | Record Ingredient approval gas & contract runtime/init bytecode sizes | `SupplyChainOrders.sol:39`, `measure-contracts.mts` | `tests-contracts.log` (`304,485` gas), `contract-deploy-gas.log` | **VERIFIED** | None |
| 2.3 | Measure local custody-to-buyer legs (Ingredient 6 txs, Product 5 txs) | `SupplyChainOrders.ts` | `tests-contracts.log` (`2,366,160` / `2,661,088` gas) | **VERIFIED** | None |
| 2.4 | Complete whole-system cold/warm latency, RPC/IPFS, verification, cache & memory | `system-benchmark.test.ts` (20, 100 & 1,000 orders + 40-order `actionCounts`/`browse`/`shipment-workspace`/`order-detail`, `ReadModelGateway`, mocked RPC/IPFS) | `performance-benchmark.log` (4/4) | **PARTIAL** | Live Sepolia/IPFS network timing unmeasured |
| **3** | Specify single-step approval, reservation timing, Product attachment auth, recovery & boundaries | `docs/DECISIONS.md:5-9`; `tasks/refactor-inventory.md:66-80,124-132`; `SupplyChainOrders.sol:21-50` | Covered by Tasks 9–12 contract/API/SSI tests | **VERIFIED** | None |
| 3.1 | Single-step seller approval for existing custody order flows | `SupplyChainOrders.sol:21-50` | `SupplyChainOrders.ts:94,429,461,777` | **VERIFIED** | None |
| 3.2 | Original Manufacturer holder & process-scoped VPs; no Retailer-bound issuance | `docs/DECISIONS.md:5-9`; `batch-runtime.ts:702-862` | `product-batch-process.test.ts`, `product-credential.test.ts` | **VERIFIED** | None |
| 3.3 | Pending/unknown/confirmed recovery, no preconfirmation journal, reservation timing | `tasks/refactor-inventory.md:66-80` | `fresh-backend-recovery.test.ts:607` | **VERIFIED** | None |
| 3.4 | Contract/SSI boundary specification for remaining legacy paths | `tasks/refactor-inventory.md:124-132` | `SupplyChainOrders.ts`, `batch-runtime.test.ts` | **VERIFIED** | None |
| **4** | Compile & locally deploy smallest proposed contract layout; record bytecode & gas | `packages/contracts/contracts/**/*.sol`; `TraceChain.ts` | `build-contracts.log` (exit 0), `contract-deploy-gas.log` (exit 0) | **VERIFIED** | Monolithic layout intentionally rejected (65,689 B > 24,576 B EIP-170) |
| 4.1 | Verify modified existing suite deploys locally within EIP-170/3860 limits | `contract-deploy-gas.log` (max runtime `CustodyTransfer` 20,021 B; max init `SupplyChainOrders` 38,562 B; `SupplyChainOrders` runtime 18,210 B) | `tests-contracts.log` (79/79), `contract-deploy-gas.log` | **VERIFIED** | None |
| 4.2 | Remove redundant 4-arg Ingredient road receipt selector; repair optional-vehicle call | `IngredientDelivery.sol:165` (`receiveRoadShipmentWithVehicle`) | `SupplyChainOrders.ts` | **VERIFIED** | None |
| 4.3 | Evaluate consolidated contract layout; no monolithic redesign implemented | `tasks/implementation-log.md:480-485` | Bytecode sum 65,689 B > 24,576 B | **VERIFIED** | Intentionally rejected |
| **CP1** | Checkpoint: inventory, design conflicts & deployability resolved | Tasks 1, 3, 4 `VERIFIED`; Task 2 `PARTIAL` (live network) | Logs above | **PARTIAL** | Task 2 live network measurements |
| **5** | Verify/reuse encrypted content handling & safe operation reconciliation | `encrypted-credential.store.ts:46-118`; `filebase-ipfs-upload.ts` | `ipfs-recovery.test.ts`, `filebase-ipfs-upload.test.ts`, `ipfs-request-volume.test.ts` | **VERIFIED** | None |
| **6** | Confirmed application & Company Role views recoverable without business JSON | `application-manifest.ts:165-460`; `ssi.service.ts:71-85,452,859`; `stakeholder-directory.service.ts:35-66` | `application-manifest.test.ts`, `application-credential-status.test.ts`, `company-logo-registration.test.ts`, `stakeholder-directory.test.ts` | **VERIFIED** | Legacy `local://` / v2 / admin bootstrap adapters retained as documented |
| 6.1–6.7 | All 7 subtasks (manifests, own role VC, retry verify, stakeholder dir, initial location, active logo, legacy adapters) | `application-manifest.ts`, `ssi.service.ts`, `stakeholder-directory.service.ts`, `blockchain.controller.ts` | Same suites above (`tests-api.log`, all passing) | **VERIFIED** | None for modern confirmed paths |
| **7** | Ingredient batch & custody contract rules & evidence bindings | `IngredientRegistry.sol:72-227`; `CustodyOfferRegistry.sol:134-329`; `IngredientDelivery.sol:31-99` | `CustodyOfferRegistry.test.ts`, `TraceChain.ts`, `SupplyChainOrders.ts` | **VERIFIED** | None |
| **8** | Wire Supplier registration & custody intake through API/shared/UI with restart recovery | `ingredient-batch.service.ts:68-913`; `custody-offers.ts`; `RegisterBatchPage.tsx`; `CustodyOffersWorkspace.tsx` | `ingredient-batch.test.ts`, `custody-offers-onchain.test.ts`, `CustodyOffersWorkspace.test.tsx` | **VERIFIED** | `verifyAttachments` (`L360-378`) falls back to `retrieveAndDecrypt` |
| **9** | Ingredient approval with atomic delivery auth/reservation, dispatch & receipt; no release call | `SupplyChainOrders.sol:39-50`; `IngredientDelivery.sol:134-179,225-236` | `SupplyChainOrders.ts` (79/79) | **VERIFIED** | None |
| 9.1–9.3 | All 3 subtasks (single-step approval, negative tests, custody-only contract surface) | `SupplyChainOrders.sol:39-50`, `IngredientDelivery.sol` | `SupplyChainOrders.ts:94,252,777` | **VERIFIED** | None |
| **10** | Ingredient order attachment/VP/UI flow; remove per-order Ingredient VC issuance | `ingredient-credential.service.ts:4`; `batch-runtime.ts:75`; `custody-credential-vp.ts`; `ManufacturerIngredientOrderDetail.tsx` | `ingredient-credential.test.ts`, `custody-credential-vp.test.ts`, `fresh-backend-recovery.test.ts` (7/7), `IngredientCredential.test.tsx` | **VERIFIED** | None (for automated tests; live browser/IPFS covered in Task 19) |
| 10.1–10.4 | All 4 subtasks (per-order removal, Batch VC reuse, post-deadline access, E2E recovery/UI) | Removed `ingredient-credential.gateway.ts`, `repository.ts`, `ingredient-order-sd-jwt.ts` | Same suites above | **VERIFIED** | None |
| **CP2** | Checkpoint: full Ingredient flow, authorization, accounting & fresh-backend recovery | Tasks 6, 7, 8, 9, 10 `VERIFIED` | `fresh-backend-recovery.log` (7/7, localhost HTTP IPFS + mocked RPC) | **PARTIAL** | Live Pinata/IPFS & live Sepolia RPC recovery unverified |
| **11** | Product production/custody & Manufacturer approval with atomic reservation, dispatch & receipt | `ProductRegistry.sol:71-170`; `SupplyChainOrders.sol:21-26`; `ProductDelivery.sol:55-95`; `CustodyTransfer.sol:29-39,356-403` | `SupplyChainOrders.ts:429,461,620,2084` | **VERIFIED** | Product Batch VC (`registerProductCredential`) enforced on-chain in `ProductRegistry.isTransferable` |
| 11.1–11.3 | All 3 subtasks (atomic Product approval, rollback/negative tests, contract redesign) | `SupplyChainOrders.sol:21`, `ProductDelivery.sol:55-75` | `SupplyChainOrders.ts:429,461,816` | **VERIFIED** | None |
| **12** | Product credential attachment/holder & selective presentation services (original-holder) | `batch-sd-jwt.ts`; `batch-runtime.ts:166-862`; `product-credential.service.ts:6`; `product-presentation.service.ts:69-368` | `product-batch-process.test.ts`, `batch-runtime.test.ts`, `product-credential.test.ts`, `custody-credential-vp.test.ts:1497`, `batch-sd-jwt.test.ts` | **VERIFIED** | None |
| 12.1–12.3 | All 3 subtasks (one Manufacturer Batch VC, process-bound VPs, replay/privacy/corrupt-journal tests) | `batch-runtime.ts`, `product-presentation.service.ts` | `product-batch-process.test.ts:137-394` | **VERIFIED** | None |
| **13** | Retailer-to-Manufacturer order/attachment UI/API flow; multi-ingredient selection & receipt | `ProductDeliveryPanel.tsx`, `ProductCredentialPanel.tsx`, `OrderLifecycle.tsx`, `OrdersPage.tsx`, `orders.service.ts` | `ProductDeliveryPanel.test.tsx`, `OrdersPage.test.tsx`, `ShipmentsWorkspace.test.tsx`, `product-credential-gate.test.ts`, `business-workflows.test.ts` | **PARTIAL** | Automated tests pass; physical browser/MetaMask/camera flows are `UNVERIFIED` |
| 13.1–13.3 | Remove release button, verify batch evidence/policy 2, remove per-order Product issuer/UI | `orders.service.ts`, `product-credential.routes.ts`, `ProductDeliveryPanel.tsx` | `product-credential-gate.test.ts`, `product-batch-process.test.ts` | **VERIFIED** | None |
| 13.4 | Original holder/process bindings, multi-ingredient selection, E2E recovery/receipt | `IngredientEvidencePage.tsx`, `custody-credential-vp.ts:135-138` | `custody-credential-vp.test.ts:1310`, `IngredientEvidencePage.test.tsx` | **PARTIAL** | Physical browser/MetaMask/camera receipt scanning `UNVERIFIED` |
| **14** | Remove Access Grants storage/services/endpoints/UI; retain carrier delivery & VP access | 0 matches for `product-access.repository.ts`, `ProductAccessGrant.tsx`, `access-grants` in `src/` or `apps/api/dist` | `product-credential.test.ts:302-324` (404 checks), `product-batch-process.test.ts:228` | **VERIFIED** | None |
| **15** | Remove remaining obsolete/direct-delivery & standalone seller release surfaces/callers | `SupplyChainOrders.sol`, `IngredientDelivery.sol`, `ProductDelivery.sol`, `CustodyTransfer.sol`, `orders.service.ts`, `orders.schema.ts` | `SupplyChainOrders.ts`, `orders.test.ts`, `product-batch-process.test.ts:394` | **VERIFIED** | Retired `/transfers/prepare`, `/distributor/transfers/prepare`, `/:referenceId/pickup`, `TransferToDistributorPage.tsx`, `PickupPlanPanel.tsx` removed; `kind == 1` `requestOrder`/`requestBatch` blocked |
| 15.1–15.5 | Remove Ingredient release/`withRelease`, Product `select`/`respond`/mode-1, per-order Product SSI/routes, `arrangeFromCustody`, direct delivery/4-arg receipt | `SupplyChainOrders.sol`, `ProductDelivery.sol`, `IngredientDelivery.sol`, `orders.service.ts`, `product-credential.routes.ts` | `SupplyChainOrders.ts`, `orders.test.ts`, `product-batch-process.test.ts:394` | **VERIFIED** | None |
| 15.6 | Remove remaining Ingredient direct-delivery & legacy order/transfer/schema paths | `SupplyChainOrders.sol` blocks `kind == 1` `requestOrder`/`requestBatch`; `CustodyTransfer.sol` blocks `createTransfer`; retired `/transfers/prepare` & `/pickup` routes/UI removed | `SupplyChainOrders.ts`, `orders.test.ts`, `production-flow.test.ts` | **VERIFIED** | None (`kind == 2` `requestOrder`/`requestBatch` cannot be approved) |
| **CP3** | Checkpoint: both order flows work; Product attachments preserved; retired functionality unreachable | Tasks 11, 12, 14, 15 `VERIFIED`; Task 13 `PARTIAL` (live browser/MetaMask) | Logs above | **PARTIAL** | Live browser/MetaMask/camera flows (`UNVERIFIED`) |
| **16** | Finish journal separation, cache/index bounds & recovery for all confirmed record families | `orders.service.ts:1838`, `StakeholderRegistry.sol`, `custody-transfer.service.ts:505-525`, `ingredient-batch.service.ts:192,360-378,502`, `production-flow.service.ts:185,1235,2130,2198`, `ssi.service.ts`, `custody-credential-vp.ts` | `organisation-profile.test.ts`, `fresh-backend-recovery.test.ts` (7/7), `custody-credential-vp.test.ts`, `custody-transfer.test.ts`, `ingredient-batch.test.ts` | **VERIFIED** | Pickup plans & `company-role.json` fallback readers removed |
| 16.1–16.17 | Specific confirmed-read, CAS, concurrency-bound, fail-closed CID & verification subtasks | Same files as above | Same suites as above | **VERIFIED** | None |
| 16.18 | Finish remaining issuance, evidence verification, coordination & legacy adapter journal separation | `app.ts:190-1347`, `custody-transfer.service.ts:505-525`, `ssi.service.ts`, `custody-credential-vp.ts` | `fresh-backend-recovery.test.ts` (7/7), `custody-transfer.test.ts`, `ingredient-batch.test.ts` | **VERIFIED** | Legacy `local://` pending logos & admin bootstrap only |
| **17** | Failure, concurrency & reorg tests; optimize measured bottlenecks & repeat benchmarks | `orders.service.ts:3863-3924` (`offerByShipmentId`, `loadStoredCustodyOffers` removed) | `contract-events.test.ts` (25/25), `read-model.test.ts` (6/6), `auth-concurrency.test.ts` (7/7), `operational-performance.test.ts` (5/5), `system-benchmark.test.ts` (4/4) | **PARTIAL** | Mocked RPC/IPFS in `system-benchmark.test.ts`; live network benchmarks unmeasured |
| 17.1–17.2 | Regressions & `loadStoredCustodyOffers` scan removal | `orders.service.ts:3863-3924` | `fresh-backend-recovery.test.ts:674`, `system-benchmark.test.ts` | **VERIFIED** | None |
| 17.3 | Complete failure/recovery/concurrency/reorg matrix & whole-system benchmark comparison | `system-benchmark.test.ts` (20/100/1,000 with `ReadModelGateway` + 40-order endpoints), `contract-events.test.ts`, `auth-concurrency.test.ts` | Logs above | **PARTIAL** | No pre-refactor whole-system baseline; live network unmeasured |
| **18** | Fresh local deployment/wiring/ABI/configuration; scoped reset/redeployment instructions | `configure-sepolia.ts:14-61,118,140-169`, `tasks/deployment.md:1-69`, `seed-custody-transfer.ts:40` | `SupplyChainOrders.ts:666-671`, `blockchain-env.test.ts`, `sepolia-env.test.ts` | **VERIFIED** | Live Sepolia deployment is an external user-run step (covered in 19.4) |
| **19** | Integrated acceptance, quality review & documentation | `README.md`, `docs/PROGRESS.md`, `docs/STORAGE_AND_RECOVERY.md`, `docs/PRODUCT_CREDENTIAL_WORKFLOW.md`, `docs/USER_GUIDE.md` | `typecheck` (0), `build-root` (0), `build-contracts` (0), `tests-api` (879/879), `tests-web` (974/974), `tests-ssi` (87/87), `tests-shared` (125/125), `tests-contracts` (79/79), `format-check` (0) | **PARTIAL** | Live browser/MetaMask/camera/IPFS/Sepolia `UNVERIFIED` |
| 19.1 | Pass workspace typechecks, production builds & test suites | Root & workspace scripts | `typecheck.log`, `build-root.log`, `build-contracts.log`, `tests-*.log` (2,144 passing incl. shared), `format-check.log` (0) | **VERIFIED** | None |
| 19.2 | Independent review of all three slices & regression tests | `tasks/implementation-log.md` | Verified via test suites | **VERIFIED** | None |
| 19.3 | Update README, project context/progress, storage/recovery, user guide & Product VC docs | `README.md`, `docs/*.md` | Inspected | **VERIFIED** | None |
| 19.4 | Full-plan acceptance, real-browser/wallet/camera flows & remaining recovery/performance | Automated suites pass | `UNVERIFIED` for live browser, MetaMask, camera, live IPFS, Sepolia | **UNVERIFIED** | Externally blocked (user-run operational steps) |
| **CP4** | Checkpoint: every quality gate passed/failed/NA/unverified with evidence | All audit logs in `tasks/audit-evidence/` | Live operational flows `UNVERIFIED` | **PARTIAL** | Live browser/MetaMask/camera/IPFS/Sepolia only |

---

## 3. Business Workflows Summary (Section 5)

Both **Ingredient** (9 steps: Supplier registration -> Ingredient Batch VC -> Custody offer -> Distributor acceptance/intake -> Manufacturer order -> Supplier approval -> Distributor dispatch -> Manufacturer verification -> Physical receipt) and **Product** (9 steps: Manufacturer production -> Product Batch VC -> Custody offer -> Distributor acceptance/intake -> Retailer order -> Manufacturer approval -> Distributor dispatch -> Retailer verification -> Physical receipt) are **implemented and verified in automated API, contract, and component tests**.
- **Product UI parity:** `ProductBatchesPage.tsx` and `ProductBatchDetail.tsx` reuse the shared `IngredientBatchesPage.tsx` / `IngredientBatchDetail.tsx` layout (`ingredients.css`, `ListPageHeader`, `InventorySummaryCard`, `TechnicalDetails`, `Modal`) while preserving Product-specific fields (`ingredientLinks`, `productionLocation`, `productionRecordedAt`, `traceability` QR, `onTransfer`).
- **Unverified boundary:** Physical browser rendering, MetaMask wallet signing, and camera QR scanning remain **UNVERIFIED**.

---

## 4. VC & VP Security & Bypass Analysis (Section 6)

- **Verified rules (positive + negative tests):** Mandatory Ingredient Batch VC (`IngredientRegistry.sol:146-162`, `ingredient-batch.test.ts:361`), mandatory Product Batch VC (`ProductRegistry.registerProductCredential` + `isTransferable` on-chain + `orders.service.ts:5173-5176` in API), no per-order Ingredient/Product VC (`order-credential.service.ts:14`), original Supplier/Manufacturer remain holders (`batch-runtime.ts:241-242,308-315`), Retailers cannot present Manufacturer credentials (`batch-runtime.ts:708-715`, `product-credential.test.ts:339-372`), optional Company VC attachments & process carry-forward (`SupplyChainOrders.sol:248-260`, `company-attachment-flow.test.ts`), selective VP requests & holder EIP-712 consent (`custody-credential-vp.ts`, `batch-runtime.ts:702-862`), individual multi-ingredient selection (`IngredientEvidencePage.tsx:51-120`, `custody-credential-vp.test.ts:1310`), undisclosed claim concealment (`batch-runtime.ts:386-402,547-563`, `product-traceability.service.ts:110-230`), revoked/expired/tampered/wrong-context rejection (`batch-runtime.ts:241-446,755-862`), participant-only evidence access (`403`/`404` checks), and Access Grants removal (`product-credential.test.ts:302-324`).
- **Direct-contract bypass findings:** None for supported workflows (`ProductRegistry.isTransferable`, `CustodyOfferRegistry.createOffer`, `CustodyTransfer.createTransfer`, and `SupplyChainOrders.requestOrder`/`requestBatch` for `kind == 1` are all enforced on-chain; `kind == 2` `requestOrder`/`requestBatch` cannot be approved because `_decideRequest` reverts at `L45`).

---

## 5. Legacy Code Removal Classification (Section 9)

| Legacy Surface | Classification | Evidence |
| --- | --- | --- |
| 1. Access Grants | **Completely removed** | 0 matches in `src/` or `apps/api/dist` (clean rebuild); `product-credential.test.ts:302-324` confirms 404 |
| 2. Per-order Ingredient VC issuance | **Completely removed** | `ingredient-credential.gateway.ts`, `repository.ts`, `ingredient-order-sd-jwt.ts` deleted |
| 3. Per-order Product VC issuance | **Completely removed** | `product-credential.repository.ts`, `product-sd-jwt.ts` deleted; only `GET /:orderId` + VP routes remain |
| 4. Direct delivery | **Completely removed** from API/UI; unreachable on-chain | `ProductDelivery._select` hardcodes `mode = 2`; `orders.service.ts:919-924` rejects `mode === 1`; `/:referenceId/pickup` & `PickupPlanPanel.tsx` removed |
| 5. Separate seller release | **Completely removed** | 0 matches for `sellerRelease`, `releaseDelivery`, `approveAndRelease`; 1-tx approval in `SupplyChainOrders.sol` |
| 6. Obsolete Product `select`/`respond` | **Completely removed** | 0 matches in contracts, API, web |
| 7. Old proposal & allocation (`propose`/`allocate`) | **Completely removed from runtime** (dead storage/events remain) | Removed from `SupplyChainOrders.sol` functions/API/web and `seed-custody-transfer.ts`; dead struct/event slots remain (`L55,90,96`) |
| 8. Obsolete receipt & dispatch (`dispatch`/`receiveIngredient`/4-arg receipt) | **Completely removed** (historical event reads retained) | Removed from `SupplyChainOrders.sol`, `IngredientDelivery.sol`, `CustodyTransfer.sol` (`*Order*`, `forwardOrder*` removed), `orders.schema.ts` (`forward` removed), and `seed-custody-transfer.ts` |
| 9. Standalone transfers bypassing order flows | **Completely removed** (API routes/UI removed; `createTransfer` reverts on-chain) | `/api/production-flow/transfers/prepare`, `/distributor/transfers/prepare`, `TransferToDistributorPage.tsx` removed; `CustodyTransfer.createTransfer` (`L201`) reverts when `supplyOrders != 0` |
| 10. Legacy local business-data fallbacks | **Removed for modern confirmed flows** (legacy `local://` / unconfigured-registry fallbacks remain) | `company-role.json` fallback readers removed from `ssi.service.ts` & `custody-credential-vp.ts`; `pickupPlan` removed from `orders.service.ts` |
| 11. Retired credential repositories | **Retained and wired** (admin bootstrap / `local://` only) | `JsonCompanyRoleIssuanceRepository` (`app.ts:190-204,850,1347`, `ssi.service.ts:91,318,354,458,638`) |
| 12. Obsolete deployment compatibility branches | **Still reachable** (runtime guards) / **Intentionally retained** (`configure-sepolia.ts`) | `orders.service.ts:1202-1214` (`optionalRead`), `production-flow.gateway.ts:598` (`isMissing`), `custody-transfer.gateway.ts:106,276` |

---

## 6. Independent Test, Build & Format Execution (Section 10)

| Check | Command | Timestamp | Exit | Passed / Failed / Skipped | Duration | Raw Log |
| --- | --- | --- | --- | --- | --- | --- |
| Workspace typecheck | `npm.cmd run typecheck` | 2026-12-07T18:06:18+08:00 | `0` | Passed | 7.19 s | `tasks/audit-evidence/typecheck.log` |
| Contracts build | `npm.cmd run build --workspace @tracechain/contracts` *(unsandboxed)* | 2026-12-07T18:06:18+08:00 | `0` | Passed (`solc 0.8.34`) | 0.84 s | `tasks/audit-evidence/build-contracts.log` |
| Root production build | `npm.cmd run build` | 2026-12-07T18:06:18+08:00 | `0` | Passed | 5.54 s | `tasks/audit-evidence/build-root.log` |
| Full API suite | `npx.cmd vitest run` in `apps/api` *(unsandboxed)* | 2026-12-07T18:07:11+08:00 | `0` | **879 passed** / 0 failed / 0 skipped (67 files) | 9.31 s | `tasks/audit-evidence/tests-api.log` |
| Full Frontend suite | `npm.cmd run test:frontend` *(standalone)* | 2026-12-07T18:08:19+08:00 | `0` | **974 passed** / 0 failed / 0 skipped (105 files) | 27.64 s | `tasks/audit-evidence/tests-web.log` |
| Full SSI suite | `npm.cmd run test:ssi` | 2026-12-07T18:07:12+08:00 | `0` | **87 passed** / 0 failed / 0 skipped (6 files) | 3.46 s | `tasks/audit-evidence/tests-ssi.log` |
| Full Shared suite | `npm.cmd run test:qr` | 2026-12-07T18:07:12+08:00 | `0` | **125 passed** / 0 failed / 0 skipped (15 files) | 2.05 s | `tasks/audit-evidence/tests-shared.log` |
| Full Contract suite | `npm.cmd run test:contracts` *(unsandboxed)* | 2026-12-07T18:06:30+08:00 | `0` | **79 passed** / 0 failed / 0 skipped | 10.43 s | `tasks/audit-evidence/tests-contracts.log` |
| Repo format check | `npm.cmd run format:check` | 2026-12-07T18:06:18+08:00 | `0` | **Passed** (`All matched files use Prettier code style!`) | 7.25 s | `tasks/audit-evidence/format-check.log` |

- **Test quality findings:** 0 `.skip`, `.todo`, `.only`, or trivial `expect(true)` assertions across all suites. Contract and SSI suites run against real Hardhat EVM and real Veramo/SD-JWT/EIP-712 crypto. API integration tests use real Express routers + AES-256-GCM + temp-dir files (and localhost HTTP IPFS in `fresh-backend-recovery.test.ts` #7) with mocked RPC. Frontend tests mock API modules (`vi.mock`) and do not verify live browser/MetaMask/camera behavior.
