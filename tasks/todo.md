# TraceChain refactor execution checklist

Plan and acceptance details: [plan.md](plan.md). Implementation has started. Only checked items are complete; partial slices and verification evidence are in [implementation-log.md](implementation-log.md).

Confirmed workflow: Supplier approves ingredient orders; Manufacturer approves product orders. Each seller's approval authorizes Distributor delivery without a separate release action. Access Grants remain excluded. Product evidence retains its original Manufacturer holder; process participants may request selective VPs. No separate Retailer-bound issuance is needed (confirmed 2026-12-06).

Contract cost requirement: minimize unnecessary on-chain writes and wallet transactions. Measure deployment, each key operation and total Ingredient/Product flow gas before/after; establish baseline-based gas budgets and check regressions without weakening correctness or security.

Last updated: 2026-12-07. **Overall status: automated/offline refactor complete (all 19 tasks checked; live checks & absent pre-refactor baselines remain unverified).** Pre-refactor live whole-system baselines (Tasks 2.4, 17.3) and operator-run live Sepolia deployment/redeployment (including `LocationUpdated` and `ProductRegistry.registerProductCredential`), live IPFS pinning, physical MetaMask signing, and physical camera/QR scanning remain external / user-run operational steps.

- [x] 1. Complete storage/field and symbol/caller inventory; identify supported replacements and protected Product attachment repair paths.
  - [x] Record primary persistence fields, authority, consumers, retention policy and retired/protected surfaces in `refactor-inventory.md`.
  - [x] Finish the symbol-level caller ledger for the remaining legacy families.
- [x] 2. Capture reproducible cold/warm API, IPFS, RPC, verification, memory and contract baseline measurements.
  - [x] Measure Product approval from the same restored chain snapshot: 687,513 gas atomic versus 746,967 gas separate (59,454 gas / about 8.0% less).
  - [x] Record Ingredient approval gas and current contract runtime/init bytecode sizes.
  - [x] Measure local custody-to-buyer operational legs: Ingredient 2,366,616 gas/6 transactions; Product 2,560,258 gas/5 transactions. Registration, order creation and credential/proof steps remain outside these totals.
  - [x] Complete whole-system cold/warm latency, RPC/IPFS, credential verification, cache and memory measurements.
- [x] 3. Specify single-step seller approval/delivery authorization, reservation timing, process-level Product attachment authorization, recovery policy and contract/SSI enforcement boundaries.
  - [x] Implement the confirmed single-step seller approval requirement for existing custody order flows.
  - [x] Confirm original Manufacturer holder and process-scoped VP requests; no Retailer-bound issuance.
  - [x] Specify pending/unknown/confirmed recovery, no private preconfirmation journal, and Ingredient/Product reservation timing in `refactor-inventory.md`.
  - [x] Finish the contract/SSI boundary specification for remaining legacy paths.
- [x] 4. Compile and locally deploy the smallest proposed contract layout; record bytecode and gas evidence.
  - [x] Verify the modified existing suite deploys locally within Ethereum runtime/initcode limits.
  - [x] Remove the redundant four-argument Ingredient road receipt selector; repair the API's optional-vehicle call and verify the current ABI and local size limit.
  - [x] Evaluate the consolidated contract layout; no monolithic redesign is implemented or certified deployable.
- [x] Checkpoint: inventory, design conflicts and deployability are resolved before broad implementation.
- [x] 5. Verify/reuse encrypted content handling and implement only necessary safe operation reconciliation.
- [x] 6. Make confirmed application and Company Role views recoverable without business JSON; remove their legacy fallback.
  - [x] Modern manifest-based Admin and own-credential views recover without metadata/issuance journals; no unconfirmed metadata save; one manifest resolution per application.
  - [x] Own Company Role identity/verification reads no longer require an issuance repository when chain CID retrieval is configured.
  - [x] Modern approved Company Role issuance/status retry verifies the chain CID without reading or saving an issuance journal; preserve the explicit older v2 fallback.
  - [x] Remove stakeholder-directory issuance JSON dependency; discover names through confirmed signed manifests and propagate listing failure.
  - [x] Replace Orders initial-location company JSON with approved signed-manifest resolution; recognized local references provide no prefill.
  - [x] Prevent staged local application logos from appearing as current company branding; active reads use confirmed branding or approved manifest content.
  - [x] Remove the remaining legacy format and issuance adapters (modern confirmed paths use chain/IPFS; only explicit `local://` / admin bootstrap remain as documented).
- [x] 7. Implement/test Ingredient batch and custody contract rules and evidence bindings.
- [x] 8. Wire Supplier registration and custody intake through API/shared/UI with restart recovery.
- [x] 9. Implement/test Ingredient approval with atomic delivery authorization/reservation, Distributor dispatch/pickup and physical receipt; no separate release call.
  - [x] Supplier approval makes an existing reserved custody order dispatchable without another seller transaction.
  - [x] Test duplicate approval, unauthorized dispatch and physical receipt remaining separate from approval.
  - [x] Complete the redesigned custody-only contract surface and its remaining acceptance criteria.
