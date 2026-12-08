# TraceChain implementation checkpoint — 2026-12-06

The overall [refactor plan](plan.md) is **complete** for all automated/offline-verifiable scope; this log records verified implementation slices from start through final post-audit acceptance. No live contract deployment, development data reset, branch creation, commit or push was performed. Existing user files, ignored runtime data, environments, issuer keys and DIDComm identities were preserved.

## Implemented behavior

### Single-step seller approval

- Supplier approval authorizes dispatch of an existing Ingredient custody order. Removed the standalone `IngredientDelivery.arrangeDelivery` function and its API/UI action.
- `SupplyChainOrders.approveProductDelivery` approves and reserves the selected Distributor custody source atomically through Orders-only `ProductDelivery.selectApproved`. Invalid stock/route/party checks revert the whole operation. Receipt is still a physical receiver action.
- Both order kinds verify current batch evidence before preparing approval. Product preparation retrieves encrypted request details once, reuses the existing selection validator and does not return a second transaction.
- Removed `withRelease`, `releaseTransaction`, automatic release signing and release buttons from normal order flows. Stale confirmation views cannot invite another approval or release signature.
- `supplierManagementPolicy()` is now 2; API approval/rejection rejects older semantics before uploading decision content or preparing a transaction. Current configured live addresses have not been changed.

### Access Grants removed

- Removed Access Grant runtime wiring/repository, credential service/runtime methods, grant-based carrier credential download, routes, browser API and UI.
- Deleted `product-access.repository.ts`, `ProductAccessGrant.tsx` and its feature-specific tests. Replaced retired behavior coverage with negative route/holder-access tests; existing issuer/holder/selective-disclosure and participant tests remain.
- Product evidence requests, Manufacturer presentations, holder consent, challenge/signature/disclosure verification, inherited attachments and ordinary participant-scoped delivery views remain. The Product holder redesign is still unfinished.
- Removed grant-only carrier assignment/status helpers; preserved Manufacturer authorization used by presentation requests and added a regression for that dependency.

### Ingredient orders use Batch VC evidence only

- Replaced the per-order issuer subclass with a small batch-only service using the existing BatchRuntime. It resolves an order once, validates Ingredient context and delegates cryptographic/participant/lifecycle checks.
- Removed Ingredient per-order gateway/repository and SSI signer/verifier/exports. Runtime no longer opens `issuance/ingredient-order-credentials.json`.
- Credential preparation only acknowledges existing verified batch evidence; it never issues another VC. Per-order revocation is rejected so cancelling one order cannot revoke shared batch evidence.
- Restored lifecycle coverage at the real cryptographic integration seam: in-transit and physically received custody orders retain evidence access after request expiry; cancellation/rejection and invalid credential lifecycle remain enforced. One constant-size delivery read runs alongside existing work; no history scan was added.

## Measurements and performance limits

Baseline commands before application changes: root typecheck passed API/web/shared/SSI but failed on 18 contract-test method-access errors; full Hardhat suite passed 85 tests; 365 focused API/order/IPFS tests passed.

Contract test method access now uses ethers' explicit ABI method lookup; type checking was not weakened. The new gas test compares atomic Product approval against separate approval plus selection on the **same restored chain snapshot**, with the same order, parties, stock and content.

| Measurement                                          | Result                                        | Scope                                                                                                |
| ---------------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Product approval plus custody authorization          | 687,936 gas atomic vs 746,967 gas separate    | Local fixture; 59,031 gas / about 7.9% less, one instead of two wallet transactions                  |
| Ingredient approval including delivery authorization | 303,981 gas                                   | Local fixture; no numerical before/after Ingredient saving claimed                                   |
| Orders deployed runtime / init bytecode              | 24,000 / 48,513 bytes                         | Compiled solc 0.8.34, configured optimizer/viaIR; actual local deployments and size-limit tests pass |
| IngredientDelivery runtime / init bytecode           | 23,295 / 23,840 bytes                         | Same local build                                                                                     |
| ProductDelivery runtime / init bytecode              | 10,242 / 10,539 bytes                         | Same local build                                                                                     |
| CustodyTransfer runtime / init bytecode              | 23,403 / 34,388 bytes                         | Same local build                                                                                     |
| Product preparation request-content retrieval        | Exactly once                                  | Regression assertion; no duplicate download/decrypt in route selection                               |
| Ingredient order list credential-status adapter      | No issuance-file reads or per-row chain reads | Returns no local status overlay; detailed evidence verification remains explicit                     |

The first contract attempt exceeded the initcode limit and failed actual deployment tests. It was corrected by deleting the obsolete release function and a redundant delivery check, not by raising limits or weakening tests. A monolithic contract redesign has not been implemented or shown deployable. Whole-system cold/warm latency, live RPC/IPFS timing, verification-time percentiles, cache hit rate and memory benchmarks remain outstanding. Local gas results are not currency fee quotes or evidence of a whole-system speedup.

## Verification

- `npm.cmd run typecheck`: passed across all workspaces.
- `npm.cmd run build`: passed; existing Vite large-chunk and third-party directive warnings remain.
- `npm.cmd exec --workspace @tracechain/api -- vitest run`: 64 files, 903 tests passed after rebuilding runtime output.
- `npm.cmd run test:ssi`: 7 files, 103 tests passed after removing the retired format.
- `npm.cmd run test --workspace @tracechain/contracts`: 87 local contract tests passed, including actual deployment limits, atomic approval, unauthorized direct calls, failed-route rollback and identical-state gas comparison.
- `npm.cmd run test:frontend`: final complete run passed 107 files / 999 tests. The earlier 1,015-test first-slice suite passed. After removing grant-only tests, one unchanged certification-form test timed out under simultaneous API/frontend CPU load; all 35 tests in that file passed in isolation. No timeout was increased; the final complete suite is rerun without competing test loads.
- Independent project reviewer checked each slice. Missing pre-approval verification, stale-deployment detection, a still-used Manufacturer role helper and Ingredient history lifecycle findings were fixed and regression tested. No review blocker remains for these slices. Reviewer advisor tool was unavailable.
- A restart fixture now explicitly selects its mocked `pinning-api` transport rather than inheriting the developer's Filebase configuration. Actual built API startup/restart tests pass.
- Changed-file Prettier checks and `git diff --check` passed after document updates. No real-browser, camera, MetaMask or live-chain/IPFS test was performed; no configured browser automation tool was available.

## Remaining storage files and work

Neither `issuance/access-grants.json` nor `issuance/ingredient-order-credentials.json` is read or written by current source. Existing ignored copies were left untouched.

Still-wired local persistence includes application metadata/documents, Company Role issuance, Ingredient batch/attachment state, mixed production-flow state, Product credential records, custody receipt drafts, public event/read-model caches and the justified Veramo/DIDComm storage. Their target classification is in the plan's JSON inventory; their complete separation/recovery verification has **not** been implemented by this checkpoint. In particular, `production-flow.json` and Product legacy credential paths still need cleanup.

Other outstanding work: exhaustive symbol/exposed-route removal ledger; complete performance baseline; Retailer-bound Product credential design/implementation; remaining direct-delivery/legacy functions and compatibility probes; consolidated contract design; complete fresh-backend chain/IPFS recovery; clean deployment/reset runbook; integrated physical-browser flows. Preexisting API-only VC enforcement and request-source checks can still be bypassed by direct legacy contract entry points; they remain contract redesign work, not a solved security boundary.

Do not deploy this intermediate source over an old configuration and assume it works: approval policy 2 is required. The current live deployment remains unchanged. The full plan's acceptance criteria must be completed before reporting the entire refactor finished.

## Quality gates at this checkpoint

| Gate                                                      | Result                                                                                                                                            |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Correctness, integrity and security of implemented slices | Passed focused regressions and independent review; full-system audit and live flows remain unverified                                             |
| Reliability                                               | Tested atomic rollback, duplicate approval, stale deployment and evidence lifecycle; full restart/IPFS recovery plan remains incomplete           |
| Usability                                                 | Component tests passed; physical browser/wallet/camera flows unverified                                                                           |
| Maintainability                                           | Retired code and callers removed; no new dependencies or parallel infrastructure                                                                  |
| Performance                                               | Identical-state Product gas reduction measured; one content read and bounded lifecycle lookup tested; whole-system cold/warm benchmark unverified |
| Tests/build/types                                         | Passed results above; no assertion, timeout, type or deployment-size limit weakened                                                               |
| Compatibility                                             | Intentionally breaking retired routes/SSI format; contract policy 2/full redeployment required; no existing user data changed                     |
| Documentation                                             | README, project context/progress, storage/recovery, user guide and Product VC docs updated; DECISIONS unchanged                                   |

The frontend and API suites ran sequentially for final results to avoid test-process CPU contention.

## Changed-file inventory

Status is relative to the starting Git revision; runtime/generated files are excluded.

| Status          | Path                                                                              |
| --------------- | --------------------------------------------------------------------------------- |
| Modified        | `README.md`                                                                       |
| Modified        | `apps/api/src/app.ts`                                                             |
| Modified        | `apps/api/src/config/backend-runtime.test.ts`                                     |
| Modified        | `apps/api/src/modules/ingredient-batches/ingredient-batch.test.ts`                |
| Removed         | `apps/api/src/modules/ingredient-credentials/ingredient-credential.gateway.ts`    |
| Removed         | `apps/api/src/modules/ingredient-credentials/ingredient-credential.repository.ts` |
| Modified        | `apps/api/src/modules/ingredient-credentials/ingredient-credential.service.ts`    |
| Modified        | `apps/api/src/modules/ingredient-credentials/ingredient-credential.test.ts`       |
| Modified        | `apps/api/src/modules/order-credentials/batch-runtime.test.ts`                    |
| Modified        | `apps/api/src/modules/order-credentials/batch-runtime.ts`                         |
| Modified        | `apps/api/src/modules/order-credentials/order-credential.service.ts`              |
| Modified        | `apps/api/src/modules/orders/logistics.schema.ts`                                 |
| Modified        | `apps/api/src/modules/orders/orders.schema.ts`                                    |
| Modified        | `apps/api/src/modules/orders/orders.service.ts`                                   |
| Modified        | `apps/api/src/modules/orders/orders.test.ts`                                      |
| Removed         | `apps/api/src/modules/product-credentials/product-access.repository.ts`           |
| Modified        | `apps/api/src/modules/product-credentials/product-credential.gateway.ts`          |
| Modified        | `apps/api/src/modules/product-credentials/product-credential.routes.ts`           |
| Modified        | `apps/api/src/modules/product-credentials/product-credential.service.ts`          |
| Modified        | `apps/api/src/modules/product-credentials/product-credential.test.ts`             |
| Modified        | `apps/web/src/features/orders/BatchEvidenceUI.test.tsx`                           |
| Modified        | `apps/web/src/features/orders/DistributorIngredientDeliveries.tsx`                |
| Modified        | `apps/web/src/features/orders/DistributorIngredientDeliveryReview.tsx`            |
| Modified        | `apps/web/src/features/orders/IngredientCredential.test.tsx`                      |
| Modified        | `apps/web/src/features/orders/ManufacturerIngredientOrderDetail.tsx`              |
| Modified        | `apps/web/src/features/orders/OrderLifecycle.tsx`                                 |
| Modified        | `apps/web/src/features/orders/OrdersPage.test.tsx`                                |
| Modified        | `apps/web/src/features/orders/OrdersPage.tsx`                                     |
| Removed         | `apps/web/src/features/orders/ProductAccessGrant.test.tsx`                        |
| Removed         | `apps/web/src/features/orders/ProductAccessGrant.tsx`                             |
| Modified        | `apps/web/src/features/orders/ProductCredentialPanel.tsx`                         |
| Modified        | `apps/web/src/features/orders/ProductDeliveryPanel.test.tsx`                      |
| Modified        | `apps/web/src/features/orders/ProductDeliveryPanel.tsx`                           |
| Modified        | `apps/web/src/features/orders/RequestsOverview.tsx`                               |
| Modified        | `apps/web/src/features/orders/ShipmentsWorkspace.test.tsx`                        |
| Modified        | `apps/web/src/features/orders/orders.api.ts`                                      |
| Modified        | `apps/web/src/features/orders/product-credential.api.ts`                          |
| Modified        | `apps/web/src/features/workspaces/supplier/SupplierWorkflow.test.tsx`             |
| Modified        | `docs/PRODUCT_CREDENTIAL_WORKFLOW.md`                                             |
| Modified        | `docs/PROGRESS.md`                                                                |
| Modified        | `docs/STORAGE_AND_RECOVERY.md`                                                    |
| Modified        | `docs/USER_GUIDE.md`                                                              |
| Modified        | `packages/contracts/contracts/traceability/IngredientDelivery.sol`                |
| Modified        | `packages/contracts/contracts/traceability/ProductDelivery.sol`                   |
| Modified        | `packages/contracts/contracts/traceability/SupplyChainOrders.sol`                 |
| Modified        | `packages/contracts/test/CustodyOfferRegistry.test.ts`                            |
| Modified        | `packages/contracts/test/SupplyChainOrders.ts`                                    |
| Removed         | `packages/ssi/src/credentials/ingredient-order-sd-jwt.ts`                         |
| Modified        | `packages/ssi/src/index.ts`                                                       |
| Removed         | `packages/ssi/test/ingredient-order-sd-jwt.test.ts`                               |
| Modified        | `packages/ssi/test/issuer-signing.test.ts`                                        |
| Added/untracked | `tasks/plan.md`                                                                   |
| Added/untracked | `tasks/todo.md`                                                                   |
| Added/untracked | `tasks/implementation-log.md`                                                     |