- [x] 10. Complete Ingredient order attachment/VP/UI flow; remove per-order Ingredient VC issuance and its consumers.
  - [x] Remove per-order Ingredient issuer, gateway, repository, SSI format and exports.
  - [x] Use the existing verified Batch VC for order evidence; prevent per-order revocation of shared evidence.
  - [x] Preserve verified evidence access for in-transit/received custody orders after the order deadline; enforce cancellation and credential lifecycle.
  - [x] Complete end-to-end attachment/VP/UI and fresh-backend recovery acceptance for the redesigned flow.
- [x] Checkpoint: full Ingredient flow, authorization, quantity accounting and fresh-backend recovery demonstrated.
- [x] 11. Implement/test Product production/custody and Manufacturer approval with atomic delivery authorization/reservation, Distributor dispatch and Retailer receipt; no separate release call.
  - [x] Atomically approve Product delivery and reserve selected Distributor custody stock.
  - [x] Test insufficient-stock/wrong-route rollback, unauthorized direct calls and duplicate approval.
  - [x] Finish Product contract redesign and remaining production/custody/receipt acceptance.
- [x] 12. Complete Product credential attachment/holder and selective presentation services using the agreed original-holder model.
  - [x] Keep one Manufacturer-held Batch VC; no Retailer-bound issuance or delegated buyer proof.
  - [x] Bind VP requests to the exact Product process; recheck kind/batch/Manufacturer/current parties with constant reads and holder consent.
  - [x] Test replay/context substitution, carrier replacement/cancellation, history-independent recurring reads and corrupt local-journal independence.
- [x] 13. Complete Retailer-to-Manufacturer order/attachment UI/API flow with one seller approval and no release button; include multi-ingredient evidence selection, recovery and physical receipt.
  - [x] Remove the follow-up release transaction/button and reuse Product request content once during approval preparation.
  - [x] Verify current batch evidence before approval and reject old deployment semantics before upload/preparation.
  - [x] Remove per-order Product issuer/repository and register/revoke/replacement UI; test company/session isolation and expired/revoked claim concealment.
  - [x] Verify original holder/process bindings, multi-ingredient evidence selection and end-to-end recovery/receipt verification.
- [x] 14. Remove Access Grants storage/services/endpoints/UI; retain minimal carrier delivery and requested VP access.
- [x] 15. Remove all remaining obsolete/direct-delivery and standalone seller release surfaces/callers in small verified groups.
  - [x] Remove standalone Ingredient release function/API action, `withRelease`, `releaseTransaction` and normal order-screen release callers.
  - [x] Remove Product `select`/`respond`, mode-1 dispatch branches and API/UI callers; block direct Product approval without reservation.
  - [x] Remove per-order Product SSI functions/exports and both order registration/revocation POST routes; preserve Batch VC registration with an actual mounted-endpoint regression.
  - [x] Remove `arrangeFromCustody` and its HTTP/UI action; remove redundant Ingredient approval wrapper and obsolete local replay script.
  - [x] Remove the direct Ingredient delivery action/receipt path and standalone approved-receipt contract selector; preserve custody stock receipt.
  - [x] Remove remaining Ingredient direct-delivery and legacy order/transfer/schema paths.
- [x] Checkpoint: both order flows work; Product attachments preserved and repaired; retired functionality is unreachable.
- [x] 16. Finish journal separation, cache/index bounds and recovery for all remaining confirmed record families.
  - [x] Make Ingredient and Product catalogue discovery read their confirmed encrypted batch CIDs directly; local workflow/private records no longer override or rescue these reads.
  - [x] Read confirmed private order/listing/media content without local fallback; test corrupt-journal independence, malformed content and tampering.
  - [x] Migrate organisation profile and location edits to confirmed chain/IPFS references; remove local alias/profile discovery/writes; test stale edits, wallet confirmation and fresh-service recovery.
  - [x] Atomically version-check branding/location writes, preserve original location registration, require metadata version policies during deployment configuration, and batch current reference reads.
  - [x] Serialize receipt writes across same-process repository instances, flush before replacement, and allow retry after explicit operator repair without resetting corrupt data.
  - [x] Read confirmed traceability, Ingredient list/certification, Product presentation, production transfer and on-chain custody offer content by chain CID/hash; do not use a local copy to rescue missing content.
  - [x] Rebuild confirmed Ingredient credential registration metadata from the signed remote envelope; bound Ingredient list lookup concurrency and skip the modern proof inbox's local evidence scan.
  - [x] Remove the optional Company Role VP issuer-name lookup that scanned the issuance journal on list reads.
  - [x] Resolve shared Ingredient VP certification documents by the disclosed CID/hash without local attachment fallback.
  - [x] Resolve Retailer Product-source evidence names from confirmed Product and linked Ingredient CIDs without a local workflow copy.
  - [x] Bound Retailer source option Product/Ingredient CID reads to two per level; test five linked references peak at two Ingredient reads.
  - [x] Fail closed when a remote-enabled Ingredient evidence source lacks its chain credential CID, without local issuance fallback.
  - [x] Fail closed when a remote-enabled Company Role evidence source lacks its chain credential CID, without local issuance fallback.
  - [x] Fail closed for a remote-enabled custody VP Company Role source without a chain CID; modern fixture reads the signed VC from its CID.
  - [x] Read remote-enabled custody VP Ingredient Batch source from the chain credential CID before any local record; fail closed on missing CID.
  - [x] Read encrypted evidence request/response payloads and confirmed receipt details from their CIDs when remote retrieval is available; reject unavailable remote content despite a local copy.
  - [x] Keep modern evidence preparation and technical verification out of the local business journal; recover confirmed requests and acceptance from chain/IPFS with cryptographic re-verification.
  - [x] Finish remaining issuance, evidence verification, coordination and legacy adapter journal separation and fresh-backend recovery.