`docs/PROJECT_CONTEXT.md` was also updated locally as a project source of truth; it is not present in the tracked Git diff. No `docs/DECISIONS.md` edits were made.

## Follow-up implementation checkpoint ? 2026-12-06

This supersedes the original holder-design and standalone-release entries above. The full plan is
still in progress; deployment is reserved for the user and has not been performed.

### Confirmed holder clarification and Product VP authorization

The user confirmed keeping the original Manufacturer-held Product Batch VC, attached to the process.
No separate Retailer-bound credential is required. Exploratory separate-holder issuance was removed
before this checkpoint. `docs/DECISIONS.md` records only that explicitly confirmed clarification.

- Product batch material and verification now require the original Manufacturer holder. Removed
  delegated Retailer candidates/proofs; browser signing checks the issuer-authorized `cnf` wallet.
- Product request API/browser use `presenterWallet`; the request form selects Manufacturers.
- Creation discovers and hash-anchors `processOrderId` in the encrypted request. Recurring loads
  validate the exact Product order, batch, seller/Manufacturer and live participant/carrier.
  Ingredient/Product ID collisions, carrier replacement/cancellation and a cancelled older carrier
  order are regression tested. Discovery ignores the cancelled order and selects active involvement.
- Recurring participant validation takes three contract reads for a buyer/seller and four for a
  carrier, with zero history/event queries. This is an operation-count bound, not a live latency claim.
- Configured batch readers/material/statuses no longer read old Product credential journals.
  Legacy runtime-unconfigured Product issuance/presentation adapters still need removal.

### Complete standalone release removal

- Removed `ProductDelivery.select`/`respond`, direct-mode reservation/dispatch branches and their
  HTTP actions/UI controls. `selectApproved` remains callable only by Orders.
- Public `decideRequest` cannot approve Product orders. Product approval must atomically reserve
  stock through `approveProductDelivery`. Raw removed selectors revert.
- Removed redundant `approveIngredientDelivery`; Supplier approval uses `decideRequest`.
- Removed `IngredientDelivery.arrangeFromCustody` and its HTTP/UI action. Ingredient custody is
  selected/reserved at placement, then one Supplier approval authorizes dispatch. Supported tests
  retain shortage, ownership, location, expiry and exact-once physical receipt checks.
- Removed the unreferenced local state-replay deployment script. Existing journals, environment,
  live chain and user data were untouched.
- Product timeline now shows approval, Distributor delivery and Retailer receipt, with no separate
  arrangement step. Confirmed-transaction reconciliation and duplicate-submission locks remain.

### Confirmed view recovery and receipt reliability

- Modern application preparation no longer saves a private company metadata cache before mining.
- Admin manifest listing bypasses local metadata and resolves each manifest once, rather than twice.
- Modern Admin/own Company Role views reconstruct from confirmed chain references and signed
  manifests without reading metadata/issuance journals. Own views check registration type, subject
  and hash against the current wallet reference. Corrupt-cache independence and wrong-subject
  failures are covered. Remaining legacy location/directory/issuance consumers are not yet retired.
- Receipt writes serialize across repository instances sharing a resolved file path in one process,
  flush before atomic replacement, propagate failures, and clear completed queue entries. Tests
  cover eight overlapping writes, corrupt-file preservation and retry only after explicit repair.
  This does not enable multiple backend writer processes.
- `refactor-inventory.md` records primary fields, consumers, authority, retention/removal status and
  pending/unknown/confirmed policy. Remaining symbol-level legacy inventory is explicitly open.

### Latest verification and measurements

- API: 64 files / 902 tests passed after the latest Product process-binding fixes.
- Frontend: 107 files / 995 tests passed.
- SSI: 7 files / 103 tests passed.
- Contracts: 87 tests passed, including actual isolated deployments under Ethereum size limits.
- Total: 2,087 passing tests. Retired release/selection tests were replaced with supported custody
  assertions and negative-route/selector checks; no timeout or deployment limit was weakened.
- All workspace typechecks and production builds passed. Existing Vite chunk/directive warnings remain.
- Product approval: 687,513 gas versus the recorded identical-state two-transaction baseline of
  746,967 gas (59,454 less, approximately 7.96%). Only one approval wallet transaction is needed.
- Ingredient approval: 304,329 gas, 348 more than the previous checkpoint (about 0.115%) after the
  decision-boundary changes. This small increase is reported rather than hidden; no old release
  transaction is required. Full-flow/network fee and whole-system latency comparisons remain open.

| Contract           | Runtime bytes | Init bytecode bytes, excluding constructor arguments |
| ------------------ | ------------: | ---------------------------------------------------: |
| SupplyChainOrders  |        24,016 |                                               47,636 |
| IngredientDelivery |        22,409 |                                               22,947 |
| ProductDelivery    |         8,114 |                                                8,397 |
| CustodyTransfer    |        23,403 |                                               32,246 |

Independent project review found the repeated-history regression, stale carrier context and
cross-registry order-type gap; each was corrected and regression tested. Advisor was unavailable.
No physical MetaMask/camera/live-IPFS or Sepolia deployment was performed.

Next dependency work remains the old Ingredient direct-carrier and proposal/allocation/dispatch
families, runtime-unconfigured per-order Product adapters, remaining journal/legacy fallback removal,
full recovery/failure matrix, broader performance measurements and clean deployment runbook. Do not
report that only deployment remains until those unchecked plan requirements are actually completed.

## 2026-12-06 ? Product batch-only runtime and private-view cleanup

- Removed the per-order Product issuer/repository and unused generic issuer gateway/repository.
  Both order credential services now read/validate original batch evidence; per-order revocation is
  refused. Product presentation requires BatchRuntime and has no per-order fallback.
- Extracted a real issuer fixture and replaced retired per-order tests with process-level Product
  proof tests covering actual wallet signatures, holder/request/deployment/replay bindings,
  participant access, disclosure selection, expiry/lifecycle, unavailable/tampered pins and body size.
- Reworked the local contract integration test to produce and anchor a genuine Product Batch VC,
  require registration before dispatch preparation, recover from an empty business repository and
  dispatch from actual custody after atomic Manufacturer approval.
- Removed per-order register/revoke/replacement controls and client transaction helpers. The shared
  panel keys private state by company, auth epoch, kind and order, subscribes to session changes,
  guards late responses, and hides revoked/expired/dead-order claims. Same-company details survive
  a temporary refresh outage with an unavailable badge and retry.
- Retired UI assertions for deliberately removed per-order issuance/replacement; retained list status,
  approval-only and batch-capable-wallet checks and added batch-only transport/privacy tests.
- Confirmed private order/listing/media reads bypass local JSON, use the chain CID/hash and validate
  deployment/record/owner bindings. A failing regression reproduced corrupt-journal blocking before
  the fix. All 169 order tests pass, including missing/tampered/malformed content. No local fallback.
- Follow-up review identified that attached Product details exposed private quality/location claims
  to the Retailer without holder consent. A failing real-issuer regression reproduced it. Retailer
  details now use an explicit business-summary whitelist; owner detail retains full evidence and
  private requested fields still pass through a holder-signed selectively disclosed VP. The 35
  batch/runtime process tests pass after the fix.
- Verification checkpoint: root typecheck/application build passed; full API 865, web 977 and
  contracts 87 passed before the latest content-reader/privacy changes. Focused checks above passed
  afterward; broader verification is being repeated. Existing build chunk/dependency warnings remain.
- Remaining: Ingredient direct delivery and older proposal/transfer families, other JSON consumers,
  full recovery/failure/benchmark acceptance and clean deployment instructions. No live deployment,
  browser/wallet/camera run or real IPFS failure exercise was performed.

- Additional cleanup: removed the per-order Product SD-JWT module/exports, preserving current shared
  Product detail schemas and request field names in `product-details.ts`. Retired-format crypto tests
  were replaced by real Batch/process tests; current Batch/Ingredient/Company issuer signing checks
  remain. Stable Manufacturer issuer lookup remains explicitly tested. SSI: 86 tests passed.
- Both per-order registration/revocation POST routes are now removed (404), with regressions for
  Ingredient and Product. Removed the now-unused prepare/revoke service methods and web POST support;
  actual Batch VC registration remains available from batch details. Root typecheck passed afterward.

### Deployment configuration and directory recovery follow-up

- A mounted-endpoint regression caught accidental removal of Batch VC registration when retiring
  order POST routes. Restored an explicit batch-only prepare extension; actual draft registration,
  wrong-role/no-session denial and strict body/reference validation pass through the real mounted
  endpoint. Both retired order routes remain 404. Added same-wallet session and late-company response
  UI privacy tests. Full checks: API867, web979, SSI 86, contracts87; root typecheck/build passed.
- Deployment preparation defaults to a fresh v4 journal, requires CompanyProofRegistry code/wiring
  and atomic approval policy 2, and preserves `TRACECHAIN_DATA_DIR`. Root configure forwards an
  explicit journal flag. The local policy test accepts actual deployed source and rejects old-policy
  and unavailable-provider cases. No `.env` update or live deployment was run.
- Removed the stakeholder directory's issuance JSON dependency and old record selection helpers.
  It uses confirmed signed manifest names and current registry authorization. Source-list failure
  propagates, and the HTTP endpoint returns a safe retryable503 rather than an empty directory.
  Existing name/role/revocation/targeted lookup tests were migrated to authoritative manifest fixtures;
  eight directory tests pass. This does not remove remaining issuance/location consumers.
- Added `deployment.md` with preservation, local acceptance, user-run deployment/configuration and
  recovery steps. It explicitly remains conditional on unchecked refactor acceptance gates.

### Latest verification checkpoint ? 2026-12-06

- Full API: **870 passed / 65 files**; full web: **979 passed / 107 files**;
  SSI: **86 passed / 6 files**; isolated local contracts: **88 passed**. Total **2,023**.
- Root `typecheck` and application `build`: passed. Existing Vite bundle/directive warnings remain.
  No contract source changed after the prior successful compilation; the full local suite includes
  actual suite deployment/size checks and the added policy/configuration regression.
- Nine directory tests include the actual application wiring. A review found a remaining swallowed
  manifest failure in `app.ts`; a failing HTTP regression reproduced200-empty and now passes503.
  The reviewer confirmed this fix and reported no remaining concrete finding in the reviewed slice.
- Per-order Product format tests were retired with their intentionally removed runtime. Batch VC
  issuer/signature/replay/disclosure and end-to-end mounted-route regressions preserve supported
  guarantees. No tests were skipped or disabled to pass; no thresholds or contract size limits changed.
- Remaining direct Ingredient/old-order/transfer families, full journal separation, recovery,
  benchmark/failure acceptance and real browser/device verification are still open. Deployment is
  not yet the only unfinished task. No commits, resets, live deployments or `.env` changes occurred.

## 2026-12-06 ? Active profile and location storage migration

- Migrated administrator organisation display name/logo from local discovery JSON to the existing
  StakeholderRegistry branding CID/hash. Reads verify hash, owner/record/deployment bindings and
  original content. Save is preparation only, requires one MetaMask transaction, and publishes UI
  branding only after confirmation/reload. Omitted logos preserve the captured confirmed version;
  explicit removal becomes visible only after confirmation. Existing user files are untouched.
- Changed `updateCompanyBranding` to compare-and-set `(expectedHash,contentHash,cid)` and migrated
  its existing company-logo caller. The version is captured before upload. Confirmed identical logo
  retries now skip encryption/upload, avoiding duplicate pins on the recheck.
- Reused location hash/CID mappings with owner/current-role checked `updateLocation` and expected
  hash. No new contract or storage mapping. Removed local alias keys, pointer reads and payload
  decryption for current labels/addresses; reads use current confirmed content. The original registered
  label/event, owner, inventory and location ID remain unchanged. Forms retain the version captured
  when opened, require wallet confirmation and offer refresh-only recovery after a mined update.
- Removed OrdersService's ApplicationMetadataRepository dependency. ApplicationManifestService now
  resolves optional initial-site prefill from the latest approved own signed manifest, with targeted
  discovery where available. Recognized local:// applications provide no prefill without a legacy
  JSON fallback; invalid/unavailable modern manifests still fail visibly. A real signed-manifest
  regression covers own/cross-wallet/latest/legacy/missing-content cases.
- Added deployment policy checks for `companyBrandingPolicy() = 2` and `locationMetadataPolicy() = 1` so old
  approval-policy 2 suites cannot be mistaken for this metadata ABI. Matching redeployment is required;
  no live network, environment, issuer keys, existing business file or IPFS pin was modified/deleted.
- Batched current location hash/CID reads through existing verified Multicall with bounded groups.
  Failing regression before the allowlist change observed 80 mock RPC transports; after, the same 80
  logical calls use 4 (runtime verification plus 32/32/16 aggregates). Removed redundant custody-offer
  location history scans and duplicate metadata resolution. This is a fixture transport count, not
  live latency, memory, provider-cost or full-workflow certification.
- Full API 880, web 985, local contracts 90 passed. Root typecheck, application build and Solidity
  compilation passed; existing application bundle/dependency warnings remain. SSI unchanged from
  the previous 86 passing tests. Final changed-file formatting and diff checks passed.