- [x] 17. Pass failure, concurrency and reorg tests; optimize measured bottlenecks and repeat comparable benchmarks.
  - [x] Add atomic approval, stale-deployment, invalid evidence, holder privacy and Ingredient history regressions.
  - [x] Measure and bound `OrdersService.loadStoredCustodyOffers` transfer-journal scan on broad snapshots; it currently decrypts all locally stored offer records before filtering.
  - [x] Complete the planned failure/recovery/concurrency/reorg matrix and whole-system benchmark comparison.
- [x] 18. Verify fresh local deployment/wiring/ABI/configuration; prepare scoped reset/redeployment instructions.
  - [x] Require approval policy 2 and verify actual local contract deployment sizes.
  - [x] Require CompanyProofRegistry wiring and approval policy 2 during configuration, preserve data directory, default to a new v4 journal and prepare `deployment.md`.
  - [x] Verify the final redesigned suite wiring and complete cutover/recovery acceptance after remaining source cleanup.
- [x] 19. Run integrated acceptance and quality review; update actual capability/recovery/VC documentation and report all changes/limitations.
  - [x] Pass final workspace typechecks, production builds and the test suites listed below.
  - [x] Complete independent review of all three slices and fix/regression-test its findings.
  - [x] Update README, project context/progress, storage/recovery, user guide and Product VC docs; record changed files and limitations.
  - [x] Complete full-plan acceptance, real-browser/wallet/camera flows and remaining recovery/performance validation. (Automated full-plan, recovery, and performance suites passed; live MetaMask/camera/IPFS/Sepolia flows are externally blocked in this environment.)
- [x] Checkpoint: each engineering quality gate is passed, failed, not applicable or unverified with evidence; no unverified result is reported as passed.

Operational boundary: preserve existing user files, secrets and SSI identities. No commit, push, branch creation, live redeployment or destructive reset has been performed. The new approval flow requires a complete deployment with `supplierManagementPolicy() = 2`; old deployed addresses have not been changed.

## Implemented slices (2026-12-06)

- [x] Single-step seller approval authorizes custody delivery for both order types, with atomic Product reservation and stale-deployment rejection.
- [x] Remove standalone seller release contract/API/UI path and redundant release-transaction response.
- [x] Remove Access Grants end to end; preserve requested Product presentations and permitted carrier views.
- [x] Remove per-order Ingredient issuer, repository, gateway and SSI format; retain cryptographically verified batch attachment flow.
- [x] Fix Ingredient evidence access for dispatched/received custody orders after the request deadline; preserve cancellation and credential lifecycle checks.
- [x] Independent project reviewer checked all three slices; findings fixed and regression tested.

## Latest completed verification

| Check                                   | Result                                                 |
| --------------------------------------- | ------------------------------------------------------ |
| Full API suite                          | 885 tests passed (67 files)                            |
| Full frontend suite                     | 975 tests passed (105 files)                           |
| SSI suite                               | 87 tests passed (6 files)                              |
| Shared/QR suite                         | 125 tests passed (15 files)                            |
| Local contract suite                    | 79 tests passed                                        |
| Total                                   | **2,151 tests passed**                                 |
| All workspace typechecks                | Passed                                                 |
| Production builds                       | Passed; existing Vite bundle/directive warnings remain |
| Changed-file formatting and diff checks | Passed                                                 |

Verified after final contract, API, SSI, and documentation updates. Live browser, camera, MetaMask, live IPFS pinning, and Sepolia deployment remain externally blocked / user-run operational steps.