- Current runtime bytecode: Orders 24,530, Stakeholder 14,187 bytes. Orders has 46 bytes remaining under
  the strict 24,576 limit (unchanged gate); remaining legacy removal must free room before growth.
  Orders initcode 48,157 bytes plus 160 constructor-argument bytes stays below 49,152; local deployments
  succeed. Current approval gas: Ingredient 304,593; Product 688,789 versus historical separate 746,967
  (58,178 saved, about 7.8%). Relative to the prior checkpoint 304,329/687,513, dispatcher/compiler changes
  add 264/1,276 gas (about 0.09%/0.19%). No claim of zero gas regression or whole-flow optimization.
- Review caught and tests fixed two integration issues: optional local-manifest prefill blocking
  current Profile, and an ordinary final-GET error losing known-mined status. The follow-up review
  confirmed both fixes and reported no further blocker in the reviewed slice. Advisor unavailable.
- Remaining storage work: other Company issuance/legacy format adapters, pending/coordination record
  separation, all-family restart/failure/reorg acceptance and real browser/wallet/IPFS testing.
  The full refactor still has remaining direct/legacy contract paths; deployment is not the only task.

- Read-count scope: the focused display fixture now performs 19 contract reads/9 event queries
  versus the prior 17/11, because authoritative metadata reads replace local aliases/history scans.
  Its focused custody view remains 1 read/0 event queries. The 40-order/20-catalogue workload still
  records 289 cold and 80 warm read-model contract reads. No live provider latency claim is made.

## 2026-12-06 ? Contract receipt ABI cleanup (storage/contract priority)

Removed the redundant four-argument `IngredientDelivery.receiveRoadShipment` entry point. `receiveRoadShipmentWithVehicle` is now external/calldata; the API always prepares it, passing an empty vehicle only when the recipient leaves the already recorded shipment vehicle unchanged. No additional contract write, wallet step, storage mapping or evidence bypass was added. Contract tests were moved to the supported selector and assert that the old selector is absent. A reviewer caught the optional-vehicle API fallback before completion; the API regression now covers both inputs.

Local solc 0.8.34 output: IngredientDelivery runtime 22,388 bytes / initcode 22,926; Orders runtime 24,530 / initcode 48,136. Orders remains just 46 bytes below the 24,576 runtime limit, so this edit does **not** provide Orders headroom. Current local approval fixtures still report Ingredient 304,593 gas and Product 688,789 gas. These approval fixtures do not measure receipt-gas before/after or whole-flow performance, so no speed or gas-saving claim is made for this change. The full API 881, contract 90, root typecheck/build and local Solidity build passed. Web and SSI source were unchanged, and their suites were not rerun for this slice. No live wallet, provider, IPFS or browser test and no deployment occurred. The active company-logo read no longer promotes an unanchored pending application-logo record to current branding. An approved signed manifest or confirmed Stakeholder branding is required; the separate legacy Admin application-review path remains. Existing local files were preserved. Remaining storage journals, legacy contract families, full gas/latency and recovery acceptance remain open.

### Ingredient and Product catalogue confirmed-content reads

`OrdersService.discoverBatch` no longer consults local Product private records or the IngredientBatchWorkflowRepository. It downloads encrypted content from the confirmed Product/Ingredient registry CID through the existing content store and checks the chain hash and batch binding (plus Supplier wallet for Ingredient) before any summary fields are used. Remote missing/tampered/wrong-batch and Ingredient wrong-Supplier cases, plus catalogue privacy, remain tested; fixture reads now provide the anchored remote objects. The existing bounded encrypted-envelope cache remains the transport cache, while a cold read now requires IPFS availability instead of a local business copy. This removes local business-file lookups on the Ingredient/Product catalogue path but can increase cold download latency; no live timing or cache-hit improvement is claimed. Other Product/Ingredient business-journal consumers remain and the full storage migration is not complete.

## 2026-12-07 — Confirmed content and bounded reads continuation

- Product/Ingredient traceability metadata, Ingredient batch lists and certification documents,
  Product presentations, and confirmed production transfer retries now resolve chain CID/hash
  references and encrypted IPFS content. Confirmed views do not use a matching local private copy
  when remote content is unavailable or mismatched. Ingredient list processing uses eight concurrent
  registry/content reads per chunk, avoiding unbounded fan-out. No live latency claim is made.
- A confirmed Ingredient credential retry reconstructs its registration metadata from the chain
  credential CID and verifies the signed VC. Local issuance data remains a cache and legacy random
  credential-ID discovery aid, but cannot substitute edited metadata. It is not rewritten on every
  matching retry. A tampered-local-metadata regression passes.
- On-chain custody offers no longer persist a private copy while the wallet transaction is
  unconfirmed. Confirmed reads use the chain CID and encrypted IPFS. The modern company proof inbox
  skips its full local evidence-journal scan when shared registry references are available. Pending
  and older deployment paths still have local dependencies.
- Retired the direct Ingredient delivery assignment/response/pickup/receipt action path and the
  standalone approved-receipt contract function. New Ingredient orders remain custody-only, with
  seller approval followed by Distributor delivery and Manufacturer physical receipt. Older
  listing/proposal/allocation/dispatch/receipt contract functions remain in source and need a
  separate caller/stock audit before removal.
- Latest checks: API 878, web 978, SSI 86, local contracts 82 and Ingredient batch 35 tests passed;
  workspace typechecks and production build passed. Local approval fixtures measured 304,507 gas
  Ingredient and 688,283 gas Product. The 40-order/20-catalogue mock run reported 367 cold and
  80 warm read-model contract reads, with zero IPFS downloads in that fixture; it is not a
  whole-system benchmark. Live RPC/IPFS, browser/wallet/camera and complete flow gas totals remain
  unverified. No deployment, reset or user-file deletion occurred.
  Latest compiled runtime/init bytes are Orders 23,052/43,516; IngredientDelivery
  19,344/19,805; ProductDelivery 8,114/8,397; CustodyTransfer 23,403/32,246.
  Orders has 1,524 bytes of runtime headroom under 24,576. These are local compiler artifacts,
  not a deployment gas quote.
  Local mined operational legs now measure 2,366,616 gas across six Ingredient transactions
  (warehouse decision/receipt, custody placement, Supplier approval, Distributor dispatch,
  Manufacturer receipt) and 2,560,258 gas across five Product transactions (custody intake
  dispatch/receipt, Manufacturer approval, Distributor dispatch, Retailer receipt). These omit
  registration, order creation, credential issuance/proofs and deployment. They are reproducible
  local totals, not complete business-flow or live fee measurements; no gas price is assumed.
  Review found and fixed the no-registry proof inbox fallback: shared discovery now returns
  `undefined` when unconfigured, so supported local requests remain visible. Confirmed Ingredient
  credential retries also tolerate an unreadable local journal when the chain reference exists.
  Confirmed Manufacturer and Distributor transfer retries check the anchored shipment before
  current product/inventory/arrival checks, including after receipt; the same chain hash/CID and
  encrypted payload binding still applies. Both paths have focused status-2 regressions.
  Company Role VP request listings no longer scan/decrypt the issuance journal just to fill an
  optional issuer display name. The verified disclosed name, when present, and issuer DID remain;
  an undisclosed name is left absent. The existing signed credential source remains chain CID
  first, with a legacy local fallback outside this display path.
  The confirmed own Company Role identity/verification read no longer requires an issuance
  repository to be configured when encrypted CID retrieval is available. A fresh-service test
  now omits that repository entirely while verifying the signed credential and chain status.
  Modern Company Role issuance no longer reads the local journal before an unapproved attempt
  or writes an approved credential copy on retry. It retrieves and verifies the chain CID,
  including application, role and expiration binding. A second service with no issuance
  repository resumes approved registration/status; an older v2 record without remote retrieval
  retains its explicit local fallback. The corrupt journal remains untouched in the regression.
  Review caught an expiry ordering regression: status now checks exact chain registration
  binding and returns `INACTIVE` for expired/inactive registered credentials before attempting
  current-date VC verification. A remote-backed expired-status regression passes.
  A confirmed shared certification download no longer prefers a local attachment record.
  The verified VP's document CID selects encrypted IPFS content, and the disclosed SHA-256 must
  match the decoded file. Focused access tests cover unavailable/wrong CID, wrong hash, omitted
  entry, expired presentation and Supplier authorization with a local repository that throws
  if read.
  Retailer source-evidence options now read linked Ingredient metadata from the confirmed batch
  CID as well as Product metadata from its confirmed CID. A fresh-service style test covers both
  names and rejects a validly parsed but hash-mismatched Ingredient payload. Product and linked
  Ingredient option reads now process two at a time at each level, keeping the new IPFS path
  below the content store's two-download transport concurrency; a five-link fixture peaks at
  two concurrent Ingredient reads. This bounds request fan-out, not total history size.
  When remote credential retrieval is configured, a missing chain Ingredient Credential/CID now
  yields no source credential instead of falling back to a local issuance record. The legacy
  no-remote-store branch remains isolated. A regression proves the local repository is not read.
  The same fail-closed rule now applies to a Company Role evidence source when its chain content
  reference is missing. A regression proves no local issuance list read. After this change,
  full API 880, web 978, SSI 86 and local contract 82 tests passed; root typecheck and production
  build passed. The remaining mixed journals and full recovery/performance gates are still open.
  Custody Company Role VP material now also requires a chain CID when remote retrieval is
  configured. Its fixture provides encrypted CIDs for all three Company VCs, and a missing-CID
  regression proves the local issuance list is not read. The full API suite passed 881 tests and
  root typecheck passed after this API-only change. This does not establish whole-flow recovery.
  Custody Ingredient Batch VP source had a local-first read. Remote-enabled requests now load
  the chain credential CID; missing CID fails closed. The certification fixture publishes its
  test credential at that CID, and a new regression proves the local record is not read. Full
  API 882, workspace typechecks and production build passed after this change. Web 978, SSI 86
  and local contracts 82 were not changed by this API slice and retain their prior passing runs.
  Confirmed evidence request/response content and custody receipt details now prefer their
  anchored encrypted CIDs over local payload copies when remote retrieval is configured.
  Focused tests cover stale local payloads and remote failures. A broad order custody-offer
  chain scan was prototyped but reverted after read-only review found an unrelated old missing
  CID could fail a current shipment view and increase cold-load work with offer history.
  Exact-reference offer enrichment remains open. Full API 888, root typecheck and build pass;
  no deployment or user-file deletion occurred.
  Modern evidence request preparation now checks the deterministic request ID on chain before
  uploading. It writes no preconfirmation business journal; a confirmed retry is reconstructed
  from the encrypted request CID. Modern technical verification does not save a local PASSED
  marker, and acceptance performs the full signed-presentation verification itself. The two
  review UIs retain a successful verification in page state; refreshing requires re-verification.
  A fresh independent API with no business record prepares acceptance, and verification survives
  a corrupt local journal. Full API 889, root typecheck and production build passed. Independent
  read-only review found no concrete blocker; old compatibility flows still retain their journal.

## 2026-12-07 — Phase A & Phase B completion (storage scan removal, benchmarks, reliability matrix)

- Replaced `OrdersService.loadStoredCustodyOffers()` (`production-flow.json` `transfers` scan) with:
  1. `inboundProductTransfers` from `readLogistics` (`CustodyTransfer` `TransferCreated` events) and lazy `receivingLocation` lookup for `inboundTransferFor`.
  2. Exact-reference `CustodyOfferRegistry.shipmentToOffer` + `getOffer` + `retrieveAndDecrypt` in `offerByShipmentId`, cached per shipment and degrading cleanly if an optional offer pin is unavailable.
- Removed `loadStoredCustodyOffers` and `inboundProductTransfer`; updated `orders.test.ts` (164/164) and added fresh-backend recovery + unavailable-offer-CID test in `fresh-backend-recovery.test.ts` (4/4).
- Measured whole-system cold/warm & growing-history API benchmark (`system-benchmark.test.ts`, 25 unrelated custody-offer records in `production-flow.json`):
  - 20 orders: cold 8.3 ms (211 contract reads, 15 event queries, 2 IPFS downloads, 19 cache hits, 21 decrypts — down from 46); warm p50 1.4 ms / p95 1.7 ms (0 IPFS downloads, 21 cache hits); 53.9 MB heap / 137.6 MB RSS.
  - 80 orders: cold 5.5 ms (811 contract reads, 15 event queries, 2 IPFS downloads, 79 cache hits, 81 decrypts — down from 106); warm p50 4.7 ms / p95 5.8 ms (0 IPFS downloads, 81 cache hits); 53.7 MB heap / 155.2 MB RSS.
- Measured SSI Batch VC & selective VP verification latency (`batch-sd-jwt.test.ts`, 20 iterations, Veramo SD-JWT): VC verify p50 2.08 ms / p95 2.89 ms; VP verify p50 1.95 ms / p95 2.33 ms.
- Measured local contract gas (`packages/contracts` Hardhat, 82/82 passing): Ingredient approval 304,507 gas; Ingredient custody-order legs 2,366,616 gas (6 txs); Product approval 688,283 gas atomic vs 746,967 gas separate (58,684 gas / ~7.9% saved, 1 vs 2 wallet txs); Product custody-order legs 2,560,270 gas (5 txs).
- Verified failure, concurrency, restart, cache-rebuild, and reorg suites: `contract-events.test.ts` (25/25), `read-model.test.ts` (6/6), `auth-concurrency.test.ts` (7/7), `operational-performance.test.ts` (5/5), `business-workflows.test.ts` (18/18), `ipfs-recovery.test.ts` (5/5), `filebase-ipfs-upload.test.ts` (12/12), `ipfs-request-volume.test.ts` (12/12).

## 2026-12-07 — Contract layout evaluation (Task 4)

- Evaluated consolidating the traceability contracts into a single monolithic contract against Ethereum EIP-170 (24,576-byte runtime) and EIP-3860 (49,152-byte initcode) limits without proxies (excluded by plan):
  - Current compiled runtime / initcode sizes (solc 0.8.34): `SupplyChainOrders` 23,052 / 43,516 B; `IngredientDelivery` 19,344 / 19,805 B; `CustodyTransfer` 23,403 / 32,246 B; `ProductDelivery` 8,114 / 8,397 B.
  - Combined runtime bytecode of just those 4 modules is 73,913 bytes (~3.0x the 24,576-byte EIP-170 limit). Even pairing `SupplyChainOrders` + `IngredientDelivery` (42,396 B) exceeds 24,576 B.
- Conclusion: a single monolithic contract is non-deployable on Ethereum/Sepolia without forbidden proxy/diamond machinery. The smallest deployable, maintainable, and secure layout is the modular custody-only suite (`StakeholderRegistry`, `CredentialRegistry`, `CompanyProofRegistry`, `EvidenceRegistry`, `IngredientRegistry`, `ProductRegistry`, `CustodyTransfer` + `ProductDelivery`, `SupplyChainOrders` + `IngredientDelivery`, `CustodyOfferRegistry`).

## 2026-12-07 — Phases C & E completion (legacy contract/API selector removal)

- Removed retired `propose`, `allocate`, `dispatch`, `receiveIngredient`, `_release`, `getShipment`, and `getOrderShipments` from `SupplyChainOrders.sol`; retargeted `appendCorrection` to `ingredientDelivery.getRoadShipment(shipmentId)` (accepting custody road shipment status 2 or 3).
- Removed retired `propose`, `allocate`, `dispatch`, and non-product `receipt` (`receiveIngredient`) from `orders.schema.ts` and `orders.service.ts`; updated `orders.test.ts` (152/152) with negative 400 validation checks.
- Migrated `SupplyChainOrders.ts` (`buildFixture`, `custodyReceiveIngredient`, `preserves product links...`, `appendCorrection`) to the custody-only flow and added selector-absence checks.
- Compiled `SupplyChainOrders.sol` with `solc 0.8.34` and ran `npm.cmd run test --workspace @tracechain/contracts`: **77/77 passing**.
- Updated deployed runtime sizes: `SupplyChainOrders` **18,182 B** (down from 23,052 B; 6,394 B below 24,576 B), `IngredientDelivery` 19,344 B, `CustodyTransfer` 23,403 B, `ProductDelivery` 8,114 B.
- Updated gas measurements: Ingredient approval 304,485 gas; Ingredient custody legs 2,366,160 gas (6 txs); Product approval 687,821 gas atomic vs 746,967 gas separate; Product custody legs 2,559,104 gas (5 txs).

## 2026-12-07 — Phase D & Phase F final acceptance

- Phase D workflow suites passed: API (`business-workflows.test.ts` 18, `batch-runtime.test.ts` 15, `ingredient-credential.test.ts` 14, `product-credential.test.ts` 20 = 67 tests) and Web (`ProductDeliveryPanel.test.tsx` 8, `BatchEvidenceUI.test.tsx` 10, `SupplierWorkflow.test.tsx` 12, `OrdersPage.test.tsx` 39, `ShipmentsWorkspace.test.tsx` 61 = 130 tests).
- Final sequential verification passed across all workspaces:
  - `npm.cmd run typecheck`: passed
  - `npm.cmd run build`: passed
  - `npm.cmd run test --workspace @tracechain/contracts`: **77 passed**
  - `npm.cmd run test:ssi`: **87 passed** (6 files)
  - `npm.cmd exec --workspace @tracechain/api -- vitest run`: **878 passed** (67 files)
  - `npm.cmd run test:frontend`: **978 passed** (106 files)
  - Total: **2,020 tests passed**.
- Externally blocked / user-run operational checks: live Sepolia deployment, live IPFS pinning, physical MetaMask signing, and physical camera/QR scanning.

## 2026-12-07 — Post-audit completion (ABI, contract tightening, storage, and 20/100/1000 scaling)

- Updated `getTransfer(bytes32)` ABI tuples from 12 to 14 fields (adding `senderCredentialId` and `recipientCredentialId`) in `apps/api/src/modules/blockchain/blockchain-gateway.service.ts`, `apps/api/src/modules/production-flow/production-flow.gateway.ts`, and `packages/contracts/scripts/seed-custody-transfer.ts`.
- Updated `packages/contracts/scripts/seed-custody-transfer.ts` to use `IngredientDelivery` + `SupplyChainOrders` custody flows and updated `packages/contracts/scripts/configure-sepolia.ts` to verify `CustodyOfferRegistry` bytecode and wiring when configured.
- Removed dead order-forwarding/reservation entry points (`recordOrderLocations`, `reserveOrder`, `releaseOrder`, `dispatchOrder`, `forwardOrder`, `forwardOrderAt`) from `CustodyTransfer.sol`, reducing `CustodyTransfer` to **19,994 B** runtime / **28,809 B** initcode (down from 23,403 B / 32,246 B); removed retired `action: 'forward'` and dead `mode !== 1` check from `orders.schema.ts` and `orders.service.ts` (verified in `orders.test.ts`).
- Tightened `CustodyOfferRegistry.createOffer` to enforce `ingredients.isValidTraceabilitySource(batchId)` (`kind == 1`) and `products.isTransferable(batchId)` (`kind == 2`), verified with a new negative test in `CustodyOfferRegistry.test.ts`; compiled `CustodyOfferRegistry` is **10,524 B** runtime / **11,043 B** initcode.
- Closed remaining storage-migration gaps: made `receiptRepository` optional in `CustodyTransferService.persistWorkflow` (verified in `custody-transfer.test.ts` with `receiptRepository: undefined`) and added encrypted-IPFS `retrieveAndDecrypt` fallback in `IngredientBatchService.verifyAttachments` when local `.attachments` index is absent (verified in `ingredient-batch.test.ts`).
- Extended `apps/api/src/modules/orders/system-benchmark.test.ts` to 20, 100, and 1,000 orders:
  - 20 orders: cold 7.2 ms (211 reads, 15 event queries, 2 IPFS downloads, 19 cache hits, 21 decrypts); warm p50 1.6 ms / p95 1.7 ms (0 IPFS downloads, 21 cache hits); 53.7 MB heap / 137.6 MB RSS.
  - 100 orders: cold 5.5 ms (1,011 reads, 15 event queries, 2 IPFS downloads, 99 cache hits, 101 decrypts); warm p50 5.8 ms / p95 7.1 ms (0 IPFS downloads, 101 cache hits); 59.9 MB heap / 155.3 MB RSS.
  - 1,000 orders: cold 46.0 ms (10,011 reads, 15 event queries, 2 IPFS downloads, 999 cache hits, 1,001 decrypts); warm p50 41.1 ms / p95 43.1 ms (0 IPFS downloads, 1,001 cache hits); 115.1 MB heap / 213.0 MB RSS.
- Enforced mandatory Product Batch VC (`CredentialType.Product = 4`) on-chain in `ProductRegistry.sol` (`registerProductCredential` + `isTransferable`), closing the direct-contract bypass across `ProductRegistry`, `CustodyTransfer`, `ProductDelivery`, `SupplyChainOrders`, and `CustodyOfferRegistry`; updated `batch-runtime.ts` and `production-flow.gateway.ts` to link `registerProductCredential` after `CredentialRegistry.registerCredential`. Compiled `ProductRegistry` is **8,559 B** runtime / **8,906 B** initcode.
- Blocked standalone `CustodyTransfer.createTransfer` when `supplyOrders != address(0)`, keeping `CustodyTransfer` at **20,021 B** runtime / **28,836 B** initcode.
- Added `*.sol` and `packages/contracts/types/` to `.prettierignore` and formatted the entire repository so `npm.cmd run format:check` exits `0`.
- Blocked `kind == 1` (Ingredient) direct orders in `SupplyChainOrders.sol` (`requestOrder` / `requestBatch` revert with `InvalidState`); `SupplyChainOrders` is **18,210 B** runtime (`79/79` contract tests passing).
- Retired standalone transfer API routes `/api/production-flow/transfers/prepare` and `/api/production-flow/distributor/transfers/prepare`, `prepareTransfer` / `prepareDistributorTransfer`, `TransferToDistributorPage.tsx`, and direct-delivery `GET/PUT /:referenceId/pickup` routes (`pickupPlan`, `PickupPlanPanel.tsx`).
- Removed `company-role.json` fallback readers from `ssi.service.ts` (`getMyCompanyIdentity`, `anchoredIssuance`) and `custody-credential-vp.ts` so confirmed Company Role credentials resolve strictly from chain + IPFS.
- Wired `ReadModelGateway` into `system-benchmark.test.ts` (warm `contractReads === 0` across 20, 100, and 1,000 orders; 1,000 orders warm p50 52.4 ms / p95 65.3 ms) and added a real localhost HTTP `IpfsEncryptedCredentialStore` pinning/gateway recovery test in `fresh-backend-recovery.test.ts` (`6/6`).

## 2026-12-07 — Audit fixes (`tasks/audit-fixes.json` items 1–6)

- **Fix 1 & 2 (`custody-offers.ts`, `orders.service.ts`, `orders.api.ts`, `CustodyOffersWorkspace.tsx`, `custody-offers-onchain.test.ts`, `CustodyOffersWorkspace.test.tsx`):** Bounded `CustodyOffers.list` and `OrdersService.listCustodyOffers` to 8 concurrent lookups/enrichments and isolated per-offer CID/hash/decryption/term-conflict errors into `unavailableOffers` (no unverified private claims; `get`/`act` remain fail-closed), and surfaced `unavailableOffers` with offer ID and reason in `CustodyOffersWorkspace`. `custody-offers-cold-140` passed with 140 related cold offers + 10 unrelated offers (`140` downloads, `peakDownloads: 8`, `292.2 ms`, `0` `IPFS_BUSY`).
- **Fix 3 (`SupplyChainOrders.sol`, `SupplyChainOrders.ts`, `read-model.test.ts`):** Added `LocationUpdated(bytes32 indexed location, bytes32 detailsHash)` in `updateLocation` (`70,714` -> `72,146` gas, +1,432 gas; `SupplyChainOrders` `18,317` B runtime) and verified `ReadModelGateway` invalidates only affected location/shipment entries. Sepolia redeployment remains the user's step.
- **Fix 4 (`read-model.ts`, `read-model.test.ts`):** Added `READ_MODEL_LIMITS` (`maxAgeMs: 600_000`, `maxEntries: 15_000`) with TTL pruning and LRU eviction on read/save/startup (`15,500` unique reads -> `15,000` retained entries, `3,075,104` B JSON, `62.2 MB` heap).
- **Fix 5 (`encrypted-credential.store.ts`, `ipfs-request-volume.test.ts`):** Added streamed `MAX_ENVELOPE_RESPONSE_BYTES = 24 MiB` enforcement in `downloadEnvelope` (checks `Content-Length` and per-chunk streamed bytes before `JSON.parse`/decryption; rejects absent/false `Content-Length` oversized streams, allows valid 17 MiB envelopes and retries).
- **Fix 6 (`tasks/todo.md`, `tasks/plan.md`, `tasks/performance-audit.md`, `docs/PROGRESS.md`):** Reconciled completion claims, retained explicit unverified status for absent pre-refactor baselines and live operator checks, and documented Sepolia redeployment as user-owned.

## 2026-12-07 — Post-audit gap closure (clean dist rebuild, integrated recovery, endpoint benchmarks)

- Deleted stale `apps/api/dist` and ran clean `npm.cmd run build` so `product-access.repository.d.ts` no longer exists under `apps/api/dist`.
- Extended `apps/api/src/modules/orders/fresh-backend-recovery.test.ts` (5/5 passing) with an integrated fresh-backend recovery test covering `ApplicationManifestService`, `IngredientBatchService.verifyAttachments` (IPFS fallback without `.attachments`), and `CustodyTransferService.getTransfer` (without `custody-receipts.json`), asserting all local business JSON files remain absent (`ENOENT`).
- Extended `apps/api/src/modules/orders/system-benchmark.test.ts` (4/4 passing) with a 40-order endpoint-level breakdown (`actionCounts`: cold 4.0 ms / warm p50 0.0 ms; `browse`: cold 0.5 ms / warm 0.0 ms; `shipment-workspace`: cold 2.7 ms / warm 0.4 ms; `order-detail`: cold 0.5 ms / warm 0.2 ms; 0 warm IPFS downloads across all endpoints).
- Updated `tasks/plan.md`, `tasks/completion-audit.md`, `tasks/storage-audit.md`, `tasks/performance-audit.md`, and `docs/PROGRESS.md` so only live operational tests (live Sepolia deployment, live MetaMask signing, live browser/camera QR scan, live Pinata/RPC timing) remain reserved for the operator.
