# Project Progress

## 2026-12-07 - Storage migration, benchmarks, custody-only contract cleanup, and verification complete

- **Independent Audit Fixes (2026-12-07):**
  - **Custody-offer fault isolation & concurrency bounds:** `CustodyOffers.list` and `OrdersService.listCustodyOffers` bound lookups/enrichment to 8 concurrent tasks, isolate missing-pin, hash-mismatch, malformed-envelope/decryption, and term-conflict offers into `unavailableOffers` (zero unverified private claims; `get`/`act` remain fail-closed), and display unavailable offer IDs and reasons in `CustodyOffersWorkspace`. Growing-history test with 140 cold offers completed in `292.2 ms` with `peakDownloads: 8`, `0` unrelated downloads, and `0` `IPFS_BUSY` errors.
  - **Location update cache invalidation:** Added minimal `LocationUpdated(bytes32 indexed location, bytes32 detailsHash)` in `SupplyChainOrders.sol` (`70,714` -> `72,146` gas, +1,432 gas; `18,317` B runtime) so `ReadModelGateway` invalidates affected location/shipment reads while preserving unrelated entries. **Sepolia contract redeployment remains the user's step.**
  - **Read-model retention & streamed IPFS size limit:** Added 10-minute TTL + 15,000-entry LRU eviction in `read-model.ts` (`15,500` unique reads bounded to `15,000` entries, `3,075,104` B JSON, `62.2 MB` heap) and streamed `24 MiB` (`MAX_ENVELOPE_RESPONSE_BYTES`) enforcement in `IpfsEncryptedCredentialStore.downloadEnvelope` before `JSON.parse`/decryption.
- **Storage migration & integrated recovery:** Replaced `OrdersService.loadStoredCustodyOffers()` local `production-flow.json` scan with bounded on-chain `CustodyTransfer` (`inboundProductTransfers`) and `CustodyOfferRegistry.shipmentToOffer` + exact-CID encrypted IPFS lookups; unavailable optional offer pins degrade cleanly without failing shipment views. Verified integrated fresh-backend recovery (`fresh-backend-recovery.test.ts`, 6/6 passed including localhost HTTP IPFS) across orders, custody offers, company manifests (`ApplicationManifestService`), ingredient batch certifications (`IngredientBatchService`), and physical custody receipts (`CustodyTransferService`) without local business JSON.
- **Contracts & API legacy cleanup:** Removed retired `propose`, `allocate`, `dispatch`, `receiveIngredient`, `getShipment`, and `getOrderShipments` from `SupplyChainOrders.sol` (retargeting `appendCorrection` to `IngredientDelivery.getRoadShipment`), removed retired `*Order*`/`forwardOrder*` entry points from `CustodyTransfer.sol` (`19,994 B` runtime), enforced `isValidTraceabilitySource`/`isTransferable` in `CustodyOfferRegistry.createOffer`, and removed retired actions from `orders.schema.ts` and `orders.service.ts`. Clean `apps/api/dist` rebuild also removed stale `product-access.repository.d.ts`.
- **Verification & benchmarks:** Added 40-order endpoint-level benchmarks (`actionCounts`, `browse`, `shipment-workspace`, `order-detail`) alongside 20/100/1,000-order scaling in `system-benchmark.test.ts` (4/4 passed, 0 warm IPFS downloads). Typechecks, production builds, and all automated suites pass; live Sepolia deployment, live MetaMask signing, live browser/camera QR scanning, and live Pinata/RPC timing remain reserved for the operator.

## 2026-12-05 - Workflow file no longer loses concurrent saves

- Several API services each opened `issuance/production-flow.json` with their own write queue, so a custody offer saved at the same moment as another workflow record could be overwritten. Writes now queue per file, and a failed write no longer blocks later ones.
- Live Render API returned no custody offers for the Manufacturer. That workflow file sits on the API's local disk (`TRACECHAIN_DATA_DIR`), which Render clears on redeploy unless a persistent disk is mounted. Lost records are not restored by this change. Render disk not checked.

## 2026-12-05 - Product Distributor can attach before dispatch

- On a product order the Distributor attaches its Company Role VC on the custody transfer that brought the stock into its warehouse (verified on-chain), matching the ingredient warehouse-position attach. The reference carries to the order and onward shipment. No contract change.
- Limit: only stock received through a custody offer has such a transfer to offer. Not checked in a browser.

## 2026-12-05 - Direct delivery no longer offered

- Product orders are arranged only from received Distributor stock; ingredient orders only from warehouse stock. Existing direct records stay viewable and can be completed.
- Web screens only: the API and contracts still accept direct delivery. An older ingredient request with no receiving location now has no delivery path. Not checked in a browser.

## 2026-12-05 - Distributor product delivery review screen

- A Distributor carrying a product order now gets the same review screen layout as for ingredients (progress, summary, route, next action, credentials). Accept, evidence and dispatch controls are unchanged.
- Not changed: the company-evidence request (`CompanyProofRegistry`, which gates dispatch) still sits beside the Company Role VP panel in both flows. Not checked in a browser.


## 2026-12-05 - Product screens aligned with ingredient screens

- A Manufacturer now sees, and can request VPs on, the shipment of its own product order delivered from Distributor stock. Product shipment records carry their order ID.
- Product order detail shows one credential section; a Retailer gets the same delivery facts and "View shipment & receipt" button as a Manufacturer ingredient order; product pickup QR controls match ingredient controls.
- Product shipment pages show the credential section to every party; a viewer who is neither sender nor recipient sees who must confirm receipt.
- Distributor review screen added later the same day. No contract change or redeploy. Not checked in a browser.

## 2026-12-05 - Ingredient flow completed; Product flow aligned (credential attachment, VP, carry-forward)

- **VP authorization:** orders, offers, shipments and transfers use one participant rule plus the role matrix; Suppliers may now ask Distributors for company identity. The API refuses a request for an unattached credential (`CREDENTIAL_NOT_ATTACHED`).
- **Carry-forward:** order and custody-position attachment references appear on the shipment; ingredient final-leg shipments list Supplier, Distributor and Manufacturer with their real roles.
- **Approve:** optional Company Role VC in the approve dialog; releases delivery in the same action (one button, separate MetaMask signatures).
- **Hardening after review:** the attachment check fails closed; a revoked or expired reference can be replaced; a transfer's own reference wins over a carried one; an unassigned Distributor cannot be asked; a Distributor VC held only on the custody offer carries into the onward shipment.
- **Not verified:** no live browser/MetaMask walkthrough. No contract change or redeployment.

## 2026-12-05 - Manufacturer -> Distributor -> Retailer Product Batch Workflow, Shared Interfaces & UI Consistency

- **Shared Cross-Package Interfaces (`@tracechain/shared`):** Added `packages/shared/src/credential-workflow.ts` (`CredentialVpResourceType`, `CredentialVpKind`, `CredentialVpStatus`, `CredentialActorRole`, `AttachedCredentialStatus`, `AttachedCompanyCredentialView`, `CredentialPanelItem`, `CredentialPanelData`, `CredentialVpRequestView`, `CredentialPanelProvider`) shared by both `@tracechain/api` and `@tracechain/web`. Recorded standing workflow rules in `.claude/session-rules.md`.
- **Manufacturer -> Distributor -> Retailer (`PRODUCT_BATCH` + `CUSTODY_TRANSFER`) & Permissions:** Extended `CustodyCredentialVpService` (`apps/api/src/modules/orders/custody-credential-vp.ts`) with `resolveProductCredential`, `PRODUCT_BATCH` selective disclosure (`presentBatchSdJwt` / `verifyBatchDisclosure`), `CUSTODY_TRANSFER` / `PRODUCT_POSITION` / product `SHIPMENT` / product `ORDER` support, and bidirectional `COMPANY_ROLE` VP permissions (`SUPPLIER`/`DISTRIBUTOR -> MANUFACTURER`, `DISTRIBUTOR`/`RETAILER -> MANUFACTURER`, `RETAILER -> DISTRIBUTOR`, `MANUFACTURER`/`DISTRIBUTOR -> RETAILER`). Enriched `CustodyOffers` (`kind === 2`), `productPositions`, product `shipments`, product `orders`, and `CustodyTransferService.safeSummary` (`credentialPanel`).
- **Combined Approve+Release & UI Redesign:** Restored combined Supplier custody order approve + release delivery (`OrdersPage.tsx` & `orders.service.ts`). Created `apps/web/src/features/orders/credential-ui.css` using TraceChain `--c-*` tokens and `shared/ui` primitives across `OptionalCompanyVcSection.tsx`, `CredentialPanelWithModal.tsx`, and `CredentialDocumentModal.tsx` (with `PRODUCT_BATCH` document layout), and wired `ProductDeliveryPanel.tsx`, `ShipmentsWorkspace.tsx`, `CustodyInventoryPage.tsx`, `CatalogueBrowser.tsx`, `InformationRequestsWorkspace.tsx`, and `ReceiveProductDetail.tsx`.

## 2026-12-04 - Supplier -> Distributor -> Manufacturer Credential Workflow

- **Zero Contract Changes:** Reused `IngredientRegistry` (`Batch.credentialId`), `CredentialRegistry`, `SupplyChainOrders.attachCompanyCredential`, and `CompanyProofRegistry` (`request`/`respond`/`review`/`reject`/`registerBinding`).
- **SSI & Mandatory/Optional References:** Added `presentIngredientSdJwt` in `packages/ssi/src/credentials/ingredient-sd-jwt.ts` for true selective disclosure on `INGREDIENT_BATCH_VCT`. Updated `CustodyOffers` (`apps/api/src/modules/orders/custody-offers.ts`) to require active Supplier-owned Ingredient Batch VCs via `IngredientRegistry` and support optional `supplierCredentialId` (create) and `distributorCredentialId` (accept). Stripped off-chain VC decryption from `company-credential-attachment.ts` so Company Role VC details are never leaked before a verified VP.
- **Custody/Ingredient VP Service:** Added `apps/api/src/modules/orders/custody-credential-vp.ts` (`CustodyCredentialVpService` + `/api/orders/credential-vp*` routes in `orders.routes.ts`) enforcing the Supplier->Distributor->Manufacturer permission matrix, fail-closed `CredentialRegistry` revocation checks (`credentialIdByHash` + `isCredentialValid`), group-expanded SD-JWT disclosures (`certifications`, `companyRegistrationNumber`/`registrationCountry`), challenge/expiry/batch/chain/ecosystem binding, and `buildCredentialPanel` enrichment across `CustodyOffers`, `CustodyPositions`, and `Orders`.
- **Reusable UI & Document Preview:** Added `CredentialDocumentModal.tsx` (distinct `COMPANY_ROLE` and `INGREDIENT_BATCH` document layouts rendering only verified disclosed claims) and `CredentialPanelWithModal.tsx` / `CredentialAttachmentPanel` (`OptionalCompanyVcSection.tsx`) with separate `attached`, `pendingVp`, and `verified` counters, wired into `CustodyOffersWorkspace.tsx`, `CustodyInventoryPage.tsx`, `OrdersPage.tsx`, and `InformationRequestsWorkspace.tsx`.

## 2026-12-04 - Optional Company Role VC Attachment (Orders, Shipments, Custody Transfers)

- **Smart Contracts (Reusing `CredentialRegistry`, `SupplyChainOrders`, `IngredientDelivery`, `CustodyTransfer`):** Added `CredentialRegistry.isValidCompanyRoleCredential(credentialId, subject)`, `IStakeholderRegistry.credentialRegistry()`, `IngredientDelivery.parties(t, k)`, `SupplyChainOrders.attachedCredentials` + `attachCompanyCredential(target, resourceId, credentialId)` (`target = 0` Order, `1` RoadShipment, `2` Custody Position), and `CustodyTransfer.senderCredentialId`/`recipientCredentialId` + `attachTransferCredential(transferId, credentialId)`. Reverted the separate `CompanyProofRegistry` attachment registry additions and removed the standalone `credential-attachments` / `vp-requests` modules. **`SupplyChainOrders`, `IngredientDelivery`, `CustodyTransfer`, `CredentialRegistry`, and `StakeholderRegistry` require redeployment** on existing networks.
- **API Integration:** Added `apps/api/src/modules/orders/company-credential-attachment.ts` (`createCompanyCredentialResolver`) to enrich Orders, Shipments, Custody Positions, and Custody Transfers with on-chain `CredentialRegistry` status and decrypted Company Role VC summary fields (`companyName`, `registrationNumber`, `companyRole`, `issuer`, `issuedAt`, `expiresAt`, `wallet`, `did`), returning `"No credential attached"` (`credentialId: null`) when `bytes32(0)`. Added `attach-company-credential` in `orders.service.ts` / `orders.schema.ts` and `POST /api/custody-transfers/transactions/attach-credential` in `custody-transfer` module.
- **Frontend Integration:** Added shared `OptionalCompanyVcSelector` (creation-time attach-or-skip selector) and `OptionalCompanyVcSection` (detail view showing each participating company's VC card or `No credential attached`, optional attach button, and `Request VP disclosure` hook into existing VP request flows) across `CatalogueBrowser.tsx`, `OrdersPage.tsx`, `ShipmentsWorkspace.tsx`, `CustodyInventoryPage.tsx`, and `ResolvedTransferCard.tsx`.

## 2026-12-04 - Shared SSI signing, VP disclosure rules, credential attachments, and module UIs (P1–P10)

- **Veramo SSI & Disclosure Policy:** `issueBatchSdJwt` in `packages/ssi/src/credentials/batch-sd-jwt.ts` uses the shared `signSdJwt` / `issuerSigningKey` selector (instead of `issuer.keys[0]`). `packages/ssi/test/issuer-signing.test.ts` tests `batch` alongside `product`, `ingredient order`, `ingredient batch`, and `company identity` for key selection, missing/non-Secp256k1 keys, signing failures, expiry checks, and tampered headers/signatures. Restored optional product fields in `packages/shared/src/disclosure-policy.ts`; withheld required claims are reported as unmet while locked identity/binding claims, signature, challenge, and credential lifecycle checks still reject.
- **Universal VC Attachment & Fail-Closed Verification:** Extended `CompanyProofRegistry.sol` (`attachCredential`, `removeAttachment`, `getAttachment`, `CredentialAttached`, `CredentialAttachmentRemoved`) and `EthersCompanyProofReferences` so credential attachments are anchored on-chain and encrypted on IPFS (server-managed AES-256-GCM) with zero local JSON storage. Added `apps/api/src/modules/credential-attachments/` (`/api/credential-attachments`) supporting `available`, `attach`, `list`, and `remove` across `ORDER`, `SHIPMENT`, `CUSTODY_TRANSFER`, `INGREDIENT_BATCH`, and `PRODUCT_BATCH` (no `DELIVERY` type because `productDelivery` is keyed by `orderId` -> `ORDER`; no `COMPANY` type because company identity proof already exists in `production-flow`). Participants can reuse one Company VC or Batch VC across multiple orders/shipments/resources and remove an attachment without revoking the underlying VC; removal audit metadata (`removedBy`, `removedAt`) is populated from on-chain events when `includeRemoved` is requested. Verification fails closed on revoked/expired credentials, mismatched on-chain vs. decrypted attachment IDs, and missing contract attachment functions (`503`).
- **Shared VP Requests & Batch Participant Indexing:** Added `apps/api/src/modules/vp-requests/` (`/api/vp-requests`) reusing `CompanyProofRegistry.sol` + encrypted IPFS storage (`SharedVpRequestService`) with real SD-JWT selective disclosure (`presentBatchSdJwt` / `verifyBatchDisclosure` and Company wallet attestations) and `TRACECHAIN_EIP712_VP_V1` MetaMask holder proof verification. Updated `ProductPresentationService`, `BatchRuntime`, and `ProductCredentialGateway.isBatchParticipant` (indexed event/state lookup) to allow the product's Manufacturer and Retailers to request/provide product evidence, restrict product evidence requests to batch/delivery participants (`403 REQUESTER_NOT_PARTICIPANT`), default `material()` to `requiredClaims` unless the holder selects optional `disclosedClaims`, and reject missing required ingredient claims in `ProductionFlowService.verifySelectivePresentation()`.
- **Module UI Panels & Information Requests:** Added `CredentialAttachmentsPanel` (lazy-loaded on expand, supporting both Company VCs and Batch VCs) across `OrdersPage.tsx` (ingredient and product orders), `ProductDeliveryPanel.tsx`, `ShipmentsWorkspace.tsx`, `CustodyInventoryPage.tsx`, `CustodyOffersWorkspace.tsx`, `IngredientBatchDetail.tsx`, and `ProductBatchDetail.tsx`, and integrated pending VP request discovery and responses into `InformationRequestsWorkspace.tsx`.
- **Phase 5 Automated Coverage & Known Limitations:** Automated tests in `credential-attachments-and-vp.test.ts`, `vp-presentation-verifier.test.ts`, `CompanyProofRegistry.ts`, `CredentialAttachmentsPanel.test.tsx`, and `InformationRequestsWorkspace.test.tsx` cover Phase 5 cases 1–17 using real SSI cryptography with mocked chain/IPFS adapters and assert that a successful VP changes no order, custody, or delivery state. **Known limitation:** `apps/api/src/modules/order-credentials/batch-runtime.ts` hard-codes `replacementAvailable: false` (no batch credential replacement path is implemented yet).
- **Required Redeployment & Untested Flows:** **`CompanyProofRegistry.sol` redeployment is required** for existing deployments to support `attachCredential`, `removeAttachment`, and `getAttachment`. Live browser, MetaMask, and live-chain/Pinata flows are untested.

## 2026-12-04 - Reusable batch credentials enabled in application flows

- Completed the runtime cutover beyond the SSI format: new Supplier Ingredient Batch v2 credentials retain source-owner disclosure with signed ecosystem/deployment bindings; Manufacturer product creation prepares one Product Batch VC and anchors its ID/hash/encrypted CID/registry in hash-checked product metadata. Explicit registration and recovery reuse the original credential and expiry. No additional credential is issued at approval.
- Confirmed order approval plus exact batch/party/deployment bindings establish the attachment. New order, arrangement, dispatch and direct product-transfer preparation use current batch evidence checks. Cancellation ends order access without revoking shared evidence. Completed deliveries retain historical order evidence after the request deadline, with current expiry/revocation/recall reported separately. Older saved per-order evidence remains read-only; new issuance never falls back to it. Older unbound batches require an approved upgrade.
- Added versioned, order/deployment/hash/current-carrier-bound Distributor grants and separate request-bound order-authorized Retailer batch presentations. The issuer remains the credential custodian; the buyer signs an order-authorized proof, not a false holder proof. Only selected/requested claims leave protected services; full disclosure bundles/private documents do not. Retrieval, integrity and public-DID resolution failures remain controlled errors.
- Added compact Approve and attach VC preview and explicit Product Batch VC registration/recovery. Approval still does not release delivery or open a second credential transaction. Stable keyed evidence sections preserve retry state when approval moves the panel. Failed background verification retains available content but removes the passed badge and offers retry.
- Automated verification uses real SSI cryptography with mocked blockchain/shared-content adapters and temporary repositories. The two-order acceptance regression checks one signed/uploaded VC, equal attached credential IDs and cancellation isolation. Isolated API recovery uses shared content plus a public-DID resolution fixture, not copied business/private-key files. Physical browser, deployed-contract, cross-device and live wallet tests remain unverified. No contracts, environment/secrets, existing records, migration or deployment were changed; no live transactions, commit or push.
- Validation: 483 Orders/production/Ingredient/Product credential API tests passed; the final expanded BatchRuntime suite passed all 14 tests. All 473 affected frontend and 73 SSI tests passed. Root typecheck/build and subsequent frontend/API typechecks and frontend production build passed. Changed-file Prettier and git diff checks passed. Initial frontend failures exposed evidence-panel remounting plus outdated assertions; those were corrected and the affected frontend scope rerun. Existing bundler dependency warnings remain.
- Existing limits remain: direct-contract callers can bypass API-only SD-JWT gates; independent APIs do not replicate local grant journals; same-Distributor reassignment is subject to confirmed event timing. See BATCH_CREDENTIAL_MIGRATION_PLAN.md and PRODUCT_CREDENTIAL_WORKFLOW.md for the implemented flow and operator demonstration.

## 2026-12-04 - Workspace action badges and predictable shipment navigation

- Confirmed causes: badges depended on responses from visited destination pages, and shipment-workspace effects navigated when refreshed data acquired a linked shipment. Some local selection changes left old record query parameters behind.
- Supplier, Manufacturer, Distributor and Retailer workspaces now request one authenticated `/api/orders/action-counts` summary. It returns participant-scoped action IDs only, without catalogue/media/credential documents. Shared eligibility helpers keep list filters and badge rules aligned; parent counts deduplicate IDs. Orders reuse the same raw summary snapshot for badge and list reads, with company labels resolved only for the displayed page or an authorized full-set search.
- Workspace counts supersede partial destination responses. Wallet/authentication generations and deployment checks discard stale results; simultaneous requests coalesce. Refresh after confirmed writes carries the receipt block and waits for the existing verified event-index watermark with bounded backoff. Failure or unresolved indexing remains unavailable, never a successful empty inbox. Focus/visibility refresh is bounded to one aged-summary refresh per 30 seconds; no interval polling is added.
- Parent sidebar disclosures retain their existing non-navigating behavior and exact child links. Refreshing an open handoff no longer changes records automatically: an explicit View shipment action follows the confirmed result. Initial legacy order-to-shipment deep links still normalize once. Shipment selection and exits clear conflicting record/QR parameters.
- Cold summaries still process authorized historical state through existing indexes; this is not a new server-side materialized counter. Multi-instance cache sharing, deployed RPC load and live cross-device behavior remain unverified. Admin application counts retain their existing implementation. No business permissions, transaction requirements, contracts, configuration, secrets or stored records changed.
- Validation: 211 focused API tests and 180 frontend tests passed, then all nine order-summary tests passed after adding the badge-to-list snapshot-reuse regression. Root typecheck/build, changed-file Prettier and git diff checks passed. Existing bundle-size/dependency warnings remain; desktop/mobile browser visuals and live authenticated transactions were not tested.
## 2026-12-04 - Shared issuing inputs and credential status

- The four SD-JWT issuers share one input type (`SdJwtIssuanceInput`: issuer, holder, issue and expiry times, claims) and one expiry-after-issuance check. Claims stay per type; Company Role input is unchanged.
- CredentialRegistry status and type codes and the active/suspended/revoked/expired classification are in `packages/shared/src/credential-lifecycle.ts`. Gateways still read the chain.
- Known edge: a company credential expiring in the same second as issuing a company attestation now fails at issuance with a generic message.
- Validation: typecheck passes; SSI 96, shared 125, SSI API 14, ingredient batches 22, ingredient credentials 18, product credentials 80, production flow 31, product traceability 18, blockchain 163, auth 20, orders (278 API, 38 web, 81 contract) pass. No live chain, IPFS or wallet run.
- No credential format, HTTP API or contract change.

## 2026-12-04 - Shared SD-JWT issuer signing

- SSI enhancement plan, Workstream A: SD-JWT signing and verification moved to `packages/ssi/src/credentials/sd-jwt-core.ts`. All four issuers now select the issuer DID's Secp256k1 key the same way; Supplier and Manufacturer issuer lookups share one helper.
- Stored Ingredient batch SD-JWTs must now be signed by the issuer DID recorded for the batch (checked at issuance and on later verification of the stored credential).
- Validation: typecheck passes; SSI 81, SSI API 14, ingredient batches 21, ingredient credentials 18, product credentials 80, production flow 31 and five other SSI-consuming API test files (44) pass. Veramo gotchas script passes. Tests use local stores and mocks; no live Sepolia, IPFS or wallet run.
- Follow-up: Company Role issuance now signs with the same Secp256k1 key lookup as the SD-JWT issuers. All six SD-JWT verifiers require a trusted issuer DID (`verifySdJwt`). On the default production-flow ingredient path (shared envelope), a response or verification is rejected when the SD-JWT is not signed by the Supplier issuer DID this instance holds; viewing is unaffected. Instances without that DID still read the issuer from the credential itself, so trust there rests on the on-chain hash, subject and issuer wallet. With two instances on separate data directories, each creates a Supplier's DID at that Supplier's first issuance there, so once a Supplier has issued on both, each rejects the other's batches.
- Follow-up validation: typecheck passes; SSI 92, SSI API 14, ingredient batches 22, ingredient credentials 18, product credentials 80, production flow 31 and the five other API files (45, after the local issuer check) pass.
- Decided 2026-12-04: Company Role stays a W3C JWT, and no on-chain Supplier issuer DID record is planned. Not centralised: credential status lookups stay in the API.
- No credential format, claim, DID alias, HTTP API or contract change, so no migration or redeployment.
- At the shared-signing branch checkpoint, Workstreams B-D were not included and Product credentials were still per order. The reusable batch implementation merged above supersedes that runtime limitation; historical formats remain supported.

## 2026-12-03 - Company operational permission controls

- Kept Manage companies as the primary entry point and renamed the company section Operational permissions. Company controls expose only role-compatible operations using a shared typed policy; authenticated API preparation rejects incompatible company and role-default changes. Advanced settings makes the role-wide scope explicit, and the permission matrix stays read-only.
- Audited every production REGISTER_INGREDIENT use. Denial also affects existing listing/media/archive, seller order decisions/evidence/allocation/dispatch and Supplier delivery/return actions. The UI and confirmation show those effects. REGISTER_PRODUCT also covers Manufacturer ingredient receipt; REQUEST_EVIDENCE is not a universal order-request switch. The access-control guide records the actual enforcement boundaries and the contract change required for a new-registration-only permission.
- Shared permission transaction handling uses the connected wallet provider, including mobile connections, with explicit preparation/wallet/pending/confirmed-readback stages. Saved/effective values remain unchanged until matching authoritative reads. Bounded read-only reconciliation and submitted-transaction tracking support retry without resending; stale reads are labelled and do not enable another change. No contracts, secrets, deployment configuration or stored records changed.
- Validation: 206 focused Admin permissions, Orders and ingredient API tests and 91 related frontend tests pass. Root typecheck/build, changed-file Prettier and diff checks pass, retaining existing bundler warnings. The normal contract test command hit a compiler-download cache lock; four focused permission contract tests pass with unchanged existing artifacts and --no-compile. Live/deployed and desktop/mobile visual testing remain unverified. Pending transaction tracking is page-memory-only; after reload, inspect the transaction and refresh before another change.

## 2026-12-03 - Compact shared order details

- Shared order details now show one factual approval/arrangement/dispatch/receipt timeline, an item summary and one next-action panel. Embedded ingredient/product delivery panels omit their standalone tracker and repeated summary; standalone shipment tracking keeps its own timeline. Warehouse fulfilment has dispatch without a redundant pickup stage; approval alone does not complete arrangement or dispatch.
- Existing decision, delivery, receipt and credential-registration controls retain their handlers and permission guards. Credential prerequisites and confirmed-but-syncing recovery appear near the top without offering a confirmed write again. Company evidence, stock help, secondary dates, notes and identifiers move below the workflow; the normal order view no longer has a sticky evidence footer.
- Compact credentials show issuer/holder/validity and visible verification failures; signed claims/checks are collapsed under View credential details. Carrier access lists the recipient, status and shared fields; Manage shared fields expands the existing mandatory/optional controls. No disclosure policy, API, RPC, contract, stock or QR behavior changed.
- Regression coverage includes single timelines, direct pickup versus warehouse dispatch, stakeholder-specific next actions, compact credential sync recovery, collapsed sharing controls and unchanged mandatory fields. All 410 tests across 34 Orders/Supplier workflow suites pass; 74 focused order/credential checks pass again after the final wording cleanup. Frontend typecheck, production build, changed-file Prettier and diff checks pass. The build retains chunk-size and dependency-directive warnings. Desktop/mobile browser visuals and live wallet transactions remain unverified.

## 2026-12-03 - Order-type wording

- Confirmed cause: shared waiting labels checked only top-level `order.kind`; summaries can instead carry `order.item.kind`, while detail/list pages can resolve the catalogue item. Product requests without a delivery record could consequently say Supplier.
- Added one presentation-only wording helper for explicit order/item types, with a neutral fallback when the type is unknown. Product sellers use Manufacturer/Manufacturing company; ingredient sellers use Supplier/Supplying company. Shared lists, detail badges/captions, timelines, next-action text and company-evidence presenter wording reuse it, without inferring the seller from the viewer's role.
- Ingredient-only delivery/evidence screens retain Supplier wording. No order states, filters/count eligibility, permissions, API calls, transactions or contracts changed.
- Validation: 90 frontend checks across wording, order lists/details, Supplier workflow and Product Credential consumers pass. Frontend typecheck passes. No live deployed/browser visual testing was performed.

## 2026-12-03 - Product order evidence purpose and enforcement

- Inspected Product/Ingredient order credential services, ProductDelivery/CredentialRegistry rules, Retailer SD-JWT presentations and Manufacturer carrier grants. Confirmed gaps: Product VC dispatch checked registry validity without verifying the stored signed copy; Product detail sent a reusable SD-JWT to the holder unnecessarily; holder material included unrequested disclosures; shared carrier views omitted product lifecycle/expiry; approval automatically initiated another Product VC wallet transaction.
- Product dispatch now additionally checks signed evidence integrity, issuer/holder/order/batch/ecosystem/expiry, approval and current product transferability. This is a live API preparation gate, not a new Solidity restriction. Missing/invalid/suspended/revoked evidence is refused; outages remain errors.
- Product detail returns claims to its authorized Manufacturer/Retailer without an SD-JWT. Carrier responses return granted claims only; signing material is reduced to requested disclosures after hash/issuer checks. Ingredient credential response behavior is retained.
- Product registration is an explicit next action after approval, preserving the existing saved credential/expiry and separate transaction. Confirmed registrations awaiting visibility use bounded, deduplicated read-only reconciliation; wallet/session-scoped marks prevent offering the same confirmed write again. Panels show evidence purpose, readable signed details, issuer/holder, expiry and concise verification; checks/IDs are collapsed, outages have retry, and quality information is labelled Manufacturer-provided rather than independently certified.
- Carrier access identifies the assigned recipient and chosen fields, fixed binding fields, expiry window and revocation. Retailer request disclosure remains separate, with required/optional choices and a warning that expiry/revocation cannot recall downloaded information. Existing stock, allocation, dispatch/receipt and evidence-acceptance state transitions remain separate.
- Added the Product evidence workflow guide, API response corrections, enforcement matrix, persistent-journal and same-carrier reassignment limits, and an operator demonstration. Deployed bytecode/capabilities, mobile visuals and live transactions are not tested; no contracts, environment, keys, existing business records or deployment settings changed.
- Validation: 251 Product VC/Orders API tests plus 18 Ingredient Credential API tests pass. Five affected frontend suites pass (86 tests), with 29 Product/Ingredient panel checks repeated after the final pending-state wording change. Root typecheck/build pass; final formatting and diff checks are recorded before handover. One broad import test initially timed out under concurrent runs, then passed with a single worker and 15-second test timeout; no production timeout or test assertion was weakened.

## 2026-12-03 - Confirmed request list reconciliation

- Confirmed cause: request submission waited for a wallet receipt, immediately refreshed broad Orders data and navigated to a confirmed-event snapshot that could still be empty. Its build timestamp misleadingly appeared current before the new request reached the unchanged event-confirmation window.
- Manufacturer ingredient requests and Retailer product requests now retain the prepared request ID and submitted hash. Wallet approval, submitted/uncertain outcome, confirmed transaction, updating records and record availability are distinct. Duplicate creation is blocked while that wallet/deployment has an unresolved request.
- Authenticated `GET /api/orders/confirmed/:orderId` reads the indexed exact event and authoritative participant/order state without rebuilding every summary. Missing/inaccessible/unconfirmed events remain pending; RPC and authorization failures remain errors. The existing contract-wide incremental index and confirmation/reorg handling are reused.
- Orders across stakeholder roles preserve rows, filters and paging while pending, suppress false empty/zero/current states, invalidate relevant list/detail/count caches and refresh the current view once after the exact record resolves. An indexed request outside the current view is reported explicitly. Retry loading never sends a transaction.
- Only public tracking identifiers persist in tab-scoped session storage, bound to wallet, chain and Orders contract. Reloads resume reads, never wallet prompts. Old-session results are ignored. Location registration now shares the same bounded, deduplicated retry helper (eight attempts, 90-second overall/10-second HTTP deadlines); no permanent polling was added.
- Validation: 298 Orders/event-index API tests and 360 related frontend tests pass, followed by 73 passing focused frontend checks after the final cache/race changes; root typecheck and production build pass. Changed-file Prettier and git diff checks pass. Live wallet, deployed Sepolia indexing and desktop/mobile visual testing remain unverified. No contract, environment, key or stored business-record changes; no deployment/commit/push.

## 2026-12-03 - Confirmed location registration readback

- Confirmed cause: Add location declared success on a wallet receipt, immediately read a confirmed-event list (which can legitimately lag on Sepolia), then relied on one uncancelled 30-second refresh. Distributor warehouse registration also needs a separate transaction. Profile reads themselves were not cached.
- Shared Supplier/Manufacturer/Distributor/Retailer profile now distinguishes preparation, wallet approval, transaction confirmation and location-list reconciliation. Existing cards remain visible; counts/empty states do not claim a completed zero while reconciliation is pending.
- The exact location/warehouse transaction references are verified through an authenticated targeted read using the unchanged confirmed event index, live ownership and encrypted metadata checks. A verified row is merged immediately; no unrelated full-page reload is required after writing.
- Post-write reconciliation is deduplicated and bounded: eight sequential attempts with backoff, at most 90 seconds overall and 10 seconds per HTTP attempt. Failure offers read-only Retry loading; no registration is replayed. Public transaction references in the URL support reload recovery, without names, addresses, drafts or secrets. Wallet/session changes abort reads and ignore late responses.
- Location/warehouse display and selector caches are invalidated; stale pre-write selector responses cannot overwrite newer results. Warehouse second-step rejection preserves the location and exposes the existing Complete warehouse setup action.
- Validation: 290 Orders/event-index API tests and 123 profile/reconciliation/transaction/auth frontend tests pass. Root typecheck/build and final frontend typecheck/build pass; no live wallet, Sepolia timing or browser visual testing was performed. Contract confirmation policy, environment and stored records are unchanged.

## 2026-12-03 - Application activation and administrator organisation branding

- Application detail checks authoritative credential registration before offering activation. Active credentials show a badge; lifecycle restrictions and read failures never appear as incomplete registration. Retries retain the exact saved expiry and prepare only unfinished transactions, including after approval succeeds but registration is rejected.
- Application actions use the supported connected wallet transport, including mobile, and explain how to reconnect if none is available. Applicant information now uses responsive, spaced label/value groups.
- Added `/admin/profile` for organisation display-name/logo editing. Existing encrypted workflow storage, image validation, shared avatars and branding revisions are reused. Every profile/media access verifies current administrator ownership; no signed identity or permission changes and no branding transaction.
- Organisation profiles are scoped to the administrator and configured deployment. Their discoverable pointer remains in the existing API workflow journal; keep the persistent data directory/backups. This does not introduce cross-device reconstruction or transfer profiles to a replacement administrator.
- Validation: 314 Orders/SSI API tests and 108 admin/shared/API-wiring frontend tests pass. Root typecheck/build, final frontend typecheck/build, changed-file Prettier and Git whitespace checks pass. No live wallet transactions, deployment or browser visual verification were performed.

## 2026-12-03 - Focused quality and read-path review

- Fixed an operational-data race: responses started before a confirmed write cannot overwrite a newer request's data, errors or loading state. Background failures retain existing rows.
- Custody lists share registration-event lookups per ingredient/product registry within one authenticated request. Subsequent requests and action/detail validation still recheck; errors remain errors.
- Added failing-first regression cases and a mock-only Orders/Shipments/custody-inventory benchmark. Two same-kind offers now require one registration-history helper call instead of two; this is not a measured RPC transport reduction.
- See [QUALITY_REVIEW.md](QUALITY_REVIEW.md) for measured fixture timings, security/recovery evidence, limitations and exact deployed verification steps. No provider/pacing, contract, configuration, secret or record changes; no live transaction or deployment.
- Validation: 766 API tests, 859 frontend tests and 57 SSI tests pass with reduced test-worker concurrency. The final frontend promise-error guard has 7 focused passing tests and a repeated frontend typecheck/build. Root typecheck/build and changed-file formatting/Git whitespace checks pass. Initial concurrent broad runs hit timeouts; lower-concurrency reruns passed unchanged. Browser/live Render checks remain unverified.

## 2026-12-03 - Access Grants and Company credential v3 (plan day 5)

- Manufacturer chooses which Product Credential fields the assigned Distributor sees; the API enforces it on every read and sends only those disclosures.
- Company Role VC v3 and all-field disclosure (v4 attestation). Older formats keep their rules.
- No contract change, new dependency or deployment.
- Typecheck, build, 800 API/shared, 57 SSI and 856 web tests pass. Contract tests did not start (Hardhat native binary). Not tested in a browser, with MetaMask, live storage or Sepolia.
- Known gap: a decline and re-selection of the same Distributor, both unconfirmed, leaves the old grant active until confirmation. Accepted limitation: the plan allows no `ProductDelivery` change (bytecode limit).
- Not built: Supplier ingredient grant (no ungated resource found). Grants are session-authenticated, not signed.

## 2026-12-02 - Batch date error placement

- Ingredient and product batch forms show a date error under the date it is about; a future production date no longer appears under Expiry date.

## 2026-12-02 - Per-order Ingredient Credential web screens

- Approving an ingredient order asks MetaMask again to register the Ingredient Credential; a failure shows a warning with Retry and never repeats the approval.
- Ingredient order detail shows status, retry, replacement and revocation (Supplier) and checks and signed details (Manufacturer). Hidden when unsupported. Order rows show the status.
- Ingredient batch registration takes optional quality details. The web has no draft-recovery screen.
- Web tests, typecheck and build pass. Not tested in a browser, with MetaMask or against a live API.

## 2026-12-02 - Batch credential issuer check (contract)

- `IngredientRegistry.registerBatch` now requires the credential issuer to be the caller. Before, a company granted `REGISTER_INGREDIENT` could back its own batch with a Supplier's per-order Ingredient Credential.
- Adds `credentialIssuer` to `CredentialRegistry` and `ICredentialRegistry`. No API ABI change. Needs the planned redeploy; the current deployment keeps the old rule. Nothing was deployed.
- Compiles with solc 0.8.34 wasm. The new contract test has NOT been run: Windows Application Control blocked Hardhat's EVM binary.

## 2026-12-02 - Per-order Ingredient Credential backend (plan day 4)

- Supplier-issued per-order SD-JWT (`urn:tracechain:credential:ingredient-order:sd-jwt:v1`) held by the Manufacturer; `/api/ingredient-credentials` prepare, detail and revoke preparation; retry-safe, with product replacement rules.
- Product and ingredient lifecycles now share `modules/order-credentials`. Product behavior and stored records are unchanged.
- Pickup, warehouse order dispatch and receipt without delivery are gated, and new non-request-only ingredient orders refused, only on suites with Product Credentials.
- Ingredient batch registration accepts optional quality (hashed metadata, per-order credential only).
- Checked product orders: they cannot reach approved receipt, and delivered ones stay valid after expiry on every delivery path.
- The backend itself needs no contract change; nothing deployed. Not tested with MetaMask, a browser or live storage.
- `orderId`, `batchId` and `supplierWallet` are holder-selectable (user-confirmed 2026-12-02); full verification still requires them.

## 2026-12-02 - Product Credential presentation and quality screens

- Evidence Exchange: any company can request Product Credential fields from a Retailer; the Retailer chooses optional fields (none preselected), reviews and shares or declines; the requester verifies, then separately accepts or rejects. Values are hidden after the deadline or rejection.
- Product and unreadable inbox rows are labelled apart from company requests. A revoked credential shows its status and why it cannot be replaced.
- Product creation takes optional quality details (up to 10 tests); they cannot be added later.
- Shared requests that cannot be fetched yet show as retryable, and unreadable credentials are skipped and reported.
- Presented claims are hidden after rejection or the deadline.
- Product quality is limited to 24,000 bytes.
- Web tests, typecheck and build pass. Not tested in a browser, with MetaMask or against a live API.

## 2026-12-02 - Product Credential web screens

- Approving a product order now asks MetaMask a second time to register the Product Credential. Retry lives on the order detail, survives reload and never repeats the approval.
- Order detail shows credential status; the Manufacturer can revoke when required; the Retailer sees the four checks and signed details (never the SD-JWT). Older deployments show nothing.
- `SUSPENDED` and unknown credential statuses are shown with no action. Product status and transferability are shown apart from verification; the Manufacturer can issue a replacement for a revoked credential on a live order.
- A dispatch refused with `PRODUCT_CREDENTIAL_REQUIRED` is explained beside the dispatch button.
- Order list rows show the credential status they already carry; no per-row detail request.
- Not built: presentation to other stakeholders, Distributor view, quality inputs.
- Not tested in a browser, with MetaMask or against a live API.

## 2026-12-02 - Product Credential backend (plan days 2-3)

- Manufacturer-issued Product SD-JWT (`urn:tracechain:credential:product:sd-jwt:v1`) bound to the buyer wallet, with selective disclosure and EIP-712 presentation verification in `@tracechain/ssi`.
- New `/api/product-credentials` endpoints: prepare (retry-safe), detail with verification, revoke preparation. Orders carry `productCredential.status` from the local record.
- Product dispatch preparation is refused (`PRODUCT_CREDENTIAL_REQUIRED`) until registration, only on suites that report `CredentialRegistry.productCredentialPolicy()`. Older deployments are unchanged.
- Issuance needs the ecosystem settings and a redeployed `CredentialRegistry`. Nothing was deployed.
- Suspended credentials block dispatch and are not reissued.
- A revoked credential on a live order can be replaced (old ID kept as history).
- Administrator-revoked credentials are never replaced; issuers cannot revoke administrator-suspended credentials (`PRODUCT_CREDENTIAL_REVOKED_BY_ADMINISTRATOR`, `PRODUCT_CREDENTIAL_ADMINISTRATOR_SUSPENDED`).
- Local checks: product credential 33, order API 244, contract 79, SSI 45, SSI API 13, blockchain 154 and web 818 tests passed; typecheck and build passed.
- Suites with Product Credentials refuse non-request-only product orders and the older product dispatch.
- Issuance refuses non-transferable products.
- Not built: Distributor access, a presentation endpoint, product quality or certification inputs.
- Local checks: contracts 78 passing; SSI, order, product-credential and API suites and typecheck passed. Not tested with MetaMask or live storage.

## 2026-12-02 - Product credential type and ecosystem settings (plan day 1)

- `CredentialRegistry` adds type `Product = 4`: issued with `ISSUE_PRODUCT_CREDENTIAL` (new Manufacturer default) and issued and valid only while the issuer is an active Manufacturer. Existing type values are unchanged. One rule change for all issuer types (days 2-3 review fix): an issuer can no longer revoke a credential the administrator suspended.
- `TRACECHAIN_ECOSYSTEM_ID` and `TRACECHAIN_ECOSYSTEM_NAME` have a validated loader; the API (`app.ts`) now calls it for Product Credentials.
- Existing deployments need redeployment. Nothing was deployed.
- Not built: Product credential issuance, verification or API/web flows.
- Local checks: contract tests 76 passing, 0 failing (two stale metadata fixtures in `SupplyChainOrders.ts`, failing before this change, were updated; no service change); typecheck passed.

## 2026-12-02 - Faster status after a confirmed transaction

- Cause (from code and measurement: 13.1 s Sepolia blocks, 265 ms per RPC call): order pages served saved records until the event index saw the change at 2 confirmations, and most pages did not reload again.
- The first read of each view after a confirmed transaction now requests fresh data, and a forced server snapshot no longer joins a build already running. The loading box shows "Updating the page" until that reload ends (at most 20 seconds), then ticks. Operational data follows the same rule.
- Still delayed: newly created requests, shipments and handoffs come from the event index and wait for 2 confirmations. Pages with their own reads are unchanged.
- Not measured: the refresh duration on Render, or an RPC node lagging the wallet's. No contract or setting changed.

## 2026-12-02 - One-confirmation approval (wallet batching)

- When the seller's wallet reports EIP-5792 atomic support, approving a custody request sends the approval and the delivery release as one batch (`wallet_sendCalls`). The API prepares both (`decide-request` with `withRelease`), simulating the approval and only encoding the release, whose ownership, route and stock checks match the separate action.
- Without support, after a declined smart account upgrade, or on a capability timeout, the two-confirmation flow is used. A user cancellation stops. A batch the wallet accepted is never sent again.
- Atomic: if the release would revert, the approval reverts too. No contract change or redeployment.
- Not verified: a real MetaMask batch or account upgrade, the mobile QR connection, and sign-in after upgrading.

## 2026-12-01 - Custody-only requests and visible unreleased deliveries

- Manufacturers (ingredients) and Retailers (products) request only Distributor warehouse stock. The API rejects a new request without it with `CUSTODY_STOCK_REQUIRED` when the custody contracts are present; the contracts still accept direct calls. Existing seller-stock orders remain readable and can complete.
- The owner still approves each request. Approval then sends the release transaction (ingredient `arrangeDelivery`, product `select` with the requested warehouse); a rejection releases nothing.
- Approved but unreleased ingredient orders now appear for the Distributor as "Waiting for Supplier to release" and are not counted as work. Previously the badge counted them while the list hid them.
- Not verified: live MetaMask transactions. No contract change or redeployment.

## 2026-12-01 - Delivery release, certificate dates, loading box and credential issuer

- Approving a custody order now also sends the Supplier's `arrangeDelivery` transaction (two MetaMask requests, one loading box). "Release delivery to Distributor" remains only as a retry. The contract rule is unchanged.
- Certification issue dates after today are rejected in the form and on registration input. Stored credentials are not re-checked.
- The loading box lists its steps with a spinner and ticks, shows a short success state, and keeps wallet or transaction failures on screen with the reason. Errors raised before signing still appear on the page. Review dialogs are hidden while it is open.
- Company and ingredient evidence views show a "Credential issuer" card with name and DID. A name is given only for the configured authority DID, or the DID recorded for that ingredient.
- Not verified: live MetaMask transactions, signed-in pages with real data, light theme and mobile. No contract change or redeployment.

## 2026-12-01 - Mobile QR retries and pending login signatures

- Regression tests reproduced a cancelled sign-in still verifying its late signature, raw pending `personal_sign` errors, silent reuse of the last mobile session and the 30-second mobile cutoff. Screenshot evidence identifies a pending wallet signature; no live phone session was available to reproduce the reported account/device combination.
- Explicit mobile attempts now disconnect the prior SDK session and force fresh pairing. The application deadline is three minutes (MetaMask retains its own relay expiry); expired/timed-out QR attempts clear their transport without automatically replacing the QR. Extension timeout/reuse and bounded stale-transport recovery remain in place.
- Sign-in asynchronous stages now check the active attempt; cancelled/unmounted results cannot trigger subsequent signature verification or overwrite UI state. Network switching shares the duplicate-attempt guard. Pending-signature errors show Check MetaMask with cancellation and block repeated signing until transport cleanup finishes. Signing can be cancelled locally; pending wallet approval must still be handled in MetaMask. Busy status copy appears once.
- No nonce lifetime, SIWE verification, company authorization, contracts, secrets or deployment settings changed. Live registered/unregistered phone login and wallet-owned relay expiry remain unverified.
- Transport cleanup has a five-second deadline. Unresolved SDK disconnects are deduplicated and tracked so the same singleton cannot reconnect while still closing; stalled cleanup gives a recoverable error instead of leaving connecting/cancel locked.
- Validation: the four initial regressions failed before the fix. All 80 frontend auth tests across five files now pass, including cancellation/late signatures, pending-request blocking and recovery, duplicate network-switch clicks, registered/unregistered-wallet access limits, switching between phone accounts with the same SDK client, fresh pairing, bounded QR expiry and stalled disconnects. Frontend typecheck and production build passed; changed-file formatting and Git whitespace checks passed.

## 2026-12-01 - Mobile QR frontend RPC configuration

- Inspected the deployed frontend network bundle: `rpcUrl` is an empty string. The installed MetaMask Connect SDK rejects empty supported-network URLs before displaying its QR. The generic connection-error normalization hid this configuration failure; API RPC settings do not populate a separately built frontend.
- Vite now honors an explicit browser-safe `VITE_CHAIN_RPC_URL` before the existing `CHAIN_RPC_URL` fallback. The wallet adapter validates the URL before SDK initialization and gives a safe configuration/rebuild instruction without exposing the value. Existing extension, QR relay, SIWE, network and authorization checks remain intact.
- Documented the frontend Render setup. Live phone approval/signing remains unverified; no Render settings, secrets, contracts or transactions were changed.
- Validation: 43 frontend tests passed across the wallet adapter, authentication hook and login page; frontend typecheck and production build passed. Covered missing/invalid RPC configuration, local/HTTPS URLs and existing extension/mobile connection flows. Changed-file formatting and Git whitespace checks passed.

## 2026-11-29 - Simpler sidebar dropdowns

- Multi-view sidebar sections now use one full-width disclosure button for the icon, label, count and chevron. Clicking the row expands/collapses without navigating; child links retain the existing destinations. Single-view entries remain links. Removed the repeated sidebar company/role block; the top-right company identity and Account details remain available.
- Shortened sidebar child wording while retaining contextual page-tab labels, existing action counts, direct-link highlighting and shared mobile navigation. No API calls or workflow rules changed.

## 2026-11-29 - Expandable shared sidebar sections

- Added one shared sidebar-item presentation with a separately navigable parent link, keyboard-accessible disclosure button, `aria-expanded`/`aria-controls`, compact wrapping children and exact-child highlighting. Current sections expand on direct navigation/reload, and mobile uses the same tree with hidden children excluded from the focus trap. Existing single-view entries remain links; role route definitions and permissions are unchanged.
- Reused `workspaceSections` for Manufacturer Orders/Shipments/Custody, Supplier Custody, Distributor Deliveries/Warehouse stock and Retailer Deliveries/Trace a product. Added shared Received/Sent Evidence Exchange definitions for all four roles, consumed by both the sidebar and existing company-request direction controls; company/ingredient category controls remain page-owned. Legacy `?direction=sent` evidence links resolve the correct sidebar child. No status filters, wizard steps or record-internal tabs were promoted into sidebar navigation.
- Reused existing action-count snapshots and `navigationActionCount` for each child and the deduplicated parent aggregate. Zero counts stay hidden, unavailable/loading states remain honest and wallet/network/role isolation is preserved. No destination prefetch, extra blockchain/API queries or polling was added. Existing list-navigation boundaries retain per-view state; detail pages keep their child highlight without restoring parent list tabs.
- Validation: **762 frontend tests across 92 files passed**; frontend typecheck and production build passed. Added all-role section destination/expansion checks, single-view exclusions, child/tab synchronization, retained search/page state, browser Back/Forward, direct detail links, mobile drawer selection and aggregate badge deduplication/loading/outage tests. Existing wallet isolation, Evidence Exchange and detail-navigation suites passed. Changed-file Prettier and `git diff --check` passed. Real signed-in browser/mobile visual checks remain unverified. Preserved the pre-existing uncommitted async-selector/transaction-progress work. No business logic, backend requests, contracts, secrets, live transactions, commit, push or deployment changed.

## 2026-11-29 - Async selectors and explicit transaction progress

- Added shared async feedback for standard `Select`, workspace `SelectField` and `EntityPicker`: pending controls, compact loading indicator, distinct successful-empty labels, retryable errors and retention of selected values during refresh. Static required-select validation remains intact. Product presentation now uses the shared required location field with an inline asterisk; location and stock loading/failure block forward/final wizard validation. Retry reuses existing queries and retains form/file/quantity values; late load responses are ignored.
- Applied the shared states to order receipt locations, shipment stock/companies/locations and custody stock/warehouse selectors. Existing page-level guards continue to keep other Supplier/Manufacturer/Distributor/Retailer forms unmounted until their combined data is ready. No extra background requests, polling or artificial delays were introduced.
- Replaced the full-screen transaction surface with a compact native modal, shared ordered step tracker, named preparation, MetaMask approval and mined-confirmation phases. Product creation explicitly shows Create product → Attach image and Product created before Continue to attach image / Do this later. Optional attachment deferral or failure keeps the product success state, with image-only retry and duplicate-click guards. Supplier credential/batch and optional-image registration, evidence publication and custody acceptance/receipt reuse the same progress presentation with their actual step labels. No second wallet request is automatically initiated.
- Confirmed product IDs are written to the existing creation URL as `createdBatchId` using replace navigation. Reload presents recovery controls instead of another create submission. Added the missing owner-only Add/Replace image and explicit Attach image action to product details using the existing secure upload/transaction endpoint; this makes deferred/reloaded attachments actionable. Browser Files are not persisted and must be reselected after reload. Existing contract/metadata permissions, ordering and transaction readback remain unchanged. Pending MetaMask activity must be checked before retry after a full browser reload.
- Removed progress-component cleanup that could resolve an outstanding continuation as cancelled during remount; active wallet submission is never cancelled by closing/unmounting its presentation. Native modal focus/body-scroll restoration, reduced-motion loading icons, wrapping mobile controls and non-clipping field containers retain existing theme tokens.
- Validation: **744 frontend tests across 92 files passed**, covering slow/failed/retried/empty/ready selectors across role labels, preserved fields/selections, deferred/rejected image attachment, image-only resumption, URL recovery, shared supplier/evidence/receipt consumers and StrictMode/modal lifecycle. Root production build and frontend production build passed; API/frontend/shared/SSI typechecks passed. Root typecheck retains the four pre-existing `CompanyProofRegistry.reject` contract-test errors. Changed-file Prettier and Git whitespace checks passed. Signed-in desktop/mobile visual checks, real MetaMask cancellation/confirmation and reload during a live pending transaction remain unverified; no live transaction was sent. No backend/API rules, contracts, keys, secrets, environment files, commits, pushes or deployments changed.

## 2026-11-29 - Optional Filebase IPFS uploads

- Checked current official Filebase IPFS, pinning, access-key and gateway documentation. Added backend-only `IPFS_UPLOAD_PROVIDER=filebase` using the official AWS S3 SDK and Signature V4 access-key authentication against the IPFS-tier endpoint `https://s3.filebase.com`, region `us-east-1`. Ordinary `s3.filebase.io` object storage is not used; manually generated short-lived RPC tokens are unnecessary. Access keys remain valid until operator revocation/rotation.
- Added provider-specific environment validation for `FILEBASE_ACCESS_KEY_ID`, `FILEBASE_SECRET_ACCESS_KEY` and `FILEBASE_IPFS_BUCKET`; the existing `pinning-api` provider remains the default. Filebase does not require the previous pinning API URL/token. `IPFS_GATEWAY_URL` remains independently configurable; an explicit value wins, otherwise Filebase mode uses `https://ipfs.filebase.io/ipfs`. Updated example placeholders and exact Render API setup steps in README. No real environment files, secrets or Render settings were changed.
- Reused the unchanged AES-256-GCM envelope, original encryption key and CID-based read/authorization/integrity paths. Filebase uploads use opaque encrypted-content-hash object names. The normal signed PUT captures the provider's `x-amz-meta-cid` directly, with at most one metadata-only HEAD if absent. Missing/malformed CID fails safely; no ETag, S3 URL or object key is substituted. Upload/CID lookup has a combined 60-second deadline, one SDK attempt, sanitized errors and client cleanup; HEAD failure does not replay PUT. No bucket creation, deletion, repinning or record migration is performed.
- Preserved shared bounded ciphertext caching, request deduplication, quota cooldowns and fresh protected-access checks. Newly uploaded ciphertext still requires actual gateway readback when the existing workflow calls for it; uploads do not seed the retrieval cache. Old CIDs/records remain unchanged and depend on continued pin availability. A private account-only Filebase gateway cannot serve unmigrated external pins; README distinguishes this from the public/dedicated gateway configuration.
- Validation: **424 API/config tests across 27 files passed**, covering real SDK signing with a local request handler, one-request upload, one-HEAD fallback, CIDv0/v1, malformed/absent CID, denied/quota/outage responses, timeout cleanup, no upload retry, unchanged encrypted content/readback/cache behavior, provider configuration and existing SSI/Orders/ingredient/production/custody/traceability workflows. Root production build and API/frontend/shared/SSI typechecks passed. Root typecheck retains four pre-existing `CompanyProofRegistry.reject` test typing errors. Repository-wide formatting reports 307 files; changed-file Prettier and `git diff --check` passed. Runtime dependency audit reports 12 moderate advisories, zero high/critical; none are listed under AWS SDK/Smithy packages. No unrelated dependency fixes were made.
- No live Filebase upload, account credential validation, gateway readback of real stored CIDs, registration or cross-device workflow was performed. No frontend variables, wallet signing, contracts, deployment addresses, issuer material or stored records changed. Operator activation requires confirming the existing IPFS bucket, entering backend-only S3 credentials, preserving original encryption/KMS keys and later approving API rollout/restart; no frontend rebuild or contract deployment is needed. No commit, push or deployment performed.

## 2026-11-29 - Reduce encrypted IPFS download volume

- Audited credentials, application manifests/documents, ingredient/product metadata, listing overrides/media, company branding, evidence and custody/shipment records. Gateway downloads converge on `IpfsEncryptedCredentialStore`; runtime store instances already shared one cache. The confirmed gaps were its 30-second retention, 512 KiB image exclusion, eviction of pending work alongside completed entries, and no shared quota cooldown. Catalogue images already used viewport loading and media calls already deduplicated simultaneous requests. No recurring gateway retry loop was found; independent page accesses could repeatedly hit exhausted allowance.
- Extended the existing app-memory ciphertext cache to a configuration/CID-scoped LRU: 24 hours, 512 entries, 64 MiB total, at most 16 MiB per retained envelope. Separated bounded pending downloads from completed eviction; two active downloads, at most 128 pending unique requests, 10-second queue deadline and existing 20-second network deadline. No plaintext, authorization grants, local business-data files or new persistent infrastructure are cached/introduced. API restarts and separate API processes still require cold downloads.
- Shared 429/402 quota cooldowns and 503 Retry-After handling honor numeric/date headers (defensive 24-hour maximum, 60-second default); queued work rechecks cooldown before outbound access. No automatic retries or provider switching. Failures are not retained as successful cache entries, failed AES authentication evicts ciphertext, and catalogue content-hash/binding rejection invalidates it. Fresh authorization, decryption, current credential checks and existing integrity/context checks remain mandatory; newly pinned records still undergo real gateway readback.
- Protected catalogue media now requires private browser revalidation, with ETag and Cookie variation; current access checks run before 304. Private evidence/document no-store responses remain unchanged. Company logos now share the image viewport gate; list metadata still carries image references, not bytes. Visible images retain original files because there is no existing thumbnail-generation pipeline. Added aggregate `Server-Timing` cache-hit/in-flight/cooldown counters and store metrics without identifiers, decrypted data or configuration secrets. Orders/catalogue and evidence retrieval preserve safe recoverable quota messages.
- Offline before/after gateway-count fixture: initial three-item list **3 → 3**; revisit/details after 31 seconds **3 → 0**; three refreshes of those items **9 → 0**; three visits to an 800 KB ciphertext image **3 → 1**; two same-API caller instances reading evidence across 31 seconds **2 → 1**; ten sequential quota failures **10 → 1**. A concurrent 30-request quota burst makes only two outbound attempts. These are measured mock-gateway results, not production page measurements or a real two-browser authorization test.
- Validation: **399 API tests / 25 files** passed across SSI, Orders, production/evidence, ingredient/certification, custody and product traceability plus timing; **732 frontend tests / 91 files** passed. Covered cache expiry, configuration isolation, LRU/byte/entry limits, pending eviction, queue timeout, failed AES retry (including the separate Ingredient Credential envelope/decryption path), quota/date/invalid-header recovery, concurrent burst blocking, authorized 304 versus denied access, remote image integrity, lazy logos and existing UI consumers. One PDF parser timeout during a concurrent broad run passed alone and on complete reruns. Root production build and API/frontend/shared/SSI typechecks passed. Root typecheck remains blocked by four pre-existing `CompanyProofRegistry.reject` contract-test typing errors. Changed-file Prettier and `git diff --check` passed.
- No live Pinata/gateway requests, migration, account/secret/environment changes, transactions, deployment, file deletion, commit or push. Exhausted live allowance remains unresolved by caching alone; authenticated production traffic, real browser conditional-cache behavior and cross-process cold-load counts remain unverified.

## 2026-11-29 - Listing descriptions, evidence cleanup and explicit wallet steps

- Supplier registration now validates/stores an optional description in encrypted metadata without adding it to signed Ingredient Credential claims; the existing owner listing edit preserves it. Manufacturer creation already supported description. Added owner-only product presentation editing through an authenticated, revision-checked endpoint using the existing ProductRegistry media reference and encrypted storage. Only category, description and indicative price/currency change; photo replacement preserves these fields and presentation edits preserve the photo. Authorized catalogue/detail pages render nonempty descriptions.
- Removed the generic EvidenceHowItWorks content across shared company and Supplier/Manufacturer/Retailer ingredient evidence views. Kept consent, action warnings and verification/acceptance separation; combined verification checks and record identifiers in one collapsed Technical details section for company and ingredient review.
- Unified shipment/handoff header Refresh with offer and shipment reconciliation, retaining automatic transition to the resulting shipment. Removed inline refresh buttons and the custody panel's redundant delayed refresh. Confirmed handoffs remain locked against replay; product-delivery refresh failures remain blocked until authoritative stage advancement.
- Existing two-transaction registration, evidence publication and custody acceptance/physical receipt now require explicit Continue between mined receipts and the next action. Photo attachment is separately confirmed. Session/record checks run before continuation; cancellation preserves the confirmed first step and supports resumption. Shared transaction-progress UI explains each action and distinguishes proof signatures from blockchain transactions. No contracts, deployment configuration, secrets or historical records changed.
- Custody-offer investigation confirms that discovery starts from the API's participant-filtered encrypted journal; IPFS copies have no shared pre-handoff discovery index. Tests cover Manufacturer product recipient discovery/isolation and an empty second API journal. An exact affected offer ID/current API pairing and two authenticated browser/device sessions are unavailable, so the teammate's specific missing offer is not claimed fixed. Both clients must reach the API holding the original offer; no replay, record copying or architectural expansion was introduced.
- Validation: 731 frontend tests across 91 files, 232 Orders API tests across 10 files and 18 ingredient-registration API tests passed. Coverage includes description persistence without VC claims, presentation/image preservation and stale edits, ownership, header-only handoff reconciliation, Continue/cancellation/resumption, authorization-check outages and recipient/isolated-API discovery. Root build and API/frontend/shared/SSI typechecks passed; root typecheck retains four pre-existing CompanyProofRegistry.reject contract-test typing errors. Changed-file Prettier and Git whitespace checks passed; repository-wide formatting retains 308 unrelated failures. Interactive browser/mobile layout, two real authenticated devices and live wallet completion remain unverified. Existing local loading-state work was preserved; no commit, push or deployment was performed.

## 2026-11-29 - Separate record, metadata and image loading

- Product inventory waits for its existing metadata response before rendering cards, uses the selected List/Grid skeleton and retains loaded cards during background refresh. Metadata failures retain known blockchain records with a compact retry; optional missing values are shown only after resolution. Supplier ingredient and Supplier/Manufacturer/Distributor custody inventory reuse the same dimension-matched skeleton; stakeholder catalogues use its grid variant.
- Shared CatalogueImage defers off-screen downloads, distinguishes pending/absent/failed/denied media, waits for browser image load (including cached images), uses a package icon for failure and ignores old paths. Fixed image areas prevent layout shifts and skeleton animation respects reduced motion. This reaches product/ingredient cards and details, incoming/outgoing shipment cards and evidence/custody consumers across roles without changing data or permissions.
- Added generation guards to product metadata, Supplier inventory, custody inventory, shipment workspace and shared overview/evidence name lookups so superseded responses cannot overwrite newer records. Existing Orders generation guards, pagination and shared read deduplication remain in place. Bounded read-only Orders/operations (60 seconds) and media/browser image loading (30 seconds) prevent indefinite pending states; no extra calls, automatic retries, polling, contracts or backend business rules were introduced.
- Validation: all 723 frontend tests across 91 files passed, including slow/cached/failed/independent images, browser load/error/timeout, old-path cleanup, per-record metadata skeletons, initial metadata failure/retry, retained refresh content, pagination/List/Grid continuity and stale-response rejection. Frontend typecheck/build, changed-file Prettier and Git whitespace checks passed. Root typecheck retains the four existing CompanyProofRegistry.reject contract-test typing errors; repository-wide formatting retains unrelated pre-existing failures. Responsive dimensions and reduced-motion CSS were inspected; interactive desktop/mobile rendering was not available. No commit, push or deployment was performed.

## 2026-11-29 - Phone-friendly existing QR workflows

- Audited public product traceability, authenticated shipment/ingredient delivery, Distributor pickup and custody-transfer receipt links. Kept their existing codecs, version/chain/registry/record fields and server authorization. New label generation rejects localhost/non-HTTPS origins; existing local locators remain decodable. Open link, copy and image actions use the same complete URL. No new approval QR schema, contract, dependency or deployment was added.
- Shared receipt sign-in controls and validated QR return navigation preserve shipment, ingredient and custody-transfer destinations through login/role resolution/reload. Mobile users can explicitly open the same record through MetaMask's dapp browser link. The existing Connect adapter avoids the install modal on phones and exposes its current provider without creating another client; authentication listeners and transaction/presentation signing reuse that provider, retaining signer/network/simulation checks. A failed shipment lookup has a read-only retry. Scanning/opening remains read-only; physical receipt/handoff still requires existing explicit approval.
- Configuration remains the existing public HTTPS frontend origin on API/frontend, reachable API and matching deployment/network/SIWE settings; no real environment files or keys changed. ProductRegistry settings remain API owned. Added generated-PNG equality, safe return/deeplink, phone link, restored-provider/listener and relay-wallet signing regressions. Separate physical-phone/browser testing, live wallet completion and cross-device state propagation remain unverified; no live transaction, commit, push or deployment was performed.
- Scheduled custody labels now resolve their existing authorized pickup offer before the shipment is recorded, with sender/assigned-Distributor isolation and the existing handoff controls. Once recorded, normal shipment receipt discovery takes precedence; failed reads remain errors.
- Validation: all 709 frontend tests across 91 files, 109 shared QR tests and 40 custody-transfer API tests passed. Root production build, frontend/API/shared/SSI typechecks, changed-file Prettier and Git whitespace checks passed. Root typecheck still reports the four pre-existing CompanyProofRegistry.reject contract-test typing errors. Tests use jsdom, native PNG rendering/ZXing decoding and mocked wallet/RPC services; no physical phone, deployed browser, live transaction or other-device refresh was tested.

## 2026-11-29 - Consistent record-detail navigation

- Added a shared ListNavigationBoundary with the existing BackNavigation component. Workspace parent tabs and list headings disappear for record details, while record-section tabs, sidebar and top bar remain. Pending/unavailable direct records retain one safe parent Back control. Supplier request details now use the same full-page pattern instead of leaving their list behind a modal; decision-confirmation dialogs and workflow actions remain separate.
- Applied across Orders, incoming/outgoing shipments, custody offers/inventory, Supplier ingredient and Manufacturer product/catalogue details, shared Company/Ingredient evidence requests, Retailer receipts/history and Admin applications/company details. Replaced vague Back labels with named lists, and retained existing form/wizard navigation. URL-backed order, ingredient, catalogue, application, delivery-review and evidence selection supports direct entry and Back/Forward without requiring copied local business data. Direct shipment-receipt QR Back navigation returns to the role's shipment list rather than stripping a required field from the public receipt URL.
- Bounded in-memory list state preserves search, filters, sorting, view, page size and page across detail unmounts; wallet/role/network boundary changes clear it. Scroll restoration is bounded as list rows mount. A full reload intentionally resets UI preferences but preserves record URLs and safe parent fallbacks. Return destinations are restricted to list routes in the current role; Back uses history only for a known preceding list, and otherwise uses an explicit internal destination. No credentials/files/business records are added to browser storage, and no API, permissions, authorization, signing or blockchain rules changed.
- Regression coverage includes all-role shared layout behavior, one Back control above the heading, retained record tabs, list-state/scroll restoration under StrictMode, wallet isolation, safe URL rejection, direct/reloaded/new-tab fallbacks, cross-page/recent-tab origins, browser Back/Forward and read-only receipt-QR navigation. The full frontend run passed 673 tests across 90 files; final focused runs passed 21 navigation/route tests and 87 order/shipment/Supplier workflow tests after the last refinements. Frontend typecheck/build, changed-file Prettier and Git whitespace checks passed. Root typecheck retains four existing CompanyProofRegistry.reject contract-test typing errors; repository-wide formatting retains 327 unrelated failures. Interactive desktop/mobile rendering and live wallet transactions remain unverified. Existing pagination work was preserved; no commit, push or deployment was performed.

## 2026-11-29 - Shared record-list pagination

- Standardized the existing PaginationBar/ PaginatedTable footer for tables, lists and grids: Records per page (10/25/50, default 10), filtered range/total and Previous/Page/Next. Empty lists show 0–0 of 0; single pages keep disabled arrows. The divider, navy/light tokens, keyboard focus and mobile wrapping share one stylesheet. PaginatedRecords adapts already-loaded card/grid datasets to that same footer.
- Applied to Supplier ingredients and requests; Manufacturer products, supplier catalogue and requests; Distributor custody inventory, offers, incoming/outgoing shipments and ingredient deliveries; Retailer shipments, product catalogue and received-product history; shared company/ingredient evidence requests; and Admin applications/company credential records and registry audit lists. Existing shared tables inherit the footer. Activity/audit lists paginate without changing full-data exports. Dashboard task widgets, product-detail linked-input tables and evidence-verification detail tables explicitly omit pagination.
- Search/filter changes reset even when matching IDs are unchanged; refresh shrinkage clamps the page and grid/list switches preserve it. In-component tab scopes retain independent pages/page sizes. Orders keep their server-side paging, use returned filtered totals and never slice a partial server page again; their page-size change requests page 1 instead of fetching the full dataset. Removed the separate Orders pager and single-page hiding conditions. No API, contract, permission, polling or blockchain-read changes.
- Added focused regressions for empty/single/multiple pages, page size, filtering from later pages, clamping, tab isolation, grid/list continuity, footer placement and authoritative server totals. Existing record-list tests were updated where they expected hidden or separate pagination. All 653 frontend tests across 89 files passed; a final focused rerun of 50 evidence/audit/Supplier workflow tests also passed after guarding failed initial loads from false zero footers. Frontend production build/typecheck, changed-file Prettier and Git whitespace checks passed. Root typecheck retains the four existing CompanyProofRegistry.reject contract-test typing errors; repository-wide formatting retains 331 unrelated failures. Responsive CSS, theme tokens and shared consumers were reviewed; interactive desktop/mobile browser rendering remains unverified. No commit, push or deployment was performed.

## 2026-11-29 - Product QR deployment configuration wiring

- Confirmed the product QR error originated in the browser's `loadProductQrConfiguration`, which expected `VITE_PRODUCT_REGISTRY_ADDRESS`. Vite populated that field from `PRODUCT_REGISTRY_ADDRESS` in the frontend build environment; setting it only on the separate Render API could not populate the browser bundle. Working product operations already used the API's validated `PRODUCT_REGISTRY_ADDRESS`.
- Added read-only `GET /api/product-traceability/configuration`, returning only chain ID, checksum-normalized ProductRegistry address and canonical public app URL from the existing resolver deployment configuration. Product labels and batch-based traceability lookups now obtain those runtime values from the API; direct QR links retain their original payload. Concurrent configuration requests are deduplicated without retaining a stale fulfilled deployment cache. Removed the obsolete frontend registry build mapping.
- Preserved product QR format, origin/chain/registry checks, public/private response filtering and pre-encoded shipment labels. No environment files, contracts, deployment addresses, secrets or authorization rules changed. Render requires the updated API and a frontend rebuild for this code change; API-side `PRODUCT_REGISTRY_ADDRESS`, `CHAIN_ID` and `VITE_PUBLIC_APP_URL` remain authoritative, while frontend `VITE_API_BASE_URL` selects the API.
- Validation: all 643 frontend tests across 88 files and 18 API product traceability tests passed, along with frontend/API typechecks, production builds, changed-file Prettier and Git whitespace checks. Regression coverage includes the configuration response whitelist and safe failure, API-authoritative QR values when frontend settings are absent/stale, malformed responses, concurrent-request deduplication, deployment refresh and unchanged shipment labels. Render environment/dashboard access, deployed behavior and live QR scanning remain unverified; no commit, push or deployment was performed.

## 2026-11-29 - Compact shared shipment list cards

- Replaced both live shipment-card implementations with one ShipmentCard and matching ShipmentCardSkeleton. Desktop rows use a contained 96px image, product name/short reference and quantity/vehicle chips; a compact three-stage timeline behind a subtle divider; and a single status badge over View details. Cards have a 168px desktop minimum and grow with content; narrow workspace containers stack naturally. Existing page headings, navigation tabs and filter toolbars are unchanged.
- Applied to Supplier /supplier/shipments; Manufacturer /manufacturer/shipments and /manufacturer/product-shipments; Distributor /distributor/arrivals, /distributor/shipments and /distributor/product-shipments; and Retailer /retailer/shipments, including existing incoming-products/delivery aliases. Pre-dispatch Distributor delivery jobs share the row but retain their existing Record dispatch action. Company names, avatars, full addresses and duplicate batch references are removed from list cards, while details and existing company/address search/filter data remain available.
- Timelines reuse shipmentProgress and existing status meanings. Only actual dispatch/receipt times and explicitly labelled planned pickup are shown; no intermediate location/time is invented, missing optional dates/vehicles are omitted, and ETA never completes receipt. Partial/exceptional states remain distinct. Action text uses existing viewer eligibility; passive waiting/completed Next text is removed. CatalogueImage adds an opt-in package fallback while retaining authenticated image retrieval, failed/denied states and resource cleanup for all consumers.
- Intentionally excluded: custody-offer/order cards and direct-collection order notices (not shipment records), shipment/detail/dispatch/receipt workflows, Retailer received-product history (product/custody history rather than shipment rows), and the legacy receiving table (not a card layout; the incoming-products URL resolves to the updated shared list). No API, polling, stock, authorization, shipment state, QR or notification rules changed. Existing user changes are preserved; no dependencies or deployments were added.
- Validation: all 634 frontend tests across 87 files passed. The shared card tests cover actual image retrieval/cleanup, a package fallback versus image failure, long text, actual/planned/missing timestamps, no invented intermediate stop, partial/exceptional progress and action separation. Integration tests cover all eight role/direction combinations with one data request and no automatic signing/preparation. Frontend typecheck/build, changed-file Prettier and Git whitespace checks passed. Root typecheck retains four existing CompanyProofRegistry.reject contract-test typing errors; repository-wide Prettier retains 338 unrelated failures. Desktop/mobile container rules, theme tokens, reduced-motion inheritance and shared consumers were reviewed; interactive browser rendering and live wallet transactions remain unverified because browser tooling is unavailable.

## 2026-11-29 - Shared list-page presentation

- Extracted the actual Shipments header, toolbar, count and loading presentation into shared ListPageHeader/ListToolbar/ListResultCount/ListToolbarLoading components. Existing WorkspacePageHeading placement keeps headings before layout tabs in DOM and keyboard order. Shipments now consumes these components without changing its cards or actions.
- Applied the same pattern to Orders across roles, custody offers and custody inventory, Company/Ingredient Evidence Exchange, Supplier ingredient batches, Manufacturer products and Supplier ingredients, Retailer product browsing/receipt history and Admin applications. Directional navigation labels, badges, tables/cards, summary metrics and Create/Register/New request controls remain. Catalogue list headers disappear when a full detail view opens.
- Search and existing sorting precede status pills/additional filters in one themed toolbar; pages without sorting omit it. Clear filters is conditional and result totals are shown once below the toolbar. Supplier request status cards and evidence status dropdowns use the existing shared status pills with their original groups/counts. Custody offers add a local search over already-authorized records; discovery and requests are unchanged.
- Preserved dark/light tokens and mobile stacking, added shared toolbar/count placeholders, and retained existing Supplier inventory/company evidence data during background refresh. No new dependency, API call, polling, authorization/stock rule, transaction flow or navigation-count rule was introduced. Forms, detail workflows and dashboards retain their existing presentation.
- Initial custody/evidence retrieval failures retain their error and Refresh control without falsely displaying an empty inbox or zero results. Result-count placeholders reserve the loaded count's space without announcing invented totals.
- Validation: all 613 frontend tests across 86 files passed on the final code; the shared header/toolbar tests cover all five roles, DOM order, existing tabs, optional controls, Clear filters, loading and refresh stability. Existing consumer tests cover filtering, real data, primary actions, catalogue detail/Back navigation and no duplicate fetch on return. Frontend production build/typecheck, changed-file Prettier and Git whitespace checks passed. Root typecheck retains four existing CompanyProofRegistry.reject contract-test typing errors; repository-wide Prettier reports 338 unrelated files. Responsive dark/light CSS and shared consumers were inspected; interactive desktop/mobile browser rendering remains unverified because browser tooling is unavailable.

## 2026-11-29 - Shipment list top-section hierarchy

- Shared shipment lists now place a truck icon, Shipments heading and short subtitle above their existing directional navigation tabs. Update status and compact Refresh stay alongside the heading. An opt-in shared layout heading slot preserves DOM/keyboard order without moving other page headings or adding requests.
- Search and bounded sorting precede existing status pills/counts in one themed toolbar. Clear filters appears only for non-default selections; one result count follows. Distributor ingredient deliveries retain their additional company/warehouse filters and summary cards. Shipment cards and their actions are unchanged.
- Loading reserves toolbar/count space, while background refresh retains existing content. Mobile controls stack using shared responsive rules; existing light/dark tokens, badges, filtering, statuses, permissions and polling are preserved.
- Validation: all 603 frontend tests across 85 files passed (85 focused shipment/navigation tests also passed), including heading-before-tabs DOM order, role-specific headers, unchanged tabs, search/sort/status filtering, conditional Clear filters, empty/loading and retained refresh content. Frontend production build/typecheck, changed-file Prettier and Git whitespace checks passed. Root typecheck retains four existing CompanyProofRegistry.reject test typing errors; repository-wide Prettier reports 339 unrelated files. Desktop/mobile dark/light CSS was reviewed, but interactive browser rendering remains unverified because browser tooling is unavailable.

## 2026-11-29 - Tab and content-heading hierarchy

- Kept all navigation labels and routes unchanged while shortening content headings to Ingredient requests/Product requests, Ingredient shipments/Product shipments, Ingredient deliveries/Product deliveries, Custody inventory, Evidence requests and Receipt history where appropriate. Context subtitles stay short and retain useful stakeholder direction and the custody acceptance-before-pickup rule.
- Shared page-spacing variables reuse the existing Tailwind spacing scale: 28px from the tab underline to the header and 24px from the header to controls on desktop; 16px/20px on mobile. Compact 12px control spacing is preserved. Refresh stays with the content heading, and subtitle bottom margins no longer add unintended spacing.
- Evidence category tabs now precede their stable header in DOM and keyboard reading order. Shipment and custody inventory lists reuse the same header during initial loading, populated and error states; no duplicate header or additional fetch is introduced. Existing detail/transaction controls, navigation, counts, filters and API behavior are unchanged.
- Validation: 112 focused UI tests and all 594 frontend tests across 85 files passed. Frontend/API/shared/SSI typechecks, frontend production build, changed-file Prettier and Git whitespace checks passed. Root typecheck retains four existing CompanyProofRegistry.reject contract-test typing errors. Tests cover directional navigation, short headings, header retention through loading and evidence-tab switching without extra fetches. Responsive spacing rules were inspected; interactive desktop/mobile rendering remains visually unverified because browser tooling is unavailable.

## 2026-11-29 - Tracking-focused shared shipment lists

- Supplier, Manufacturer, Distributor and Retailer shipment lists share compact truck headings, grouped filter/search/sort/Clear controls, one count/pager and 96px thumbnail cards. Distributor ingredient deliveries reuse the same card styling, compact image and shared ShipmentJourney; their authorized filters and dispatch/review actions remain. Existing navigation stays in place with transparent underline tabs.
- Added a compact variant to the existing StatusTimeline, with labeled Pickup, In transit and Received steps. A shared presentation helper reads actual shipment/workflow states; partial, rejected, cancelled, discrepancy and returned records never receive a successful receipt marker. Cancelled/returned records are separate from Completed. Planned pickup, actual dispatch, expected arrival and receipt timestamps are not substituted for one another.
- Removed ETA-based progress inference from delivery cards and shipment details. Fixed pending product-order rows being shown as Dispatched before carrier acceptance, and closed workflow rows incorrectly waiting for the Distributor. These are read-only presentation corrections; stock, authorization, transaction and QR validation rules are untouched.
- Existing CatalogueImage supports an opt-in icon-only thumbnail with accessible missing/failed/denied states and the same lazy authenticated media access/cleanup. Shipment loading uses matching thumbnail cards; background refresh retains records. Responsive layouts, existing theme tokens and reduced-motion support are preserved. No extra API calls, polling, dependencies, standalone onward-transfer feature, contracts, deployment or environment changes.
- Validation: all 588 frontend tests across 85 files passed with two workers (89 focused shipment/media/navigation checks also passed before the final closed-filter and refresh regressions). Frontend/API/shared/SSI typechecks, frontend production build, changed-file Prettier and Git whitespace checks passed. Root typecheck retains four existing CompanyProofRegistry.reject contract-test typing errors. CSS review also narrowed hidden toolbar labels to the label-text span so search-input wrappers remain visible. Interactive desktop/mobile dark/light rendering and live wallet journeys remain unverified because browser tooling is unavailable.

## 2026-11-29 - Compact shared Orders presentation

- Navigation tabs retain cyan active text/underline with a transparent background; status filters use compact rounded accent chips with theme contrast tokens. Unknown action counts remain accessible without a visible dash/help icon; real badges and existing loading/count logic are unchanged.
- Shared Orders headers have a modest icon, compact spacing and a stable right-aligned Refresh/status group. The shared update status adds a reduced-motion-aware spinner; removed the duplicate Updating requests paragraph. Existing rows remain during background refresh and failed refresh still shows the saved-record warning.
- Shared request lists use the full available search width with bounded sort, accessible visually hidden toolbar labels, one rounded/bordered compact table, consistent cells and a right-aligned secondary View details action. Repeated floating totals are screen-reader-only; pagination, counts, filters and Supplier request cards remain intact. Initial request loading reuses the existing embedded skeleton without another heading/card stack.
- No new requests/polling, business logic, permissions, transaction, contract, configuration or deployment changes.
- Validation: all 566 frontend tests across 85 files passed with two workers, including 78 focused request/navigation/evidence/shipment/refresh tests. Frontend/API/shared/SSI typechecks, frontend production build, changed-file Prettier and Git whitespace checks passed. Root typecheck retains four existing CompanyProofRegistry.reject contract-test typing errors. Desktop/mobile dark/light rendering was not visually verified because browser tooling is unavailable; loading/populated/empty/error/background-refresh behavior is covered by tests.

## 2026-11-29 - Shared navigation tabs and reliable count states

- Shared navigation tabs now have a cyan underline, selected background, consistent sizing, hover/focus states and reserved badge slots; status-filter chips remain distinct. Existing route/ARIA/arrow-key behavior and horizontally scrolling mobile tabs are preserved across Orders, Deliveries, Custody, Warehouse stock and Evidence Exchange.
- Replaced help/question-mark icons with a neutral unavailable dash and a distinct loading spinner during existing requests. Confirmed zero stays unbadged; known positive values remain red and capped at 99+. Sidebar and tabs reuse the same accessible labels and indicator component, including reduced-motion support.
- Fixed the order count collector treating detail/scoped pages as complete inboxes. Received-order server aggregates are reused regardless of search/status filters, while sent/detail/partial responses preserve an existing complete count or leave it explicitly unknown. Counts retain wallet/role/session isolation, reject mismatched chain/deployment responses and never initiate queries or polling. Unsupported non-action destinations do not invalidate a sibling tab's known count.
- Fixed contextual Product or Retailer search, singular/plural result labels, compact filter/count alignment and unnecessary single-page server navigation. Completed product deliveries show No action required; next-action wording names the company that must act. Existing stock/permissions/transaction behavior is unchanged. Prior overview loading work is preserved.
- Validation: all 565 frontend tests across 85 files passed with two workers, including 74 focused navigation/count, request, evidence and shipment UI tests. Frontend/API/shared/SSI typechecks, frontend production build, changed-file Prettier and Git whitespace checks passed. Root typecheck retains four existing CompanyProofRegistry.reject contract-test typing errors. Interactive desktop/mobile dark/light rendering remains unverified because browser tooling is unavailable.

## 2026-11-29 - Aligned overview loading states

- Supplier, Manufacturer, Distributor and Retailer overviews share a consistently padded section body for loading, loaded tables, empty and unavailable content. Heading, body and action edges align without per-page margin overrides.
- Added opt-in embedded skeleton rows to the existing LoadingIndicator: no repeated heading, outer card border, image placeholder or page spacing. Column counts match the action and role snapshot tables; summary values use compact inline skeletons instead of ellipses. Existing page and inline/session variants remain unchanged.
- Each overview passes its existing source loading flag for summary values, retaining loaded counts while independent sources load. Accessible loading announcements stay visually hidden, responsive cells remain bounded and existing reduced-motion styles apply. No API calls, polling, business logic or permissions changed.
- Validation: 55 focused UI/regression tests, frontend/API/shared/SSI typechecks, frontend production build, changed-file Prettier and Git whitespace checks passed. The full frontend run reached 556 passes with one registration-phone timeout (the initial run also timed out in ingredient registration); both affected test files passed with two workers. Root typecheck retains four existing CompanyProofRegistry.reject contract-test typing errors, and repository-wide formatting reports 341 existing files. Interactive desktop/mobile and reduced-motion rendering were not available for visual verification.

## 2026-11-29 - Concise ingredient and stock presentation

- Removed permanent listing/credential explanations from Supplier ingredient details and moved stock estimation and privacy explanations into existing collapsed help/Technical details. Shortened the listing edit notice and update confirmation; editing permissions and immutable fields remain unchanged.
- Verified the stock calculation and renamed its labels to Current stock, Estimated remaining, Pending requests and Approved, not dispatched. Estimation help explicitly preserves the distinction from reserved/guaranteed stock; incomplete data and shortfall warnings remain visible.
- Read-only ingredient listings, Manufacturer product details and shared catalogue prices hide only genuinely absent optional values. Empty listing sections are omitted, while zero prices, explicit disclosure labels and owner editing controls remain. Product listing fetch failures now show a warning instead of silently looking like missing optional data.
- No backend calculations, stock rules, permissions, records, contracts, environment values or deployment changes.
- Validation: 62 focused frontend tests and 7 stock-calculation API tests passed, along with frontend typecheck and production build. Changed-file Prettier and Git whitespace checks passed. Interactive browser rendering and live wallet flows were not exercised.

## 2026-11-28 - Focused workflow usability follow-up

- Verified and replaced inline order decision confirmation with the shared accessible modal, reason/consequences, Cancel/Confirm and disabled background decision controls. Opening/cancelling does not prepare a transaction; confirmed approval and refresh-recovery protection remain intact.
- Product creation View product opens the confirmed new batch detail; Back to products opens the list through existing query routes and browser history. Added direct navigation/back and real success-callback regressions.
- Shipment lists use one status selector. Ingredient-delivery summary cards are informational, and Filters retains useful warehouse/company criteria. Search, sorting, clearing and single pagination remain; next actions share recipient/sender eligibility with existing filters and counts.
- Replaced repeated refresh paragraphs/notices with compact relative update, refreshing, stale and failed status beside Refresh. A local display clock updates age without network polling; existing records remain during background refresh. Dispatcher/detail and custody inventory consumers reuse it.
- Matched existing skeleton variants to table/detail/form consumers across roles and applicable Admin pages. Kept evidence disclosures and concise verification outcomes visible, moving detailed checks into Technical details. Unavailable action counts use one subtle accessible neutral indicator, while known zero and unloaded destinations stay quiet.
- Reused typography tokens for shared instruction/action text and shortened equivalent delivery/decision labels. No backend, contract, key, authorization, selective-disclosure, stock-rule, QR or deployment changes; no new dependency or standalone onward-transfer feature.
- Validation: 541 frontend tests across 84 files passed, plus the final three refresh-status regressions, frontend/API/shared/SSI typechecks, production build, changed-file Prettier and Git whitespace checks. Root typecheck still fails on four existing CompanyProofRegistry.reject contract-test typings; repository-wide formatting reports unrelated existing issues. Interactive desktop/mobile rendering and live MetaMask journeys remain unverified.

## 2026-11-28 - Minimal shared stakeholder presentation

- Replaced buying/selling and vague shipment tabs with goods/counterparty labels across Supplier, Manufacturer, Distributor and Retailer navigation. Existing routes, links, carrier/owner/recipient responsibilities and stock workflows are unchanged.
- Shared requests use viewer-aware waiting/review labels, correct Supplier/Manufacturer/Retailer columns and the same review eligibility as action badges. Server-paginated tables no longer paginate a second time. Lists keep identity, quantity, status, next action and View details; dates and secondary facts remain in details.
- Removed redundant product/custody card expansion state, controls and CSS; one View details opens the existing full record. Preserved Supplier editing/archive, production/custody actions, Technical details and workflow help.
- Shared page loading now renders responsive card/table/detail/form skeletons with accessible busy text and reduced-motion support; inline signing/session spinners remain. Operational/overview refreshes retain validated content with explicit refreshing/error states and no extra polling or RPC requests. Applicable Admin loading uses the same component.
- No backend, contract, credential, authorization, QR protocol, key, environment, stored-record or deployment changes. Prior evidence-review, receipt and standalone-onward-removal changes remain intact.
- Admin applications reuse the shared status filters, hide unknown counts and distinguish retrieval errors from successful empty lists, with Retry and retained rows during refresh.
- Validation: 535 frontend tests across 83 files passed, along with frontend/API/shared/SSI typechecks, production build, changed-file Prettier and git diff checks. Root typecheck retains four existing CompanyProofRegistry.reject contract-test typing errors; repository-wide formatting still reports unrelated existing issues. Interactive desktop/mobile browser checks and live wallet workflows were not performed.

## 2026-11-28 - Confirmed order stages, direct tracking, QR image recovery and action badges

- Confirmed approvals hide obsolete decision buttons and mark arrangement as the next step. Approval no longer automatically chains a delivery arrangement; confirmed approval is retained in component memory if readback lags, and arrangement/confirmed-refresh failures cannot replay approval or dispatch.
- Existing order and shipment links open the recorded shipment tracking view directly. Lists omit the duplicate order representation after a real shipment exists, use compact shared cards/status filters and keep detail mode separate. Product receipt status 2 is treated as completed; delivery parties use Sender wording instead of mislabelling the carrier as Supplier.
- Reproduced the exact Downloads SHP-13B3B204 PNG: normal ZXing fails with FormatException at BitMatrixParser.readVersion at all existing resize scales. PURE_BARCODE decodes it successfully; regenerated production-renderer pixels match the original, and extracted text equals its canonical HTTPS product-shipment link. Added that fallback, normal scan-miss classification, separate image decoder state, native fallback during SDK failure, resource cleanup and latest-upload guards. QR validation/recipient authorization and explicit receipt remain intact; no original image is stored in the repository.
- Added one shared red navigation/tab action badge and wallet/session-scoped observation of existing Orders, custody, evidence and application queries. Eligibility is reused with shipment/evidence action filters, records are deduplicated, server order aggregates cover pagination, zero is hidden and counts above 99 are capped visually. Failed/stale/unknown sources do not claim current zero counts. No extra fetches, polling, blockchain scans, business-data files or unread tracking were added.
- Previous evidence separation and standalone onward-transfer removal are preserved. No contracts, keys, environment values, records, deployment or live transactions were changed.
- Validation: 523 frontend tests and 230 Orders API tests passed; frontend/API/shared/SSI typechecks and the production build passed. Root typecheck remains blocked by four existing CompanyProofRegistry.reject contract-test typing errors. Changed-file Prettier and git diff checks passed. Live Render/MetaMask transactions and interactive desktop/mobile browser checks were not performed.

## 2026-11-28 - Preview and verify evidence before a separate decision

- Company proof status reads now return only disclosed company fields to the authorized reviewer before acceptance, with missing disclosures and read-only technical checks. Reads do not mutate proof status, save a review decision, prepare a transaction or fill claims from the source VC. Legacy full presentations remain summaries; issuer credentials and private registration files are not returned.
- Shared company/delivery/custody and Manufacturer/Retailer ingredient evidence views show preview, verification results and explicit Accept evidence / Reject evidence controls. Ingredient Verify evidence records only its technical check; acceptance still rechecks on the backend. Failed/unavailable checks disable acceptance and provide retry without treating an outage as invalid evidence.
- Existing accepted/rejected history, selective disclosures, attachment authorization/integrity checks and separate order/custody/receipt actions remain intact. No contracts, keys or records were migrated, removed or redeployed. The earlier Distributor standalone-transfer removal remains preserved.

## 2026-11-28 - Remove standalone Distributor onward-transfer UI

- Removed the post-receipt Arrange onward transfer action and its generic Distributor product-dispatch form, plus the unused standalone Retailer-transfer form/review/created wizard, barrel export and exclusive frontend API wrappers/types. Replaced obsolete wizard tests with removal and legacy-entry regressions.
- Legacy standalone transfer entries fall back to the retained shipment detail/list. Existing Distributor transfers URL alias continues to open Product deliveries; no new route is introduced. Empty extra-action containers are omitted from received shipment details.
- Kept order-assigned ingredient dispatch to Manufacturers and product delivery to Retailers, shared QR/receipt components, custody offers, pickup/handoff, warehouse receipt, stock/history and traceability. Shared backend preparation/confirmation APIs, records and contracts remain unchanged.

## 2026-11-28 - Shipment receipt landing URL and login return

- Confirmed the deployed receipt bundle passed `publicAppUrl: undefined` to `decodeShipmentQr`; its `new URL(expected.publicAppUrl)` caused the raw Invalid URL exception. A valid generated QR reproduced the stack and the branding-only error state locally. API request construction was not the throwing call.
- Reused/exported the existing shared public-origin normalizer. Shipment receipt viewers and both downstream shipment-QR consumers use the current loaded application origin only if the public URL is omitted; explicit malformed configuration remains an actionable error. QR format and strict version/chain/registry/shipment/kind checks are unchanged.
- Added a validated same-origin shipment `returnTo` for the existing login page without loading the shipment workspace into the login bundle. The complete query survives inline or login-page authentication. API deployment and recipient checks still precede receipt actions; wrong accounts can switch wallets. Existing authorized product-order pickup and rejected-ingredient return paths are preserved. No automatic receipt transaction.
- Regression tests cover the deployed missing-setting failure, generated/direct links, HTTPS/local origins, existing absolute/relative API bases, malformed/version/network/registry cases, unauthorized/wrong accounts and login return/open-redirect rejection. No environment, key, contract, record or deployment changes.

## 2026-11-28 - Preserve physical handoff time while mined state catches up

- Replayed the exact supplied calldata through read-only Sepolia `eth_call`: block 12229380 (10:06:48Z) rejected `occurredAt=1795860419` (10:06:59Z) with `InvalidInput()`; unchanged calldata succeeded at block 12229381 (10:07:00Z). Both location owners, Manufacturer/Distributor roles and permissions, production time, product transferability, route and 4-of-12 stock were valid; the transfer ID was unused. No transaction was broadcast.
- Product handoff preparation now waits for latest mined time, polling every three seconds with a 30-second timeout and cancellation. API and wallet simulate at eligible mined blocks with the actual sender, preserving all contract checks and decoding other known ABI errors separately. No pending-state shortcut or forced gas is used for product handoffs.
- The encrypted offer captures `dispatchOccurredAt` once before waiting; retries reuse that timestamp, operation ID and encrypted shipment record. The API rechecks session, offer/arrangement and proof after waiting. Client cancellation aborts backend preparation; the UI shows the waiting message, Cancel and Retry and guards duplicate clicks, unmounts and post-confirmation refreshes.
- Legacy attempts created before this change may have an operation ID but no saved timestamp. They stop with `HANDOFF_TIME_RECOVERY_REQUIRED`; their original time must be recovered from verified calldata instead of invented. No hosted workflow record was edited and no live handoff was submitted.

## 2026-11-28 - Merge RPC error-handling follow-up

- Combined the incoming RPC error-handling changes with the local custody handoff fix, product metadata recovery and request timing measurements. RPC failures retain their underlying error rather than using the removed service-unavailable wrapper; Orders still returns a safe 503 without exposing internal details. Historical implementation notes below describe their respective earlier changes.

## 2026-11-28 - Prepared product handoff reads and missing product names

- Reproduced a product handoff preparation saving a future shipment ID, followed by custody-list HTTP 503 because `getTransfer` rejects an uncreated transfer. Confirmed the deployed Sepolia ABI error through a read-only probe: `InvalidInput()`, selector `0xb4fa3fb3`. Local custody/Orders/Product/Stakeholder wiring matched. The overview consumes the same custody endpoint.
- Product offer lookup now checks the confirmed `TransferCreated` event before reading a transfer; unrecorded attempts remain planned in the response and their saved records stay intact. Log/RPC failures and mismatching chain records remain errors. Existing participant, registration, deployment and location checks remain enforced.
- Known product handoff simulation errors now identify the ABI custom error with actionable checks. Frontend error handling distinguishes estimate/call simulation, mined failure and RPC failure. A successfully confirmed handoff remains locked if refresh fails and provides Refresh records.
- Orders product summaries recover encrypted metadata from the authoritative product CID when a local journal is missing, checking its exact hash and batch reference and returning only the existing business summary.
- Planned pickup is not an argument to `createRoadTransfer` and has no contract early-pickup restriction; no new timing policy was added. The supplied Render offer requires an authenticated session unavailable to this investigation. Its exact batch stock, lifecycle/expiry, caller and transaction failure stage remain unverified without the public batch ID or transaction/revert details. No live transaction, deployment, key or environment change.

## 2026-11-28 - Focused loading performance follow-up

- Fixed the IPFS envelope cache being discarded whenever the lazy content wrapper created a new store. One bounded per-API ciphertext cache now coalesces downloads across operations, with encryption/storage configuration isolation; temporary keys are still cleared and callers still decrypt, check integrity/binding and authorize access.
- Manufacturer catalogue builds skip other Manufacturers' product enrichment before the existing final visibility filter. Ingredient stock/location reads and full action context remain intact. Existing shared incremental event scans, completed-page checkpoints, deployment isolation and reorg checks are retained.
- Added safe per-request queue/RPC/event/IPFS duration measurements to Orders and operational responses. Synthetic cold catalogue reads fell from 110 to 9; overlapping per-operation IPFS downloads fell from 3 to 1, with repeat downloads from 3 to 0. These are local test workloads, not authenticated Render page timings; see `ORDERS_LOADING_PERFORMANCE.md`.
- Stabilized event-index restart tests by waiting for the final queued checkpoint and isolated the startup test's RPC endpoints from local environment overrides. No RPC throttles, secrets, contracts or environment files were changed. Live authenticated first/repeat page timing and hosted rollout remain operator checks.

## 2026-11-28 - Log query capacity errors and dashboard availability

- Fixed log capacity errors being classified as provider throttling: nested range/result-limit errors now reach the incremental scanner, which splits sequentially without opening healthy-provider circuits. The existing bounded rate-limit retry/backoff, scan deduplication, bulk concurrency limits and deployment/reorg-validated index remain in use.
- Failed RPC attempts emit only safe endpoint-role/method/category/code and numeric query-range information. Exhausted providers and failed event ranges become controlled service-unavailable errors; no failed range is checkpointed or returned as partial success. Shared stakeholder dashboards hide false zero counts and successful empty states on errors and provide Retry.
- Regression tests reproduce the exact inclusive 5,000-block range, concurrent scans, nested capacity responses, no circuit opening for range limits, provider fallback, genuine outage and failed-child recovery. Live Render provider diagnostics and deployment of this code remain operator checks; no credentials, contract addresses, records or environment files were changed.

## 2026-11-28 - Manufacturer product creation wizard

- The existing four-step header now navigates Product details, Product presentation, Ingredients and quantities, and Review and create. Only the selected panel is visible; Back, Next and header jumps preserve component-memory fields and uploads.
- Forward navigation and final creation share the existing validation rules. Errors open the relevant panel and focus its field; only the final Create product batch action starts the unchanged wallet/API workflow. Review provides Edit actions. Existing stock/location rules and confirmed-transaction refresh protection remain intact.

## 2026-11-28 - Resume RPC event catch-up after provider outages

- Reproduced failed-page retries repeating two completed 5,000-block pages. Per-page checkpoints
  reduced the same regression scenario from six log calls to four across failure and retry.
- Log range/result limits now reach adaptive range splitting without consuming rate-limit retries
  or opening provider circuits. True provider outages remain failures.
- Added a safe global 503 with Retry-After for uncaught transient RPC failures.
- Hosted read-only health check returned HTTP 200 with healthy ordinary providers, an open
  logs-primary circuit, 25 log rate-limit errors and no log fallback. Hosting configuration and
  rollout still require operator action. No hosted settings or contracts were changed.

## 2026-11-28 - Product success layout and custody offer discovery diagnosis

- Product creation success now groups the real product facts and remaining ingredient balances beside the permanent traceability QR. Technical identifiers stay collapsed; the existing PNG, link and printable label actions and QR quiet zone are unchanged. Mobile stacks the panels.
- Same-store tests verify Manufacturer product and Supplier ingredient offers reach only the intended Distributor, with direct access and action restrictions. Refresh discovers a new product offer without another login.
- Two isolated temporary JSON repositories reproduce the discovery gap: encrypted offer content is pinned, but list/detail lookup requires the sender API's journal. No shared on-chain or wallet inbox reference is published by custody-offer creation. Cross-device recovery is not implemented; a shared authoritative API store or a separately approved publication/index mechanism is required. No records were copied, resent, relabelled or deleted, and no live transaction was submitted.

## 2026-11-28 - Cross-device Manufacturer ingredient catalogue recovery

- Orders catalogue discovery now retrieves missing ingredient metadata from the confirmed batch CID using the existing encrypted content store. Both local and remote metadata must match the chain hash, batch reference and Supplier wallet before the allowlisted business summary is returned.
- Confirmed listing overrides use the existing hash/deployment/owner-bound recovery reader; authenticated ingredient images continue resolving from on-chain media references without copying workflow journals. Missing or undecryptable recorded content remains an error. A failed recorded image displays a loading failure rather than “No image provided”.
- Regression tests cover an empty second API repository, real AES-GCM wrong-key rejection, missing/tampered content, wrong batch/Supplier and foreign listing deployment bindings, plus Manufacturer image retrieval and frontend image failure states. No contract, secret, record migration or deployment changes.

## 2026-11-28 - Block screen interaction during transactions

- Added a shared full-screen loading dialog from wallet submission through the caller's receipt
  confirmation. Native modal behavior blocks background clicks and keyboard interaction, and Escape
  keeps the loading dialog open. Completion, wallet rejection and receipt failures release it.
- The loading text distinguishes MetaMask confirmation from blockchain confirmation. Existing
  transaction callers and receipt handling use the shared submission helper.

## 2026-11-28 - Company issuance journal recovery and Sepolia Orders diagnosis

- Preserved the active zero-byte issuance journal under a backup name. Unreadable journals now
  return a specific 503 without issuing a credential or overwriting the journal. Writes flush
  before the atomic rename, and a rejected write no longer blocks later valid writes.
- Matched the configured Sepolia addresses to the `tracechain-v2` deployment journal and verified
  the order registry links and StakeholderRegistry's credential reference through read-only calls.
  Correct the misassigned public addresses together and restart the API. This requires no contract
  deployment or on-chain migration.
- A failed Credential Registry read after issuance now returns a retryable 503. Retrying with the
  original expiry resumes the saved credential. Confirmed the saved application was pending and
  its credential unregistered with the corrected Sepolia configuration.

## 2026-11-27 - Custody offer: accept with pickup time, evidence gate, handoff in Shipments

- **Accept includes the pickup time.** The `accept` action now requires `pickupAt` and moves
  the offer straight to `SCHEDULED`, which completes the custody offer. `schedule` is kept
  for offers accepted earlier.
- **Company evidence gate.** The custody offer page shows the evidence status and links to
  the request in Evidence Exchange; the in-page modal is gone. Accept and reject stay
  disabled until the evidence is verified. An expired, unverified request no longer blocks:
  the page says so and offers "Request again". The API gate matches.
- **Shipments.** Handoff and receipt moved there: "Waiting for pickup" rows in the shipment list (with their own status filter) and
  `CustodyPickupPanel` (label + handoff), opened with `?offerId=`.
- **Loading.** The shared `Btn` has a `loading` prop: a spinner that fades in after 150 ms.
  It is used on custody, company identity and ingredient evidence actions.
- Record and the Manufacturer → Retailer checklist: `docs/CUSTODY_OFFER_WORKFLOW.md`.
  No contract change.
- Verified: web and API typecheck; web tests 305/305; API order and production-flow tests
  255/255. Not checked in the browser.

## 2026-11-27 - Distributor Deliveries: arrivals merged, cards redesigned, status fix

- **Status:** "At distributor warehouse" (custody stock received) now counts as completed
  (green, "No action required"), not "Needs action". "Cancelled" also counts as completed.
- **Navigation:** Warehouse arrivals is now the first tab of the Distributor's Deliveries entry:
  "Incoming to warehouse", "Outgoing ingredients", "Outgoing products". Page IDs and URLs are
  unchanged.
- **Outgoing ingredients** (`DistributorIngredientDeliveries`) uses the same delivery card as
  the shipment list:
  - a journey from "Your warehouse" to the Manufacturer's destination;
  - quantity and vehicle chips, the next step, and Record dispatch / Review delivery;
  - the whole card clickable, with technical IDs and the route timeline left to the detail
    page;
  - delivery jobs listed first, with pagination (10 per page).
  - `JourneyStop` and `dateTime` are now exported from `ShipmentList` and shared.
- **Pre-fill:** recording dispatch for a delivery job pre-fills the reserved quantity still to
  dispatch and the vehicle arranged for pickup. The receipt pre-fills now happen in the same
  update that accepts the scanned label, so the form never flashes empty; this also removed
  an intermittent test failure.
- Verified: web typecheck; 447 web tests, two full runs plus 8 repeated runs of the receipt
  tests (new tests cover the warehouse-completed grouping and the merged Deliveries tabs).
  Not checked visually.

## 2026-11-27 - Shipments list redesign, pagination and pre-filled receipts

- **Shipment list** (`ShipmentList`, every role's shipments and deliveries page):
  - delivery-style cards: a small item thumbnail, kind/name/reference and the status badge;
  - a journey strip: From company, place and pickup time, a truck/check connector (with "via
    Distributor" for product deliveries), then To company, place and arrival;
  - a footer with quantity and vehicle chips, the next step and "Review shipment";
  - a coloured left edge by group (amber needs action, teal moving, green completed), the
    whole card clickable, and per-row technical IDs left to the detail page;
  - pagination with the shared `usePagination`/`PaginationBar` (10 per page).
- **Location names:** pickup and destination fall back to the names carried by custody offers,
  so a Distributor sees the Supplier's site name instead of a raw location ID. Custody offers
  now load on all shipment sections except Retailer and Profile.
- **Pre-filled receipts.** Once the label is verified or scanned:
  - Distributor custody arrival (`ShipmentsWorkspace`): quantity = remaining shipped quantity;
    vehicle = dispatch vehicle.
  - Manufacturer ingredient delivery receipt (`IngredientDeliveryPanel`): quantity = remaining
    requested quantity; receipt time = now; receiving location = the only own location.
  - All values stay editable for partial or damaged deliveries; the physical-receipt
    declaration and MetaMask confirmation are unchanged.
  - Already pre-filled before this change: the custody transfer receipt
    (`ReceiptReconciliationForm`) and the transfer review screen (`ReviewAndConfirmReceipt`).
- Verified: web typecheck; 445 web tests (new: list pagination, card click and location names;
  pre-fill assertions on both receipts). Not checked visually.

## 2026-11-27 - QR labels centred on every screen

- `ProductQrDisplay` (custody offer labels, shipment receipt labels, product traceability labels
  and product registration success) now uses one centred layout, matching the receipt QR
  (`TransferQrDisplay`):
  - title, item and reference centred above the QR code;
  - the QR code in a white card with a quiet zone, border and shadow;
  - instruction text, actions and the payload note centred below.
- Colours now come from the workspace tokens, with the old values kept as fallbacks for the
  public trace page.
- Removed the product-success two-column override, so the label is identical everywhere. The
  printed label spans the page width with the QR centred.
- Verified: the stylesheet compiles on the dev server; 444 web tests pass. Not checked visually.

## 2026-11-27 - Custody flow: label first, one page per offer

Applies to both Supplier → Distributor (ingredient stock) and Manufacturer → Distributor
(product) custody offers.

- The shipment label QR was only created after the sender confirmed the handoff, which is after
  the goods had left. The Distributor also had to switch to a separate Arrivals screen to scan it.
- **Label before pickup.** `CustodyOffers` now returns `plannedShipmentId` for scheduled offers.
  It uses the same derivation as the logistics dispatch (`logistics:<chain>:<orders>:<sender>:<operationId>`,
  now in one `shipmentIdFor` helper), so a label printed when pickup is arranged matches the
  shipment the handoff records. The ID is display-only until dispatch confirms it on chain.
- **Sender page,** once pickup is arranged:
  - Step 1 "Print and attach the label" (print or download);
  - Step 2 "Confirm the handoff at pickup" (unchanged MetaMask transaction).
  - After dispatch the label stays on the page for reprinting.
- **Distributor page:** once the goods are on the way, the custody offer page shows the
  warehouse receipt (scan or upload the label, then confirm receipt) inside the page.
  `ShipmentsWorkspace` gained an `embedded` mode for this. The link to the Arrivals screen is
  gone; scanning the label with a phone still opens `/receive/shipment` directly.
- No contract change: the sender still records the handoff on chain.
- Verified: API and web typecheck; 542 API tests (planned ID equals the recorded shipment ID,
  for both kinds) and 444 web tests (label shown before the handoff step; embedded receipt for
  the Distributor). Not checked live in the browser.

## 2026-11-27 - Fix: MetaMask-signed evidence "expired" 5 minutes after signing

- Root cause of the recurring "The company presentation has expired" error:
  `verifyWalletPresentation` (`packages/shared`) rejected any MetaMask holder signature whose
  `issuedAt` was more than 300 seconds before the check. Verifying a proof more than 5 minutes
  after it was signed always failed, whatever deadline the requester had set. Ingredient
  evidence signed with MetaMask had the same limit.
- Removed that signing-age limit. The signed context must still not be from the future, must not
  outlive the requester's deadline (`expiresAt` ≤ deadline) and must not have expired, and the
  single-use challenge still prevents replay.
- Proofs signed before the earlier deadline fix carry their own 5-minute `expiresAt`. They
  still need a fresh request unless they were already verified (those are re-checked as of their
  verification time).
- Verified: shared build; 104 shared (new test fails with the old limit), 29 ssi and 542 API
  tests. The API must be restarted to load the rebuilt shared package.

## 2026-11-27 - Company identity evidence pages: card layout

- The Evidence Exchange company identity detail page uses the same cards as ingredient evidence.
  - Summary card: company, role and "Company identity evidence · <context>", with the status
    badge and refresh.
  - "Request summary" side column: Requested by ⇄ Evidence from with wallets, request for,
    deadline and verification date, purpose, and the requested information marked Required or
    Optional.
- `SharedClaims` is now the "Shared company information" card, everywhere it is used, including
  the custody and delivery panels. It shows business fields in pairs, then "Digital identity
  information" (wallet, DID, application reference, company ID) as boxed identifiers with copy
  and expand.
- Verified: web typecheck, 442 web tests (two assertions updated for the renamed sections).
  Not checked visually.

## 2026-11-27 - Fix: verified company proof reported "expired" before the request deadline

- After a proof was verified, the custody verify/link step (`orderIdentityAttestation`, which
  calls `verifyCompanyIdentityProof`) re-checked the presentation as of the current time.
  Proofs shared before the deadline fix carry a 5-minute lifetime, so this failed once those 5
  minutes passed, even though the requester's deadline had not.
- An already verified proof is now re-checked as of its recorded verification time while the
  request deadline has not passed (`recordedVerificationTime`). The recorded verification time
  is not overwritten. The company's current on-chain authorization is still checked live, and
  verifying for the first time still uses the current time.
- Verified: 542 API tests. The new regression test fails without the fix.

## 2026-11-27 - Ingredient evidence pages: card layout

- Layout stays the same: details in the main column, request summary in the side column.
- Main column:
  - a summary card with the ingredient, Supplier and role, status and verification badges, and
    the current outcome with its actions;
  - a "Shared ingredient information" card with a field count. Business fields come first;
    identifiers (Supplier wallet, DID, batch ID, credential ID) follow as boxed values with copy
    and expand.
- Side column ("Request summary"):
  - Requested by ⇄ Evidence from;
  - request for, deadline and dates as label/value pairs;
  - purpose;
  - requested information, each field marked with its state.
- Shared pieces:
  - in `orders/EvidenceIdentity.tsx`: `EvidenceSummaryCard`, `EvidenceOutcome`, `EvidenceCard`,
    `FieldPairs`, `IdentifierFields`, `EvidenceParties`, `RequestSummary`;
  - `production-flow/IngredientEvidenceReview.tsx`, used by the Manufacturer and Retailer pages;
  - `TechnicalIdentifier` now uses copy and expand icons and has a boxed style.
- The review API adds `purpose`.
- Verified: web typecheck, 442 web tests. Not checked visually (browser tools unavailable).

## 2026-11-27 - Ingredient evidence: identity, shared fields and verification layout

- New shared components:
  - `TechnicalIdentifier` (`shared/ui`): shortened monospace value, "Show full" toggle, copies
    the full original value. `TechnicalDetails` now uses it everywhere.
  - In `orders/EvidenceIdentity.tsx`:
    - `IdentityProfile`: name and role first, avatar, wallet as an identifier.
    - `RequestedFields` and `ingredientRequestedRows`: requested fields marked Shared, Missing
      (required) or Not shared.
    - `verificationBadge`.
    - `EvidenceDates`: request deadline, shared proof validity, credential expiry and
      verification date labelled separately. The time left shows only while the request is open.
    - `IngredientReviewAside`.
- Manufacturer and Retailer ingredient evidence review:
  - The side column now has Parties, Request, Verification and Dates sections.
  - The main column shows a requested-versus-shared field list above "Shared information".
  - The verification badge reads "Verified" only after a passed result; otherwise it reads
    "Not verified yet" (was "Unverified" / "Verification passed").
- Supplier share page: the side column shows Parties (requester profile with wallet and identity
  status, and you as the evidence provider), Request and Dates.
- The API review response adds `dueAt`, `requestedClaims` and `requiredClaims` (the
  requester's own request), so the requester can compare requested and shared fields. No
  verification, disclosure or authorization logic changed.
- (Identity/evidence page rules were briefly added to the UI skill, then removed at the user's request.)
- Verified: web and API typecheck; 442 web and 541 API tests (new component tests included).
  Not checked visually: the browser tools did not connect this session.

## 2026-11-27 - Fix: shared evidence "expired" after 5 minutes despite a later deadline

- Every company and ingredient proof was capped at 5 minutes: the API set each proof's
  lifetime to `min(deadline, now + 300)`, and the SD-JWT verifiers rejected holder signatures
  older than 300 s. Verifying a shared proof more than 5 minutes later failed with "The company
  presentation has expired", even though the request deadline had not passed.
- Proof lifetime is now the requester's deadline, capped by the credential's expiry. When a
  request deadline is known, the verifiers bound the holder signature by that deadline and the
  single-use challenge instead of a fixed 300 s. The 300 s limit remains only when no deadline
  is supplied, and for the one-off MetaMask wallet-binding step.
- Proofs that were already issued keep their original 5-minute expiry, so those requests still
  need a fresh request.
- Verified: ssi build; 29 ssi and 541 API tests, including a new test that verifies a company
  proof 6 minutes after it was shared. Not tested live.

## 2026-11-27 - Holders choose every shared field; "Required" is a label

- Ingredient and company evidence: the holder can untick any requested field, including ones
  marked Required. Required fields start ticked. A warning says what is being withheld and that
  the requester may reject the response. Sharing still works.
- Fields that tie the proof to the holder stay mandatory: company name, role, wallet and DID for
  company proofs, and the ingredient batch identity claims. Signatures, holder and wallet
  binding, the registration number/country pair, complete lab-document context, unrequested-claim
  checks and on-chain credential status are still enforced.
- If the signed credential does not contain a required field at all, sharing is still blocked
  (`REQUIRED_IDENTITY_CLAIM_MISSING`); a replacement credential is needed.
- The API verifies with only the binding claims enforced and reports the gaps instead of
  rejecting with `EVIDENCE_POLICY_NOT_SATISFIED`. Ingredient review returns `unmetRequirements`,
  computed from the disclosures at review time, so records recovered from chain references
  also show it. Company verify and status return `missingClaims`.
- Requesters see an amber "Incomplete" notice next to the shared values and decide whether to
  accept or reject. Cryptographic verification remains separate from that business decision.
- Unmet-requirement messages now use field labels ("Country of origin is required.").
- No contract, schema or credential-format change; existing records stay readable.
- Verified: shared/ssi/API/web typecheck; 102 shared, 29 ssi, 540 API and 439 web tests,
  including new tests for withholding a required field. Not tested live in the browser.

## 2026-11-27 - Fix: verified company evidence failed to load once its presentation expired

- `getCompanyIdentityProofStatus` re-checks the stored presentation to show the disclosed
  claims to the verifier. It used the current time, so after the presentation's short lifetime
  passed, an already-verified request failed with "The company presentation has expired".
- `verifyCompanyIdentityPresentation` takes an optional `verifiedAt` (seconds). The status call
  passes the server-recorded verification time, so the proof is re-checked as of when it was
  verified (historical verification). Signatures, holder/wallet/role bindings, disclosure rules
  and the source credential are still fully checked. Presenting and verifying still use the
  current time.
- Verified: API typecheck, 538 API tests (new test fails without the fix). Not re-tested live.

## 2026-11-27 - Fix: company evidence detail flickered through wrong next steps

- `DeliveryIdentityPanel` treated a not-yet-loaded status as "not requested", so the custody
  company-evidence detail showed a wrong next step and then changed as each request finished.
  It now shows a loading indicator until the real status arrives. The three sequential loading
  states (request list, custody offer, identity status) share one label, "Loading request…".
- Verified: web typecheck, 438 web tests. Not checked live (Chrome connection down).

## 2026-11-27 - Detail pages instead of modals; per-field request dropdowns

- Supplier My ingredients: "View details" (or clicking a card) opens a details page in place of
  the list, with "< My ingredients". The open batch is tracked by ID, so the page stays open and
  current after editing the listing or uploading an image. Edit listing and the archive
  confirmation remain modals.
- Catalogue items (Retailer Browse products, Manufacturer Supplier ingredients): details are a
  page with "< Back to catalogue". "Request evidence or information" and "Request quantity" are
  always-visible buttons that open their form in a modal ("Cancel" returns to the page). The
  card's "Request quantity" opens the page with the quantity modal.
- Shared `EvidenceClaimSelector` (company identity requests and evidence request forms): each
  field has one dropdown (Not requested / Optional / Required) instead of a checkbox plus
  Optional / Required buttons. Optional rows get a subtle teal border, Required rows a stronger
  one. Request semantics are unchanged.
- Verified: web typecheck, 438 web tests (tests updated for pages and dropdowns). Not checked live
  (Chrome connection down).

## 2026-11-27 - Shared entity picker; custody offer stock and warehouse selection

- `enforce-ui-consistency` skill gains section 10 "Entity selection and large datasets"
  ("Verify across screens" is now 11).
- New shared `EntityPicker` (`shared/ui`). Closed, it shows a selected summary card with
  "Change", or a "Choose…" button. The dialog has search over title, reference, ID and address,
  an optional filter and sorts, a match count, paged results, a selected state, unavailable
  records disabled with their reason, and Cancel / confirm. Search, filter and sort persist on
  reopen. It filters client-side only; no extra chain or IPFS requests.
- New custody offer form:
  - "Your stock" and "Distributor warehouse" use the picker. Stock shows the batch reference,
    available quantity, expiry and category; expired or empty batches are unselectable, with
    the reason shown. Warehouses show the Distributor and address and can be filtered by
    Distributor.
  - Changing stock clears the quantity, and the quantity field shows availability.
  - Pickup location stays a dropdown (a short list of own sites).
  - Server-side checks are unchanged.
- Follow-up:
  - Pickup location uses the same picker, showing each site's address and, for products, the
    available quantity there.
  - The picker's closed state matches other inputs (40 px, solid border) and no longer stretches
    to its row's height.
  - Offers table: Stage is a coloured badge from one shared status map (green received, teal
    arranged or handed off, amber waiting, red rejected or expired), also used on the offer
    detail. The whole row opens the offer, and the button reads "Take action" (primary) when the
    next step is the viewer's.
  - `EntityOption.media`: optional thumbnail. Stock options show the batch's catalogue image
    (lazy-loaded when visible; the category icon when no photo), in the list and in the
    selected summary.
- Verified: web typecheck, 438 web tests (new picker test; custody test uses the dialogs). Not
  checked live (Chrome connection down).

## 2026-11-27 - Signed batch details page redesign

- `IngredientBatchDetail` ("Signed details & certificates"): header with name, batch reference
  and status. The left column holds the signed facts: batch details (formatted quantities and
  dates), origin (country name, not code; private address marked "Private"), allergen
  declaration ("Unknown" as an amber tag) and certifications. Each certification is a card with
  scope and expiry tags, issuer and reference, and document rows with Preview and Download. The
  right column holds the editable listing, the privacy note and collapsed technical details. Raw
  field names ("originDetails", "No expiry stated: Yes") are gone; legacy records fall back to
  their stored text. Back link reads "My ingredients".
- Verified: web typecheck, 437 web tests (new page test). Not checked live (Chrome connection
  down this session).

## 2026-11-27 - Fix: registration form stayed locked after a refused attempt

- The ingredient registration form locked all fields as soon as Register was pressed and never
  unlocked. If the server refused (for example `WORKFLOW_CONFLICT`: the batch reference already
  has a registration with different details) or MetaMask was cancelled, nothing could be
  corrected.
- Now the form unlocks when the attempt sent no transaction (none submitted, none confirmed);
  after any transaction it stays locked as before, so nothing is registered twice.
- `WORKFLOW_CONFLICT` shows a plain message under the batch reference on step 1: use a different
  reference, or find the existing batch in My ingredients.
- Verified: web typecheck, 436 web tests (new conflict test; cancel/revert tests now expect an
  editable form).

## 2026-11-27 - Fix: ingredient registration always reported a stale read

- Cause: `MultiRpcProvider` pinned every `latest` eth_call to head minus
  `CHAIN_EVENT_CONFIRMATIONS` (2 on Sepolia), even outside the orders read context, where the
  pinned block could not be stored. Ingredient registration reads its workflow state straight
  after its own transaction, so it always saw the pre-transaction state and stopped with "This
  transaction already confirmed, but the blockchain read is behind".
- Fix: pin only for page loads. `timeOrderRead(operation, pinReads)` carries the flag and
  `pinsConfirmedReads()` checks it. Orders GET routes keep their consistent confirmed snapshot.
  Orders POST actions (image upload, order and custody actions) and all other routes read the real
  latest block. This also fixes the ingredient image upload right after registration, which
  failed with a 503 "order ledger is unavailable" because the owner check could not see the new
  batch yet.
- Verified: API typecheck, 537 API tests (new pinning test covering no context, page load and
  action). Not re-tested with a live MetaMask registration.

## 2026-11-27 - Clickable form steps

- Shared `StepProgress` takes optional `onSelect` / `disabled`; with them, each step is a button
  covering the whole step box. Without them (receipt flow, evidence wizard, product batch
  creation) it stays display-only.
- Ingredient registration: click a step to move. Earlier steps are always reachable. Later
  steps are reachable only if every step in between passes the same checks as Continue;
  otherwise the form stops at the first invalid step and shows its errors. Steps are locked while
  registering. Entered values are kept.
- Verified: web typecheck, 435 web tests (new step-navigation test); blocked forward jump checked
  live.

## 2026-11-27 - Data entry and complex form rules

- `enforce-ui-consistency` skill gains section 9 "Data entry and complex forms": layout,
  choosing components by data type, conditional fields, repeated sections, readability,
  workflow and constraints ("Verify across screens" is now section 10).
- `.workspace-form-grid` (shared) is back to two columns for related pairs and fills the form
  width (the user rejected a 1040 px cap); `.is-full` gives long inputs a full row. This
  replaces the four auto-columns from the previous entry. `.workspace-review-grid` keeps flexible columns.
- Shared components: new `RadioGroup` (`shared/ui`); `Textarea` accepts `error`, `hint` and
  `disabled`.
- Ingredient registration step 2: the allergen declaration is four visible choices instead of a
  dropdown (no default; still required), with "Allergen details" as a textarea directly beneath
  when Contains or May contain is chosen. The private source address is a full-width textarea
  with a "Private: …" hint. Certification summaries show an amber "Incomplete" tag (reason on
  hover), using the existing validator; this marks completion only, not verification.
- The country of origin picker was already searchable, so it is unchanged.
- Verified: web typecheck, 434 web tests (new: Incomplete tag); step 1 layout checked live.

## 2026-11-27 - Form, review and confirmation rules

- `enforce-ui-consistency` skill gains section 8 "Forms, review and confirmation pages": layout,
  components, review, actions, rules and validation ("Verify across screens" is now section 9).
- Shared `.workspace-form-grid` / `.workspace-review-grid` (`styles.css`) use fluid columns, at
  least 280 px and at most four, so fields no longer stretch across wide pages. Modals and narrow
  screens keep two columns; phones keep one.
- Ingredient registration review step:
  - The required sections (batch, origin and allergens, certifications) come before the optional
    listing details.
  - "Edit …" from the review returns to the review ("Save and return to review").
  - An unknown allergen declaration shows as an amber "Unknown" tag.
  - The price field says that currency and basis become required.
  - Review values are bolder than labels.
  - A visible "Before you register" summary (what is registered, what cannot change later, up to
    two MetaMask confirmations, certifications stay unverified) replaces the collapsed "What
    registration records" note.
  - The action bar is sticky.
- Verified: web typecheck, 433 web tests; step 1 layout checked live. The review step was not
  checked live (date entry through browser automation did not work).

## 2026-11-27 - Ingredient registration form clean-up

- Removed "Resume a registration" (the saved-draft list) from the first screen, with its
  restore code and the unused `getIngredientDrafts` client call. The API `/workflows` route is
  unchanged. The in-form retry after a failed or unconfirmed transaction stays, renamed "Retry
  registration"; it still checks the chain first so nothing is registered twice.
- Shorter status text: only "Preparing registration…", the MetaMask confirmation prompt,
  "Waiting for blockchain confirmation…", "Confirmed. Checking the result…", and the
  sent-but-unconfirmed warning. Removed the duplicate "entries are retained" paragraph. Busy
  button reads "Registering…".
- After a confirmed registration the page returns to My ingredients, shows "Ingredient batch
  registered." and opens the new batch's details (`opened` URL parameter). If the optional image
  upload failed, it stays so the message can be read.
- Certifications: ticking "No expiry stated" hides the expiry date field. Each certification
  card was redesigned:
  - Header: name with scope, document count and expiry tags, plus an "Edit" / "Done" hint.
  - Fields: two-column grid; expiry date and the checkbox share one cell; the scope note sits
    under the scope field.
  - Documents: "Supporting documents" panel with an "Add documents" button instead of the
    browser file input, and one compact row per file (icon, name, size and state, Preview /
    Download / Remove).
  - "Remove certification" moved to the footer with an icon.
- Page heading "Register ingredient batch" with a one-line subtitle; the step name is no longer
  repeated under the step indicator (kept for screen readers).
- Verified: web typecheck, 433 web tests (new tests for completion hand-off and hidden expiry);
  first screen and step 1 checked live. A full live registration was not run (needs MetaMask).

## 2026-11-27 - Navigation and tab rules

- `enforce-ui-consistency` skill gains section 7 "Navigation and tab design": which control for
  which job, states, placement, keyboard, small screens, and reusing the shared component.
- Shared `StatusTabs` has two variants. `tabs` is underline tabs for related pages or sections
  (ARIA tabs, roving tab index, arrow / Home / End move focus, Enter or Space activates, optional
  icon). `chips` (the default) is filter chips as toggle buttons (`aria-pressed`, not tabs). The
  filled teal "connected" style is removed.
- Merged sidebar sections and the Evidence Exchange Company / Ingredient tabs use underline tabs.
  The Evidence Exchange tabs now sit on their own row under the heading. Delivery, request,
  shipment and both audit-report status filters use chips.
- Verified: web typecheck, 432 web tests (new keyboard test); Evidence Exchange and Custody
  checked live as Supplier. Other roles' tab rows not checked live.

## 2026-11-27 - My ingredients refinements

- Supplier "My ingredients": title matches the menu, list and grid views are paginated with the
  shared pagination bar (`usePagination` / `PaginationBar`, split out of `PaginatedTable`; tables
  behave as before), quantities show thousands separators, "View details" is a secondary button
  so "Register ingredient batch" is the only primary action, and the duplicate "Show archived"
  checkbox is gone (Status → Archived; the default reads "All except archived").
- Removed the per-row "Show more" panel: each row has only "View details". The details window
  now holds everything the panel had (category, origin, production date, registered quantity,
  description, Supplier stock summary, Edit listing / Archive / Restore), with the two text links
  turned into buttons, a muted note instead of the large info alert, "Choose image" / "Upload
  image" buttons instead of the browser file input, and Distributor custody as a small list.
  The row's "Expires" shows the "Expires in N days" warning.
- Inventory cards (My ingredients, custody inventory, product batches) open their details when
  clicked anywhere outside a control (`openCardOnClick`), with a hover border; a lone "View
  details" button fills its column.
- Pages fill the workspace width: removed the centered max-width caps on Register ingredient
  batch, Create product batch, admin company detail, Receive ingredient, Receive shipment and
  Product trace, and the inventory grid view now uses fluid columns instead of fixed 380 px ones.
- `SupplierStockSummary` (also used on Incoming orders) shows amounts with thousands separators,
  labelled values and a shorter muted note.
- Verified: web typecheck, 430 web tests; page and details window checked live as Supplier (3
  batches, so multi-page paging not exercised live).

## 2026-11-27 - Simpler workspace navigation

- Sidebar groups are the same for every company role: Home, Products, Orders, Logistics,
  Evidence & tracing, Company (admin unchanged).
- Pairs of pages are one sidebar entry with tabs (`workspaceSection` in `workspace-navigation.ts`,
  tabs rendered by `WorkspaceLayout`): Supplier Custody (stock / send); Manufacturer Orders
  (buying / selling), Shipments (incoming / outgoing), Custody; Distributor Deliveries and
  Warehouse stock (ingredients / products); Retailer Deliveries (incoming / received) and Trace a
  product (search / scan QR). Visible items: Supplier 11→10, Manufacturer 14→11, Distributor
  12→10, Retailer 11→9.
- Renamed: Audit history/reports → Activity log, My company identity → Company identity, Company
  profile & locations → Profile & locations; page titles match. All existing URLs keep working.
- Docs: removed the "Presentation signing settings" instructions; legacy key recovery now points
  to the "Manage legacy presentation keys" link.
- Verified: web typecheck, 430 web tests; Supplier menu and Custody tabs checked live. Other
  roles not checked live.

## 2026-11-27 - Company identity page tidy-up

- "My company identity": sentence-case actions (Refresh, Download summary, Verify credential),
  "Registry status" and "Signature check" cards with readable labels, the shared
  `TechnicalDetails`, and the disclaimer as a muted note instead of a large alert.
- Removed the "Presentation signing settings" button (`CompanyWalletSigning`): the first company
  presentation already registers the wallet attestation. The `/company-wallet-binding/prepare`
  API route is unchanged.
- "Legacy Ed25519 presentation keys" is hidden unless opened through the "Manage legacy
  presentation keys" links, so older key-bound credentials can still be restored.
- Company logo settings: one row with the avatar, company name, role and logo state, and
  "Choose image" / "Upload logo" buttons instead of the browser's file input; no card nested in
  the collapsible section. Upload behavior is unchanged.
- Verified: web typecheck, 429 web tests; page, logo panel and legacy-key link checked live as
  Supplier.

## 2026-11-27 - Consistent ingredient evidence lists and navigation

- Every Evidence Exchange list (company, Supplier, Manufacturer, Retailer ingredient) uses one
  status filter (All / Needs your action / Open / Closed) and one deadline cell ("Due in 5 h",
  "Overdue", "Closed"); the unexplained amber deadline is gone. Lists show newest first, as do
  custody offers.
- Fixed: an opened Supplier ingredient request stayed on screen after clicking the "Ingredient
  evidence" tab. The open request is now in the URL (`requestId`), and the tab remounts the
  Manufacturer/Retailer lists so their open review closes too.
- Supplier request detail shows its real status; a closed request explains why and hides the
  response actions. Every evidence detail, open or closed, keeps its request summary in the right
  column (closed requests no longer move it below). Evidence detail pages use the shared
  `BackNavigation` (top-left "‹" link) like other detail pages, replacing their breadcrumbs.
  Shared ingredient values show as a label/value grid with files on one line.
- Verified: web typecheck, 429 web tests; Supplier list, closed and open details and the tab
  back-navigation checked live. Manufacturer/Retailer lists not checked live.

## 2026-11-27 - Readable hierarchy on evidence detail screens

- `enforce-ui-consistency` skill gains a "Visual hierarchy, readability and information
  presentation" section (type scale, status placement, grouping, layout, actions, checklist).
- New type-scale tokens on `.workspace-ui` (`--text-meta` 12 → `--text-title` 22); evidence styles
  use them: labels 13px, values 15px semibold, body 14px, section headings 16px.
- Company and ingredient evidence details (Supplier respond, Manufacturer and Retailer review) use
  a shared `EvidenceDetailLayout`: the task in the main column and a titled "Request summary" /
  "Proof details" side column on wide screens, one column on narrow screens. A closed request
  shows why no action is possible first, then its summary full width; the deadline date is no
  longer repeated.
- Verified: web typecheck, 428 web tests; closed company request and open ingredient request
  checked live as Supplier. Manufacturer/Retailer review screens not checked live.

## 2026-11-27 - Ingredient evidence pages redesigned (Supplier, Manufacturer, Retailer)

- Lists now match the company evidence table: who, which ingredient (name + batch reference instead
  of on-chain IDs), deadline, one status badge and one action, paginated, with requests that need
  the viewer sorted first. The duplicate page header, second Refresh, explanation paragraphs and
  per-row technical details were removed. The Ingredient evidence tab shows the real request
  count (was hard-coded 1/0).
- Detail pages share the company evidence layout: breadcrumb, a title that says who asks about
  what, a Request details card (requester, wallet, ingredient, deadline, requester identity status,
  purpose, requested fields), one Next step box, and explanations collapsed under "How this
  works". Supplier respond: decline reason appears only after "Decline…"; buttons are "Review
  values to share" and "Sign and share". Manufacturer/Retailer review: Verify, Accept (or
  "Evidence satisfactory" for Retailers) and Reject… in one place; the Retailer request form opens
  from "New evidence request".
- One shared ingredient evidence status map (`ingredientEvidenceStatus` in
  `features/orders/EvidenceParts.tsx`) replaces three inline arrays; concurrent
  `listEvidenceRequests` calls share one in-flight request.
- Verified: web typecheck, 428 web tests; Supplier list and respond page checked live. Manufacturer
  and Retailer pages not yet checked live; "Review values to share" was not clicked live.

## 2026-11-27 - Stakeholder overviews show only actionable information

- Supplier, Manufacturer, Distributor and Retailer overviews share one layout: four clickable
  counts, a paginated "Needs your action" table (task, item, counterparty, due, status, one
  action) gathered from orders, custody offers, ingredient evidence and company identity
  requests, sorted by deadline, and one role snapshot table (ingredient stock with expiry,
  product batches, recent custody offers, or recent orders). Image placeholders and technical
  IDs were removed from overviews. Each source loads on its own, so a slow source never blocks
  the others.
- New: orders awaiting approval and custody offers waiting on the viewer now appear on the
  overview (the previous overview read only the operational chain summary).
- Shared code: `features/workspaces/shared/overview-data.ts` (task builders, one custody-offer
  status map) and `shared/stakeholder-overview.css`.
- Verified: web typecheck, 428 web tests; Supplier overview checked live at desktop and phone
  width. Manufacturer, Distributor and Retailer not yet checked live.

## 2026-11-26 - Evidence Exchange redesign

- List: one control bar (category, Received/Sent, status filter, search) and one compact row per
  request (company, evidence type, single status badge, deadline, Respond/Verify only when the
  viewer can act). Requests needing action are grouped on top; technical IDs left the list.
- Detail: one layout for every request type — correct breadcrumb (Received/Sent), a title that
  says who asks whom, a one-line summary, one "Next step" box with the action, one field list
  (required fields locked, optional toggles, "X of Y fields will be shared"), shared claims shown
  directly, and all explanations collapsed under "How this works". Raw statuses and IDs stay in
  Technical details. Order/ingredient/shared proofs use the same field list instead of raw
  checkboxes. A requester can now verify a shared delivery proof from the panel.
- Shared pieces in `apps/web/src/features/orders/EvidenceParts.tsx` and `evidence-exchange.css`;
  85 unused evidence CSS rules removed from `workspace.css`.
- Verified: web typecheck, production build, 427 web tests; list and closed-request detail
  checked live as Supplier. Active request states (respond/sign, verify) not yet seen live.

## 2026-11-26 - Orders state reads batched (performance step 1)

- `OrdersService.buildState` no longer awaits contract reads one at a time. The orders,
  focused-orders, registered-batches, listing-batches, supplier stock-orders, custody-transfer and
  shipment loops now issue their reads concurrently, so Multicall3 groups them into few RPC calls;
  results are still assembled in event order. Policy flags are read together.
- Benchmark ("Orders list performance workload", 40 orders / 20 batches, 100 ms simulated RPC
  latency): 18.6 s → 1.1 s, same 208 contract reads. Transfer and shipment loops are not in that
  workload, so their gain is untested until the live pages are re-measured.
- Verified: API typecheck, 523 API tests pass.

## 2026-11-26 - Local read model for order pages (performance step 3)

- Order-page reads go through `ReadModelGateway`: public contract view results are cached in
  memory and in `<data dir>/read-model/orders.json`; a newly confirmed event re-reads only the
  records it names (see docs/ORDERS_LOADING_PERFORMANCE.md). Actions and checks stay live.
- Benchmark (100 ms latency): warm page load 1.1 s → 0.44 s with 0 contract reads.
- Verified: API typecheck, 528 API tests (5 new read-model tests). Not yet measured on live Sepolia.

## 2026-11-26 - One shared event scan and a short authorization cache

- Event indexes on one provider now advance together: one multi-address `eth_getLogs`, one
  checkpoint check and one head lookup (cached `CHAIN_EVENT_HEAD_CACHE_MS`, default 3 s) per new
  block instead of about 4 requests per contract. Saved index files keep their format; a restored
  index is still checkpoint-verified once; ranges rejected for too many results are halved.
  Live (Distributor, Sepolia): Shipments first load 16.0 s → 3.5 s, Overview 16.5 s → 6.2 s, full
  orders state 13 s → 6 s.
- Sign-in authorization: an AUTHORIZED on-chain result may be reused for `AUTH_STATUS_CACHE_MS`
  (default 15 s, max 60 s) by an allow-list of read-only page-list GETs only (`/api/auth/session`,
  `/api/orders` and its information-requests, custody-offers, branding/me, profile). Every other
  request — all writes, transaction preparation, credential issuance, decrypted evidence and
  documents — checks the chain live. Sign-in is always live; sign-out forgets the wallet; an older
  read can never overwrite a newer revocation. Trust-boundary review found a credential-issuing
  GET in the first version; fixed by the fail-closed allow-list.
- Verified: API typecheck, 536 API tests. Authorization-cache timings not yet measured live.

## 2026-11-26 - Custody flow fixes from live Supplier → Distributor test

- Custody evidence gate (accept/schedule/handoff) now uses the recorded company-proof outcome
  (registry status in shared mode) instead of re-verifying the 5-minute presentation, which made
  every step more than 5 minutes after verification fail. Evidence Exchange rows no longer turn
  "Unavailable" after 5 minutes for the same reason. Regression test in custody-offers.test.ts.
- Custody offer pages: one name ("Custody offer") across list, detail, back link and buttons;
  next-action text addressed to the viewer (instruction on their turn, waiting message otherwise);
  expired/rejected offers keep the steps they reached; all create-form fields marked required;
  offer expiry limited to before the batch expiry, with a hint.
- Warehouse arrivals: no company-evidence links (evidence is handled on the custody offer);
  origin and route show the offer's location names instead of location hashes; vehicle form
  hidden after receipt. Pages reload again 30 s after a confirmed transaction because chain
  events count only after the confirmation window.
- Event reads: one shared paged scan per contract plus an on-disk index (approved A+B);
  live Supplier ingredients 22.5 s/failing → 11.4 s cold, 5.2 s warm; 0 rate-limit errors.
- Validation: web typecheck + 427/427 tests, API typecheck + 523/523 tests. Distributor pages
  verified in a live browser; Supplier form changes covered by tests, not yet seen live.

## 2026-11-25 - Workspace consistency pass (all roles, theme colors unchanged)

- Crawled all 55 workspace pages across the five roles in a local test browser (session response
  stubbed in the browser only; no app or API change) and checked title placement, type scale,
  contrast, tap targets and overflow.
- Overviews (all roles): page title now comes first, then quick actions, then load errors. Quick
  actions moved from `WorkspaceLayout` into the overview pages.
- Inventory, shipment and arrival pages: a failed first load now shows the error with a Try again
  button (`LoadFailed`) instead of a bare message.
- Toasts: a message already on screen is not stacked again (inline alerts re-announce on reload).
- Copy: sentence-case titles ("My company identity", "On-chain audit report", "Registry audit
  report", permission tabs); Supplier incoming orders titled "Incoming ingredient orders".
- Type: workspace 11 px text raised to 12 px and 10 px to 11 px across 32 files (extra-small badge
  unchanged).
- Admin role permissions: Distributor/Retailer role colours blend with the theme text colour (5.0:1
  dark theme, readable in light); fixed invalid `var(--c-teal)60` hex-alpha strings that hid the
  selected-role highlight; error alert moved under the title; empty permission list explained.
- Validation: web typecheck and 427/427 tests passed. Not verified with live data or a real wallet.

## 2026-11-25 - UI readability and accessibility refinement (theme colors unchanged)

- Audited login, registration and product trace in Chrome at 1440 px and 500 px with a WCAG AA
  contrast / tap-target / overflow script. Login had text at 2.0:1 contrast and 8.8-10 px labels.
- Public pages: five off-token dim colors now use the existing `--color-text-muted` token; micro
  labels raised to >= 0.7rem, field labels to 0.75rem; footer and security links have 32 px targets.
  Registration country label now uses the shared field label; step labels no longer draw masking
  boxes (connector is a flex item).
- Workspaces: text inputs/selects/textareas regained a visible keyboard focus ring (`outline-none`
  overrode the global focus style) plus a teal focus border. Buttons get consistent minimum heights
  (28/32/38/44 px); badges, table headers, field hints and nine card labels have a 12 px minimum.
- Result: zero contrast, tap-target or overflow findings on the three public pages. Workspace screens
  were not rendered (they require a MetaMask SIWE session). Web typecheck and 427/427 tests passed.

## 2026-11-25 - Catalogue-only Orders scope

- User reported the unscoped `GET /api/orders` taking 40+ s live (2.4 kB response). Thirteen pages
  still called it; five only use catalogue display fields.
- Added `scope=catalogue` (snapshot-cached like other focused scopes): skips OrderRequested,
  location, shipment and transfer events, logistics, listing eligibility, product inventory,
  ingredient links and the full directory. Distributors keep the full build (visibility is
  order-derived). Switched the three role overviews, Retailer evidence requests and product history.
- Mock 40-order / 20-batch workload: cold 2,675 -> 166 ms, reads 205 -> 44, event queries 9 -> 3;
  repeat 2,595 -> 4 ms with 0 reads; identical catalogue rows. Live Sepolia timing not re-measured.
- Validation: API typecheck + 518/518 tests, web typecheck + 427/427 tests passed. New tests assert
  identical catalogue rows, skipped order/shipment/transfer reads, repeat cache and 403 recheck.
- Remaining full-state callers: Product batches/create/detail (need locations), Receive pages,
  custody offers and information-request pages (need orders).

## 2026-11-25 - Route-level code splitting for public pages

- Measured the production build: the entry chunk was 1,090 kB (288 kB gzip) and every first visit
  loaded 424 kB gzip of JS. Sourcemap analysis showed the registration-only phone input stack
  (libphonenumber-js, country-flag-icons, react-phone-number-input) and the QR scanner/camera code
  were bundled into or preloaded by the login page.
- `App.tsx` now lazy-loads `/register-company`, `/trace/product` and `/receive/transfer` like the
  existing workspace and receive routes. Login remains eager.
- Same `vite build`, gzip of `index.html` entry + modulepreloads: JS 424.0 -> 261.5 kB (-38%),
  CSS 19.3 -> 15.1 kB. The remainder is react-dom, react-router and the login's ethers subset.
- Validation: web typecheck passed; web suite 427/427 passed. No browser/Lighthouse timing claimed.

## 2026-11-24 - Parallelized OrderSummary reads

- Restructured OrderSummaryReader.read() (apps/api/src/modules/orders/order-summaries.ts) from per-order sequential
  processing into four parallel phases: Phase 1 fetches every order's getOrder in parallel; Phase 2 fetches all
  dependent reads (requestDecision, approvedReceivedQuantity, delivery.get, productDelivery.get, custodyOrders)
  for every order in parallel; Phase 3 applies the authorization filter; Phase 4 fetches every item's getItem
  in parallel, deduplicated by itemId. This collapses roughly ceil(N/4) x 7 sequential RPC rounds per order
  down to about 4 sequential rounds total regardless of order count, leveraging the existing Multicall3
  aggregate3 transport batching (RPC_MULTICALL_ENABLED) within each phase.
- API typecheck passed across all workspaces (shared, ssi, api, web, contracts).
- Validation: Orders-related API tests should be re-run against this change; no live Sepolia/RPC timing claimed yet.

## 2026-11-24 - Method-aware multi-RPC reads

- Extended the shared API transport with sequential `primary -> secondary -> emergency` ordinary-read
  failover and dedicated `logs-primary -> logs-fallback` routing. Existing single `CHAIN_RPC_URL` and
  local Hardhat configurations remain supported. MetaMask writes are never retried or fanned out.
- Added safe-labelled process-local endpoint health, cooldown circuits, one recovery probe, chain/head
  validation, stale-head rejection, bounded fallback, per-endpoint metrics and `/api/health` diagnostics.
  Provider URLs and keys are not returned or logged.
- Kept JSON-RPC batching, in-flight deduplication, partial retry, Multicall3, priority scheduling,
  incremental event indexes and scoped display snapshots. Fallback log reads split exact ranges into
  the configured smaller page size and deterministically deduplicate results.
- Orders API reads pin related latest `eth_call` operations to one confirmed block in request context;
  fallback endpoints must have reached that block. Orders deployment verification now shares one
  cached promise and clears it after failure for a later retry.
- Added the documented backend endpoint, event-page, cooldown and timeout variables. No contract,
  ABI, credential, chain data, database or public deployment changed.
- Validation: API suite 516/516 passed, web suite 421/421 passed, blockchain suite 119/119 passed,
  Orders suite 187/187 passed and authentication suite 20/20 passed. API/web typechecks and production
  builds passed. The deterministic mock Orders workload remained 40 orders / 20 batches: 2,653 ms cold
  and 2,532 ms repeat, 205 contract reads, 9 event queries and 0 IPFS downloads per uncached request.
  The configured single Sepolia endpoint passed the final read-only startup check with 9 transports,
  0 retries and 0 failovers. No multi-provider Sepolia credentials were configured, so no live failover
  timing or sub-second claim was made; the provider mock verifies a 20-read batch in one transport and
  primary-to-secondary failover.

## 2026-11-23 - Cross-site production SIWE sessions

- Production SIWE cookies now use `SameSite=None; Secure` for separate cross-site frontend/API
  origins such as Render service domains; local and test cookies remain `SameSite=Lax`.
- Existing exact-origin CORS and state-changing request Origin checks remain in place.
- The focused authentication suite passed (20 tests), and the API typecheck passed.

## 2026-11-23 - Focused shipment/inventory reads and background display refresh

- Shipment lists now use a focused scope: relevant batches only, without unrelated product inventory,
  ingredient links, private order/decision documents, evidence or eager company-logo downloads.
  Shipment/delivery details and transfer composition retain their existing full action context.
- Added company-scoped custody-inventory reads without orders/listings/road-shipment histories.
  Preserve balances/units and filter Supplier ownership, Manufacturer product ownership and
  Distributor custody on the server. Company-proof inboxes defer legacy Orders context until detail.
- Extended five-second display snapshots with bounded stale-while-refresh behavior (maximum two
  minutes), deduplicated cold/background reads, failure backoff, explicit fresh refresh and write
  invalidation. Show last-update/refresh state and poll pending refreshes without overlap. Keep
  fresh authorization/deployment checks before snapshots and current preflight for all writes.
- All caches are bounded process memory; no database, persistent snapshot, environment change or
  redeployment. Existing incremental event indexes and reorg checkpoints remain in use on refresh.
- Local mock workload: full workspace 2,649 / 2,652 ms vs summary 414 / 6 ms cold/repeat; getter counts
  205 vs 103 / 0. The existing cold-summary optimization is retained; the new behavior serves stale
  display rows immediately while refresh runs. Empty custody reduced 11 getter / 11 event queries
  to 1 / 0, then 0 / 0 repeat. Not a live Sepolia/IPFS/browser benchmark. Cold restart and existing
  full detail/legacy callers remain slower; no startup prewarming or persistent read model added.
- Validation: full API suite 501 tests passed; Orders frontend suite 117 tests passed; API and web
  builds/type checks passed. Running API health returned 200. Existing frontend bundle-size and
  dependency directive warnings remain. No authenticated live Sepolia/Pinata timing was claimed.

## 2026-11-23 - Multicall alternative to serialized RPC reads

- Tested the official existing Sepolia Multicall3 deployment with six actual TraceChain getters in one
  read-only RPC: all six passed in 282 ms. Checked its runtime code and pinned its hash in the adapter.
- Added optional `RPC_MULTICALL_ENABLED=true` aggregation for an explicit list of caller-independent
  getters on configured TraceChain contracts and their discovered delivery children. Collects reads
  for 15 ms, caps groups at 32 and preserves each result/revert. Unknown selectors/targets, callers,
  state overrides, non-latest reads and writes retain their individual paths. No result/permission cache.
- Runtime mismatch uses ordinary reads; network failure remains an error rather than fabricated
  authorization. Existing read retry limits apply to aggregate RPCs; no fallback storm of individual
  reads after a transport failure. Parallelized independent authorization/wiring reads to enable grouping.
- Integrated live read-only Supplier pipeline with two transports / 200 ms ordinary pacing: current
  authorization 2,358 ms; ingredient chain checks 5,488 ms (one batch); operations 7,184 ms first /
  959 ms repeat. Five aggregate batches covered eleven logical getters; the full probe recorded zero
  rate limits/retries. First operations reused ingredient event discovery from the preceding check;
  these are public gateway timings, not a fresh authenticated browser/IPFS benchmark.
- Enabled the tested flag/pacing in the ignored environment after saving its previous contents.
  Kept log pacing at 1,200 ms. No deployment, database, dependency, wallet key or credential change.
- Full API suite passed (496 tests), including code-pin fallback, fresh results, partial reverts,
  simulation/write exclusions and transport errors. API build passed. Source and deployment reference:
  https://github.com/mds1/multicall3 and its deployments.json / src/Multicall3.sol.
- Identified the existing tsx API watcher and triggered a content-preserving source timestamp reload
  after enabling the flag. Confirmed its listener process changed and API health returned 200.

## 2026-11-23 - Live operations 503 investigation and RPC pacing

- Reproduced the live Supplier read sequence: 24 logical reads triggered 27 rate-limit events and
  exceeded a 45-second deadline. Individual spaced Infura chain/head/call and log-range requests
  succeeded; range alone was not rejected in those checks. A single-threaded paced probe completed
  Supplier operations twice: 11,362 ms cold and 10,579 ms repeat, with one ingredient and no product,
  custody-transfer or evidence records. It still recorded 8 rate-limit events across the full probe.
- Supplier operational views now omit product and product-custody scans, using the current role
  supplied by authorization. Default/other-role and administrator histories remain unchanged.
- Added separate pacing after expensive log queries. After preserving the ignored environment,
  set active RPC concurrency/bulk concurrency to 1, ordinary spacing to 500 ms and log spacing to
  1,200 ms. No addresses, keys, chain or contract deployment changed. This trades burst rate for
  fewer rejected requests; it does not establish a fast full authenticated page load.
- Nested HTTP/RPC rate-limit errors now retain the readable BLOCKCHAIN_RATE_LIMITED classification.
  Added regression tests for role-specific scans, log spacing and nested 429 handling. API build and
  full API suite (491 tests) passed; no authorization or available-stock cache added.
- Infura's official rate-limit documentation confirms throughput/account limits apply separately
  from daily quotas. Remaining provider rejections require checking project usage, shared traffic
  and throughput configuration: https://docs.infura.io/how-to/avoid-rate-limiting/ .

## 2026-11-23 - Follow-up inventory and authorization loading fixes

- Investigated the user's real inventory (24-39 s), operations (13.6 s), ingredient-list (12-24 s)
  and complete Orders (~72 s) timings. These were different paths from the summary-list benchmark.
- Removed display-name/IPFS enrichment from protected Orders, operations and ingredient session checks.
  They still resolve current on-chain authorization every time; login/session presentation retains
  company identity enrichment. Added regression coverage for stalled profile retrieval and subsequent
  suspension denial, without caching any authorization grant.
- Scoped directory single/multi-wallet lookups to their requested wallets and filtered application
  profiles before retrieval. A single lookup with already-checked authorization now makes no unrelated
  wallet authorization calls. Empty directory requests return immediately.
- Reuse small immutable encrypted IPFS envelopes for 30 seconds, bounded to 64 entries (~32 MB).
  Keep large files in-flight-only; clone returned envelopes and evict failed fetches. Authorization,
  decryption and integrity checks remain per access. Existing credential retrieval test confirms
  two authorized reads use one download; expiry/tampering and wrong-key tests still pass.
- Parallelized independent Orders deployment wiring probes; changed Supplier batch detail to the
  supplier-inventory scope and deduplicated concurrent ingredient-list calls per wallet-session scope.
- Live read-only RPC samples: eth_chainId 902 ms and eth_blockNumber 301 ms, both HTTP 200.
  Full authenticated endpoint timings after this fix remain unmeasured; no live speedup is claimed.
- Validation: full API suite 488 passed; 78 Supplier/auth frontend tests passed; API/web builds and
  frontend typecheck passed. No database, contract, deployment, environment or key changes.

## 2026-11-23 — Orders-first loading performance

- Confirmed Orders still built the complete catalogue/inventory/history/private-detail workspace before
  displaying requests. Retained existing bounded RPC batching/backoff, in-flight coalescing and
  incremental confirmed event indexes with checkpoint validation for reorganizations.
- Added authenticated `scope=order-list` pagination with global direction/status/search/sorting,
  bounded parallel reads and five-second wallet/role/deployment-scoped display snapshots. Supplier,
  Manufacturer and Retailer lists now fetch summaries first; row opening uses participant-checked
  `scope=order-detail&orderId=...`. Private notes, evidence and documents are deferred. Detail still
  retains existing logistics/directory context; Distributor delivery queues keep their specialized path.
- Authorization and deployment checks run even on cache hits. Confirmed frontend writes and Refresh
  bypass snapshots; preparation invalidates them. Permission, credential and stock checks stay current.
  Shared status classification keeps API filters and UI badges aligned without changing lifecycle rules.
- Shared improvements: viewport-triggered CatalogueImage downloads, concurrent encrypted IPFS envelope
  coalescing, wallet-session-scoped frontend in-flight requests and stale-response rejection. Fixed a
  reproduced Retailer product-history reload loop caused by equivalent new transfer-array instances.
- RPC HTTP 429 handling respects numeric/date Retry-After with bounded read retries, disables ethers'
  extra HTTP retry loop and never automatically resends transactions. Added safe Server-Timing request
  counters and a browser usable-list measurement without identifiers, keys, URLs or private metadata.
- Same local synthetic 40-order/20-batch HTTP workload: cold 2,674 to 419 ms; repeat 2,544 to 7 ms;
  mock contract reads 205 to 103 cold / 0 repeat; event queries 9 to 2 cold / 0 repeat. Fixtures had
  zero IPFS downloads in both cases. These are API/double measurements, not live RPC or browser paint
  timings. Authenticated Sepolia/IPFS/browser timing remains unmeasured; runtime counters support that check.
- Validation: full API suite 486 passed, full frontend suite 417 passed; shared/API builds, frontend
  typecheck and production build passed. Existing bundle-size/third-party directive warnings remain.
  Tests cover pagination, cached authorization denial, refresh/expiry/failure, company isolation,
  lazy details/media, wallet changes, encrypted download deduplication and Retry-After.
- Updated README and ORDERS_LOADING_PERFORMANCE.md. No database, dependency, environment, contract
  or public deployment changes. Preserved a byte-for-byte backup before repairing two legacy-encoded
  punctuation bytes in this progress file so documentation remains valid UTF-8.

## 2026-11-23 - Intermittent RPC busy resilience

- Investigated Supplier ingredient 503 reports. Read-only Sepolia checks passed deployment wiring,
  active Supplier credential/permissions and ingredient event reads; the Supplier currently has no
  registered ingredient batches. The reported intermittent RPC-busy response was not reproduced as
  a persistent contract/decryption failure. No authorization bypass or on-chain changes were made.
- Extended bounded read retry handling to recognized RPC/server busy, temporary HTTP failures and
  selected transient connection failures. Added a shared cooldown for queued transports and retry of
  only busy entries in partially successful batches. Transaction submissions and permanent contract
  errors are not retried; current permission checks remain uncached.
- Lowered public defaults and active environment burst settings to concurrency 4, bulk concurrency 2,
  batch size 10, start spacing 100 ms and 3 retries. Preserved the previous ignored environment under
  `.tracechain/recovery/rpc-tuning-20261123-*`; secrets, issuer files and contract addresses are unchanged.
- Passed 187 API tests across blockchain, auth, ingredient-batches and production-flow, including
  busy/HTTP/reset recovery, shared cooldown, partial batches, retry exhaustion and no transaction retry.
  API build/typecheck passed. Restarted the API with network access to apply the settings; process-local
  sessions require signing in again. Persistent RPC capacity problems can still return 503 after retries.

## 2026-11-23 - Explicitly recreated fresh test issuer after lost recovery password

- At the user's explicit request, created a new authority and fresh IPFS/KMS keys in a separate
  `.tracechain/sepolia-fresh-20261123-*` profile. Updated ignored root `.env` to select that profile;
  preserved the previous `.env` in an ignored `.tracechain/recovery/recreate-20261123-*` directory.
  All previous data directories, candidate issuer backups and encrypted Admin bundles remain intact.
- Created the local encrypted bootstrap Admin credential for the already configured administrator
  wallet. Reopened the new saved issuer and cryptographically verified its bootstrap credential with
  a local resolver. No wallet transaction, public deployment or IPFS upload was performed.
- Started the compiled API with the new environment/profile. `/api/health` and `/api/auth/session`
  returned HTTP 200. This restores API startup, not the old issuer or its encrypted records.
  Existing on-chain references remain unchanged and need explicit credential replacement/reissuance
  where they point to lost-key content. Restarted the validation API with network access, then verified
  Sepolia chain 11155111 and that the deployed administrator matches the configured bootstrap wallet
  using read-only RPC calls. No chain writes or Pinata uploads were performed.

## 2026-11-23 - Environment-backed startup and offline issuer recovery

- Based on checkout 4eda16d, removed the runtime Admin-keystore manager/routes and Admin workspace
  page/navigation/controls. Removed obsolete KEYSTORE_LOCKED error gates and memory-store wiring.
  Hardhat keystore, MetaMask/SIWE authorization, wallet-bound VPs and legacy holder recovery are intact.
- API startup now validates the original 64-hex IPFS/KMS secrets, saved encrypted private keys,
  corresponding public-key/DID metadata and configured authority alias before listening. Missing,
  corrupted, mismatched or undecryptable issuer material stops startup with a safe recovery error;
  no replacement authority is generated. Normal issuer changes persist to encrypted Veramo files.
- Added ignored API-only .env.runtime loading after protected process variables and before root .env.
  Updated environment placeholders and backend content/DIDComm key initialization. No active .env,
  existing key file, encrypted bundle, chain address or historical record was changed.
- Retained bundle cryptography as offline-only tooling. keys:restore securely prompts for the password,
  compares a trusted bundle against saved keys, verifies matching metadata, refuses key loss/secret
  conflicts, and requires --restore for writes. Restore preserves originals and an encrypted bundle copy
  under the data directory's recovery folder, then restores encrypted keys/metadata and the original
  secrets into the ignored backend environment file. Existing offline backup command remains available.
- Local synthetic validation covers actual compiled API process start/restart with no Admin action,
  older VC verification and new signing under the same DID, encrypted application document access,
  cross-company denial, removed endpoints, startup errors and bundle recovery with backups.
- The real active .tracechain/sepolia issuer files are absent and the two configured secrets are invalid.
  Found an encrypted Downloads bundle and candidate older metadata backups, but its password is needed
  for comparison. Actual data was left untouched; real retrieval/issuance requires the operator's offline
  comparison/restore first. See docs/BACKEND_ENVIRONMENT_RECOVERY.md for exact steps and limitations.
- Validation passed: complete API suite (466 tests), complete frontend suite (410 tests, rerun with
  two workers after one concurrent-run timeout), SSI suite (29 tests), root production build and
  API/web/SSI type checks. Build retains existing bundle-size/third-party directive warnings. Running
  the compiled API with the real current configuration failed before listening with a safe missing-key
  message, as intended; live existing-data retrieval/signing is pending operator recovery.

## 2026-11-23 - MetaMask presentations and shared encrypted IPFS exchange

- New ingredient SD-JWT v3 credentials carry issuer-signed wallet binding. Added versioned EIP-712
  holder proofs binding exact disclosures, chain/contract, request, verifier, purpose, fresh challenge,
  batch and expiry. Kept legacy Ed25519 validation and full-credential historical verification.
- Migrated Ingredient Evidence request/response delivery to existing EvidenceRegistry CID/hash references.
  Added CompanyProofRegistry for independently discoverable company requests/responses and generic
  original-issuer-authorized wallet attestations, including order and delivery contexts. Added companion
  and full-suite Ignition modules plus optional verified Sepolia configuration. No public deployment,
  root .env modification, key rotation, commit or history deletion was performed.
- Removed migrated DIDComm send/relay routes and frontend evidence transport adapter. Historical DIDComm
  files, keys, mailbox and legacy binding/recovery remain intact. New wallet-bound sharing screens use
  MetaMask preview/signing and separate reference transactions; legacy keys are separately collapsed.
- Confirmed reads recover from chain/encrypted IPFS without workflow or attachment lookup journals.
  Enforced request participant checks before decryption, signed attachment allowlists, content hashes,
  issuer/wallet/context binding, current lifecycle/authorization and idempotent response publication.
  Shared review remains separate from business acceptance or delivery/order attestation.
- Tested real issuer/Ethereum signatures and AES-GCM across independent directories, stopping HTTP A,
  answering through empty HTTP B and verifying on restarted A for ingredient and order/delivery company
  proofs. Chain/Pinata transports in those HTTP tests are doubles; local EVM tests cover the companion.
  Live Pinata, full application two-process startup and physical MetaMask acceptance remain manual checks.
- Updated README and docs/WALLET_PRESENTATIONS.md with deployment compatibility, legacy reissuance,
  one-time company attestation setup, remaining local dependencies and manual acceptance instructions.
- Validation passed: 293 scoped API tests, 160 scoped frontend tests (including login), all 29 SSI tests
  and all 74 local contract tests. Root build and all-workspace typecheck passed. Web retains bundle-size
  and third-party directive warnings; no physical MetaMask/live Pinata end-to-end run is claimed.

## 2026-11-22 - Cross-device confirmed business records

- Added blockchain-discoverable encrypted content references for company branding, ingredient/product
  media, private location details, order/shipment details, identity presentations, correction values and
  custody rejection reasons. Existing credential, batch, evidence, transfer and receipt CID/hash fields
  remain the source for those workflows. The complete contract suite must be redeployed together; no
  chain, address, environment file or local record was changed by this implementation.
- Moved the next Sepolia deployment to the new `tracechain-sepolia-storage-v2` Ignition journal so
  immutable older deployment history is not overwritten. Post-deploy configuration verifies both full
  suite wiring and Phase 2 reference getters before atomically updating `.env`.
- API reads now recover confirmed ingredient/product metadata, certification documents, evidence
  requests/responses, custody receipt details, shipment/order/location records and authenticated media
  from chain references plus encrypted IPFS when the local business-data directory is empty. Retrieval
  verifies hashes and record/participant/deployment binding where the record format supplies it, while
  chain status remains authoritative.
- Catalogue image and company-branding updates now return an unsigned reference-update transaction;
  the existing frontend submits it through the authenticated owner's MetaMask wallet and rereads the
  confirmed reference. The backend never signs or broadcasts it.
- Reused the confirmed-block incremental event index for recovery. It pages event reads, maintains
  independent chain/contract/filter checkpoints, rebuilds after reorgs or Hardhat resets, and treats
  local Hardhat blocks as immediately confirmed while public chains retain configured confirmations.
- Preserved all old `.tracechain` files. They remain safe caches, retry journals and legacy sources;
  unfinished local transactions are never promoted to confirmed cross-device records. Historical
  objects whose deployed contract emitted no CID remain explicitly legacy and require a participant-
  signed migration after redeployment rather than a new local latest-CID index.
- Added two-data-directory recovery tests for ingredients and certification documents, product metadata,
  evidence requests, custody receipts and catalogue media, plus integrity/binding and unavailable-content
  failures. Contract tests cover the new immutable references. DIDComm state, Veramo public metadata,
  SIWE process-local sessions and issuer-key portability remain out of Phase 2.

## 2026-11-21 - Portable administrator and company presentation keystores

- Added a strict version-1 System Admin JSON keystore using scrypt (N=16384, r=8, p=1) and
  AES-256-GCM with fresh salt/IV plus authenticated format/version/purpose. It contains the existing
  IPFS encryption key, Veramo KMS secret and encrypted Veramo issuer store without exposing raw key
  material or adding a separate password verifier.
- The API now boots locked, leaves SIWE/health/Admin unlock available and returns `KEYSTORE_LOCKED`
  for protected operations. Correctly unlocked material is retained only in the running process;
  manual lock and restart clear it. Only the SIWE-authenticated current on-chain System Admin may
  initialize, import, export or lock, and failed unlock attempts are rate-limited.
- Added the Admin keystore workspace, no-store upload/download endpoints and a non-destructive,
  interactive `keystore:migrate` command. It imports current environment keys and the legacy Veramo
  private store, verifies the encrypted output, and deletes or rewrites nothing.
- Upgraded company presentation-signing recovery to a separate per-company portable scrypt/AES-GCM
  keystore while retaining import compatibility for existing encrypted recovery kits.
- Added password confirmation to Admin and presentation-keystore downloads. New presentation keys
  are now downloaded and explicitly confirmed before company binding. Veramo issuer-store changes
  expose **Backup required** and prevent manual Admin lock until an updated export succeeds.
- Added crypto tampering/size/access/restart tests, existing IPFS decryption and issuer-signing
  migration coverage, locked API coverage, Admin UI coverage and simulated cross-device company-key
  restoration. No contract, address, chain record, environment value or workflow journal was changed.

## 2026-11-20 - Cross-device encrypted company application manifests

- Replaced new registration `local://` profile references with a canonical version-1 application
  manifest encrypted through the existing AES-256-GCM IPFS content store. Separate encrypted
  attachment references bind file kind, name, MIME type, size and exact byte hash.
- Added two applicant-wallet signatures: complete content authorization before storage and final
  application/chain/registry/role/CID/hash binding before unsigned transaction preparation. Admin
  review treats on-chain fields as authoritative and validates manifest context and integrity.
- Made local metadata/document/logo records legacy caches rather than normal discovery sources.
  Authorized Admin review, approved stakeholder branding, current company identity and credential
  discovery can resolve through chain references and encrypted content on a fresh backend configured
  with the same addresses, gateway and encryption key.
- Added stable same-form retry behavior, explicit upload/signature/transaction/confirmation states,
  duplicate blocking after broadcast, manifest retrieval/error handling, bounded attachment reads,
  and a read-only `applications:assess-legacy` command. Existing journals are preserved.
- Added focused manifest integrity/context/fresh-backend/retry tests and remote stakeholder-directory
  coverage. No contract, deployment, chain record or environment value was changed.

## 2026-11-20 - Optimize RPC, event indexing and operational dashboards

- Replaced the serialized fixed-delay API RPC queue with configurable bounded concurrency,
  safe read batching, in-flight deduplication, measured queue/duration/rate-limit counters and
  a separate bulk-log ceiling that retains capacity for authentication reads. Transactions remain
  unbatched, non-retried and protected from duplicate frontend submission.
- Added confirmed-block incremental in-memory event indexes per provider/chain/contract/filter.
  Refreshes fetch only new blocks; checkpoint hashes rebuild after reorgs, lower heads rebuild after
  Hardhat resets, and process restarts safely reconstruct complete history.
- Scoped operational event filters by Supplier/Manufacturer/evidence participant before record
  reads, filtered transfer events before getters, bounded record workers and retained explicit Admin
  visibility. Login application status now uses the indexed applicant event instead of scanning all
  applications.
- Parallelized independent login and blockchain authorization reads without caching grants or
  credential lifecycle results. Fresh role, subject, expiry and effective credential status checks
  remain mandatory.
- Added a wallet/network-isolated frontend operational query cache with request coalescing, a short
  five-second data reuse window, refresh invalidation after existing confirmed transaction flows and
  cache clearing at logout.
- Added RPC batching/priority/metric, confirmed-block/reorg/reset/filter-index, applicant lookup,
  stakeholder filtering and frontend cache-isolation/coalescing regression coverage. No Solidity
  contracts or deployment addresses changed.

## 2026-11-20 - Share RPC transport and distinguish authorization outages

- Replaced seven independent API gateway providers with one provider per configured
  RPC/network. Added public-network request pacing, disabled JSON-RPC batches, coalesced
  identical in-flight reads with per-request response IDs, and bounded throttling retries
  to two backoffs (1 s, 2 s). Never retries/deduplicates transaction submissions; local
  chain 31337 retains ordinary transport. No completed stock/authorization cache added
  beyond ethers' existing short request cache.
- Coalesced concurrent authorization refreshes per wallet without sharing sessions or
  persisting a prior grant as fallback. A later fresh request still sees suspension or
  revocation. Orders/branding, ingredient authorization guards and blockchain operations
  now distinguish UNAVAILABLE (503) from denied authorization (403). Kept wallet-only
  session inspection and offline credential verification working independently.
- Live read-only Sepolia check ran authorization, operations, ingredient deployment/list
  and order deployment together: all succeeded in 7.1 s without RPC errors. This is a
  verification sample, not a guaranteed page latency; throughput still depends on the
  provider's service/quota and current request volume. No public transaction was sent.
- Added transport retry/deduplication/no-write-retry tests, concurrent authorization /
  fresh suspension coverage and affected endpoint 503 regression checks. All 424 API
  tests across 37 files, API type check and API production build passed.

## 2026-11-20 - Reduce Supplier ingredient-grid loading work

- Found the ingredient grid was requesting the full orders state, which also loaded
  all products, shipments, location details, logistics histories and company branding.
- Added a validated Supplier-only inventory scope on the existing orders endpoint and
  switched the grid to it. Filters foreign event owners before detail reads and checks
  current item/batch ownership; excludes unrelated product/shipment/location event scans.
  Reuses real batch metadata, credential states and the existing remaining-stock logic.
- Added positions-only logistics reads to retain owned custody quantities/warehouse
  labels without shipment or product histories. Resolves only relevant company names;
  avoids full directory/branding reads. Scope-specific frontend request coalescing keeps
  inventory responses separate from the full orders workspace. No stock/authorization
  caching or permission changes were introduced.
- Verified stock parity with full state, fewer gateway calls, foreign-owner/role denial,
  scope validation, custody quantity preservation and frontend inventory requests.
  All 172 orders API tests and 49 relevant frontend tests passed. API/web type checks
  and production builds passed; existing Vite chunk/directive warnings remain. Actual
  page latency still depends on RPC performance and the number of owned batches/orders.

## 2026-11-20 - Avoid RPC throttling on operational data reads

- Reproduced operations failure against Sepolia: parallel historical deployment-block
  discovery caused Infura Too Many Requests / ethers BAD_DATA responses. The previous
  paginated log fix alone did not prevent this initial discovery workload.
- Added CHAIN_EVENT_START_BLOCK support. configure:sepolia now verifies the first
  registry's creation receipt against its deployed address and saves that block with
  the verified suite configuration. Verification checks run sequentially without RPC
  batching to avoid a verification-time burst. Successfully updated the active .env;
  confirmed creation block is 12174274. No secrets or public transactions changed.
- Event pagination uses that lower bound instead of historical code searches; empty
  configuration retains discovery and local 31337 retains reset-safe genesis reads.
- Coalesced in-flight operations reads per wallet, without caching completed/error
  results or sharing company-scoped data across wallets. Operations RPC failures now
  return safe readable 503 responses, including a specific busy-provider message.
- Verified two simultaneous live read-only Sepolia operations calls succeed. All 344
  relevant API tests, API build and API/contracts type checks passed, including new
  configured-block validation, duplicate-read isolation/retry and error-response tests.

## 2026-11-20 - Make event history reads compatible with Sepolia RPC limits

- Reproduced ingredient-list 503 with the active RPC: deployed contract getters/code
  were valid, but the genesis-to-head log request exceeded the provider's 10,000-block
  range limit. No address or contract-version mismatch was found in those checks.
- Added a shared event reader that discovers immutable registry creation blocks using
  historical code reads, caches successful lower-bound lookups per provider/address,
  and reads complete event histories in inclusive, non-overlapping 5,000-block pages.
  Failed discovery is retryable; failed pages propagate errors. Chain 31337 bypasses
  creation caching and scans from zero to support local resets.
- Replaced all direct API gateway queryFilter calls in ingredient batches, operational
  blockchain data, orders, production/evidence, custody and product traceability.
  Preserved exact event filters, wallet restrictions and chronological event order.
- Verified a real read-only Sepolia ingredient scan succeeds (zero registered events
  in the configured registry at verification time). Added six regression tests for
  pagination boundaries, new events, failures/retry, missing contracts and local resets.
  All 334 relevant API tests, API type check and API build passed. No contract changes,
  redeployment, public transactions or environment/secret changes were required.

## 2026-11-20 - Initialize authority in the isolated Sepolia runtime directory

- Confirmed the configured authority alias, valid KMS secret format and Admin wallet
  were present, but the new active Sepolia Veramo directory had no authority identity.
- Ran the existing SSI bootstrap for the configured directory. Created its encrypted
  issuer key store and local encrypted Admin credential; preserved the old local runtime
  directory and existing secrets. No blockchain transaction or IPFS upload was sent.
- Documented per-directory initialization and the current encrypted storage paths.
- Verified a second bootstrap reused the same DID, credential ID and hash with
  authorityDidCreated=false and credentialIssued=false; no duplicate was issued.

## 2026-11-20 - Refresh API workspace dependencies before development startup

- Diagnosed the missing visibleIngredientClaims runtime export as stale shared dist
  output: the source exported the function while Node's package import did not.
- Rebuilt shared/SSI and added API predev dependency builds so both root dev:api and
  direct API workspace development refresh compiled exports before starting tsx.
  Documented restarting the API after shared/SSI source changes.
- Verified the real Node package import resolves the function, shared disclosure-policy
  tests pass (six tests), 16 API ingredient-batch tests pass, and shared/SSI builds
  plus API type check/build pass.

## 2026-11-20 - Recover interrupted IngredientRegistry deployment journal

- Investigated HHE10410: the earlier RPC rejection left a TRANSACTION_PREPARE_SEND
  for IngredientRegistry nonce 65 without a TRANSACTION_SEND/hash. Read-only Sepolia
  checks returned chain 11155111 and latest/pending wallet nonce 65, confirming that
  nonce was unused at recovery time.
- Backed up the existing journal inside the ignored deployment directory, then used
  the supported Ignition wipe command for only TraceChain#IngredientRegistry.
  Verified the journal retains the exact earlier content plus the single WIPE_APPLY
  event and that deployed addresses remain present. No contracts, keys or other
  future records were removed; no public transaction was submitted.
- Deployment can now resume with the existing tracechain-sepolia ID and the transaction
  queue. No runtime code changed in this recovery; build/test results above remain
  those from the preceding transaction-queue implementation.

## 2026-11-20 - Serialize Sepolia delegated-account deployment transactions

- Added a Sepolia-only Hardhat network hook that queues transaction submissions,
  waits for the previous receipt and checks the sender's latest/pending nonce before
  sending. Supports ordinary and locally signed raw transactions. Returns submitted
  hashes immediately so Ignition can journal them; stops after five minutes waiting
  without automatically replacing or resending a pending transaction.
- Preserved the TraceChain module graph, future IDs, deployment journal, existing
  addresses and keystore. This avoids incompatible dependency changes to already
  initialized futures in the interrupted deployment. Other networks and read requests
  retain their existing behavior. No public transaction was submitted by this change.
- Added regression coverage for mining gates, pending transactions from a prior run,
  signed raw transactions, RPC rejection/retry and network/read bypass behavior.
- Validation: Hardhat build, contracts TypeScript check and 22 Mocha tests passed
  (four queue tests plus 18 existing TraceChain integration tests).

## 2026-11-20 - Prepare active Sepolia deployment configuration

- Switched root `.env`/example to Sepolia 11155111 and reused the configured Sepolia RPC;
  a read-only provider check returned HTTP 200 / chain 11155111. Removed active local
  contract/Admin values pending verified deployment. App URLs remain localhost because
  this changes the contract network, not web hosting. Existing encryption/Pinata secrets
  and all local records/keys/journals remain intact.
- Hardhat loads root `.env`, shares the active Sepolia RPC and explicitly checks chain ID.
  SSI reuses that RPC on Sepolia, while local contract testing still requires a separate
  Sepolia DID-resolution RPC. Frontend defaults target Sepolia; isolated tests remain local.
- Added `TRACECHAIN_DATA_DIR` and routed issuer, workflow, receipt, application-document and
  backend DIDComm files through it. Active Sepolia uses `.tracechain/sepolia`; the default
  still preserves existing `.tracechain` paths when no directory is selected. No files
  are moved/deleted and no local chain records are migrated.
- Added root/workspace `deploy:sepolia` and `configure:sepolia` commands. Successful complete
  Ignition deployment triggers read-only chain/code/wiring verification, then an atomic
  seven-address/Admin update. Incomplete deployment fails without changing configuration.
- Verified existing local Hardhat build and contract type checks, all-workspace type checks,
  and 389 API tests including new RPC-fallback/data-isolation coverage. All workspace
  production builds and 36 frontend configuration/authentication tests passed. The address command
  correctly refused a missing Sepolia manifest. No production Hardhat keystore was found,
  so no public deployment or transaction was attempted. A funded Sepolia wallet must be
  configured in Hardhat before running the documented deployment command.

## 2026-11-20 - Complete ingredient processing/quality field removal

- Removed retired processing/date-context and laboratory-quality fields from the
  ingredient registration DTO, credential write path, Supplier review/detail responses
  and new Manufacturer/Retailer evidence-request validation.
- Kept legacy credential/request parsers for cryptographic and stored-record compatibility,
  while filtering retired values from current API responses, evidence reviews and shared
  claim rendering. Legacy unfinished registrations are compared through their current-field
  projection so they can resume without resending or displaying retired values.
- Added API, shared-policy and frontend regression coverage. Contracts remain unchanged.

## 2026-11-19 - Simplify ingredient processing and quality inputs

- Removed processing country/location, date-type selection, laboratory/quality evidence
  and internal quality remarks from new ingredient creation and its normal review.
  Retained origin, production date, expiry, explicit allergens, certifications and files.
  Removed the unused laboratory editor component.
- Removed processing/quality choices and the Quality template from new evidence-request
  forms. Existing credentials, request policies and private document verification remain
  supported for compatibility. Superseded by the 2026-11-20 hardening above: old
  registrations now ignore these retired fields instead of displaying or resending them.
- Updated creation/legacy-resume and request-template regression coverage plus the README
  and policy/creation documentation. No contract, storage, environment or login change.

## 2026-11-19 - Version 2 Company and Ingredient disclosure policy

- Implemented the user-supplied policy across the normal Company order/delivery and
  ingredient-linked proof entry points, Manufacturer/Retailer evidence composers and
  catalogue requests. Shared request controls distinguish mandatory identity context,
  Required and Optional fields. Company registration number/country are one selection
  group; company name is always included. Application reference is absent from defaults.
- Added optional registration-country collection and Admin ISO-country review. New normal
  issuance requires country and signs Company Role schema v2. Derived selective identity
  attestations use a distinct v2 VCT and are issued only after verifying the original VC
  and exact hash, with source credential ID/validity and holder binding. Legacy sources
  missing country cannot satisfy required country requests and show replacement guidance.
- Added explicit Ingredient v2 schemas/VCT, processing country, signed production/processing
  date meaning, structured exact-batch laboratory reports/results, internal remarks and
  separately selected encrypted laboratory files. Reused existing source-region/city,
  facility/address, allergen, certification and document fields without duplicate aliases.
  Creation, persisted workflow resume, owner read models and consent/review support them.
- New Ingredient HTTP requests use policy v2 with Basic traceability, Food suitability,
  Certification, Quality or Custom templates; type/scope requirements do not expose the
  Supplier's undisclosed entries. Policy participates in the encrypted/on-chain request
  commitment. Contains/May contain needs details; Unknown fails food requests by default.
  Complete certificate/laboratory context is required with selected documents, while
  unselected entries/files/private references remain withheld.
- Ingredient holder key binding adds exact request, purpose, batch and expiry context;
  verification checks the original issuer JWT, source hash, signatures, requirements,
  current roles/credential status, certificate scope/validity and exact tested batch.
  Private file reads reverify and match exact signed entry association/hash/CID. Company
  proofs compare disclosed values and source validity/reference to the verified VC and
  current company authorization. Explicit preview/consent is required; missing data,
  changed preview source or unmet policy cannot be accepted. Existing View/Verify/Accept,
  login, holder signing and backend DIDComm responsibilities remain separate.
- Added real-signature regressions for Manufacturer/Retailer Company proofs, registration
  grouping/legacy missing country, independently disclosed laboratory and certification
  entries/files, hidden fields, wrong request/purpose/expiry, and file-entry authorization.
  UI regressions check template/requirement choices and the exact grouped claims passed to
  signing. Existing replay, wrong holder/verifier/challenge/batch, revoked authorization,
  source failure and explicit decline tests remain in place.
- Validation: 397 frontend, 386 API, 25 SSI, 34 shared and 18 local contract tests passed.
  Frontend suite used `--maxWorkers=4` after an unrestricted concurrent run hit Windows
  resource-related timeouts; the complete limited-worker run passed. Production build and
  all workspace type checks passed. Existing Vite bundle/directive warnings remain.
- Isolated Chrome checked creation, expanded laboratory fields, review and Company/
  Ingredient request controls at 375px, 768px and 1440px without horizontal overflow.
  Synthetic screenshots are ignored under `.tracechain/ui-review/ingredient-*.png`.
  No real MetaMask approval or live Pinata upload was performed.
- No contract implementation/migration, new dependency, database service, environment
  change, commit, push or public deployment. General replacement/reissuance UI remains
  missing; old signed records are not mutated. The existing five-minute holder-proof
  freshness window is explicit. Details, versions, field mappings and manual tests:
  [DISCLOSURE_POLICY.md](DISCLOSURE_POLICY.md).

## 2026-11-19 - Standard country dropdown layout

- Ingredient origin now uses a full-width field: flag and country name inside one
  clickable trigger, arrow on the right, and a matching-width searchable menu.
  Removed the separate phone-style flag trigger and outside country label. The
  phone input retains its compact selector. No dependency change.
- Validation: 37 ingredient/registration frontend tests and frontend TypeScript/production
  build passed. Existing Vite bundle/directive warnings remain.

## 2026-11-19 - Country flags in ingredient origin selection

- Added bundled SVG flags beside country names in the searchable ingredient-origin
  dropdown and selected value. Reused the installed `react-phone-number-input/flags`
  export; no dependency installation or external flag-image requests are required.
- Preserved ISO values, searchable names, keyboard behavior and the existing theme.
  Regression coverage checks flags in both the dropdown option and selected trigger.
- Validation: 21 ingredient frontend tests and the frontend TypeScript/production build
  passed. Existing Vite bundle/directive warnings remain.

## 2026-11-19 - Three-step Supplier ingredient creation and granular certification evidence

- Replaced the normal Add ingredient form with Batch details, Origin and certifications,
  and Listing and review. Reused existing navigation, form fields, step progress, theme,
  country selector, extraction, storage and transaction services. Values survive step
  navigation; inline errors focus the first invalid field. Extracted values remain editable
  and require review. Optional price/basis/image stay separate from signed claims.
- Added exact BigInt kg→g and litre→mL normalization for new structured registrations,
  whole each/g/mL validation, searchable ISO origin, separate processing/private source
  fields and explicit allergen declarations. Existing registered units, origin text,
  certification strings and JWT credentials are preserved.
- Added repeatable stable-ID certification cards with issuer/reference/dates/scope and
  multiple PDF/image files. New entries require at least one supporting file. Browser/API
  enforce file limits; API validates signatures, PDF structure/page count and image dimensions.
  Uploads use existing AES-256-GCM Pinata storage and a durable encrypted attachment index.
  Preview/download, upload progress, failure/retry and entry/file removal are implemented.
- Extended SSI schemas and presentation consent/review to support independent source claims,
  complete certification entries and individually selected file descriptors. File disclosure
  requires its parent context. Required generic certification/file claims require actual
  selected data. Whole-file disclosure is explicit; Supplier signatures are not presented as
  independent certification-authority checks. Legacy JWT sharing stays full disclosure with
  preview/consent, and unavailable structured claims fail honestly.
- Added owner-only unfinished-workflow retrieval and attachment retrieval, plus requester
  document access gated by request parties, verified presentation, current Supplier
  authorization, expiry and matching signed CID/hash. Requesters cannot retrieve unshared
  source credential claims. SD presentations must match the registered source credential.
- Registration locks duplicate submissions and resumes persisted workflows. Confirmed stages
  are reread rather than resent; optional image/readback failures do not invite duplicate
  registration. The chooser can resume prepared registrations after reload, including stored
  files. Removed/abandoned files may leave encrypted orphan pins; automatic cleanup and
  distributed/multi-process issuance locking are not implemented.
- Changed files span Supplier batch creation/detail/transaction/API components, the reusable
  certification editor/claim renderer, Supplier/Manufacturer/Retailer presentation screens,
  ingredient-batches/production-flow/orders API modules, encrypted-store timeout, shared
  ingredient types/normalization, SSI credential schemas/issuance/disclosure and regression
  tests. Contract changes are tests only. Detailed schema, routes, storage, compatibility,
  manual test flow and limitations: [INGREDIENT_CREATION.md](INGREDIENT_CREATION.md).
- Validation: full frontend 394 tests, full API 382 tests, SSI 25 tests and shared source
  30 tests passed. `npm run build` and `npm run typecheck` passed. Hardhat build and contract
  TypeScript passed; `hardhat test test/TraceChain.ts` passed 18 tests, including canonical
  g/mL and legacy litre integration. Windows Hardhat build required execution outside the
  sandbox because the sandbox blocked Node's OS user lookup. Existing Vite bundle/directive
  warnings remain. No Solidity implementation change, contract redeployment, dependency,
  environment variable, public deployment, commit or push.
- Isolated Chrome review checked all three steps and expanded certification layout at 375px,
  768px and 1440px without horizontal page overflow. Manual navigation confirmed retained
  values, ISO selection, explicit allergens and `1.25 kg → 1250 g` review. Ignored screenshots:
  `.tracechain/ui-review/ingredient-*.png`. Live Pinata uploads and real MetaMask approvals
  were not exercised. Existing signed claims are not editable/replaced by this feature;
  backend decryption remains server-managed.

## 2026-11-19 - Combine company management controls visually

- Replaced the separate Company access card and collapsed Advanced credential controls with one Company management card containing visible, labelled Company access and Issued credential groups, individual status badges and a subtle separator. Removed the obsolete disclosure styling.
- Per the user's clarification, combined only the presentation: each action continues to target its own existing contract record/API. Preserved explicit confirmations, Admin/wallet/stale-state checks, duplicate guards and matching chain rereads. No combined transaction, contract, API, storage or deployment change.
- Validation: 38 company-detail/access-control tests and the frontend production build/TypeScript check passed. Updated regression coverage for both visible groups within the same management card and read-only page opening.

## 2026-11-19 - Company access first, advanced credential lifecycle controls

- Made Company access the primary Admin company-detail lifecycle section. Moved credential-specific controls into a collapsed Advanced credential controls disclosure with the requested helper text and a separately visible credential status. Disclosure opening is read-only. Company confirmations name the company; advanced confirmations additionally identify the exact credential. Administrator stakeholder controls are not offered because the contract rejects them.
- Verified StakeholderRegistry `_changeStatus`: revocation removes the role, and both revoked and System Admin records reject further lifecycle changes. Preserved distinct stakeholder/credential APIs and contracts. Added fresh Admin-session, signer/account and stale-record checks before lifecycle submission, synchronous duplicate guards, receipt-status checks and matching-result rereads before claiming success. A mined transaction with stale/unavailable rereads stays unconfirmed in the UI and offers a refresh without resending.
- Audited protected operations: StakeholderRegistry `_authorizedRole` requires current stakeholder lifecycle and linked Company Role credential validity; `hasPermission` also enforces role/individual settings. Production-flow `getAccess` checks current company role/status/hash, credential effective status and permission. Company VP verification checks issuer/holder signatures, challenge, audience, request/purpose, wallet/role, validity, source hash and current chain access. Order identity attestations rerun verification rather than trusting a stored VERIFIED state. No production API or Solidity implementation change was required.
- Labelled successful proof verification times as historical and kept business acceptance separate. Added API cases for suspended/revoked company plus Active credential, suspended/revoked/expired credential plus Active company, denied permissions, unauthorized lifecycle preparation and a previously verified signed proof followed by lost authorization. Historical verification records are retained; authorization restoration permits a fresh verification.
- Validation: all 387 frontend tests, 81 blockchain/production-flow API tests and 17 local TraceChain contract tests passed, as did frontend/API/contracts TypeScript checks and the frontend production build. Added contract regression coverage for independent company/credential states, reactivation and terminal stakeholder revocation. Isolated Chrome confirmed the primary section order, initially collapsed advanced controls and no page overflow at 375px, 768px and 1440px, including long identifiers and the mobile revoke dialog. Local screenshots are .tracechain/ui-review/company-access-review-*.png. No redeployment, public transaction, login, issuance or storage change. Live MetaMask rejection/account changes are simulated in UI tests; existing Vite warnings remain.

## 2026-11-19 - Merge Stakeholders into Manage companies

- Combined company/credential administration into Manage companies: moved Supplier, Manufacturer, Distributor and Retailer count cards and role filters into the list, added company/registration/wallet search and company-access status filtering, retained credential lifecycle totals and labelled credential status separately from company access. Filter selections survive opening and returning from company detail; an empty filtered result has a distinct state.
- Removed the duplicate Stakeholders sidebar entry and obsolete standalone stakeholder view. Old stakeholder/access-control URLs and internal links resolve to Manage companies; role permissions and the permission matrix remain separate. Updated overview shortcuts and navigation metadata.
- Preserved both contract lifecycle operations in the unified company detail: stakeholder wallet access uses the existing stakeholder lifecycle API, while credential lifecycle actions continue to use the credential API. Both use explicit confirmation, existing authorized-wallet checks, successful receipts and record refresh; no API, contract, deployment or storage change.
- Validation: 378 frontend tests passed, including role counts/filter/search interaction, filter retention, legacy route aliases and distinct stakeholder vs credential transaction preparation. Frontend TypeScript and production build passed. Existing Vite warnings remain. No live transactions were sent.

## 2026-11-19 - Readable Admin company detail and permission management

- Replaced the wide credential record and tall action panel with a centered 1280px detail layout: actual company name/logo fallback, responsive identity description list, explicit SGT dates, accessible full-wallet expansion/copy, collapsed wrapping technical identifiers, compact copy/download controls and separate lifecycle management. Missing metadata displays unavailable; registry lifecycle and unperformed cryptographic verification are labelled separately.
- Kept the existing Admin APIs and contract checks. Company-specific permanent revocation requires a reason and explicit consent before MetaMask. Lifecycle and per-permission writes show wallet/submitted/confirmed/failure states, check receipt success and reread actual records. A failed read after confirmation prevents accidental resubmission. Existing confirmed data remains visible during refresh; pending overrides do not replace persisted access.
- Added direct company links via the credentialId query parameter and retained the selected detail after refresh. Permission columns, override indicators, selects, status badges and the accessible mobile scroll region now use consistent spacing. No API, contract, login, permission model, storage or deployment changes.
- Validation: all 376 frontend tests, 46 blockchain API tests, frontend TypeScript check and production build passed. Twenty focused new tests cover lifecycle states, missing/long identifiers, copying/download data, explicit revocation consent, wallet rejection, failed receipts/wrong chain, confirmed-but-unavailable reads, persisted permissions, empty/error states and list/direct navigation. Existing Admin/ownership restrictions remain covered by the workspace and blockchain suites.
- Isolated Chrome renders using synthetic API responses checked 375px, 768px and 1440px widths plus long identifiers/company names and mobile revocation confirmation. No page-level horizontal overflow after anchoring screen-reader permission labels; the table scrolls within its own region on mobile. Screenshots are local review artifacts in .tracechain/ui-review/admin-company-*.png. No real lifecycle or permission transactions were sent; live RPC/MetaMask behavior still depends on the configured chain and authorized wallet. Existing Vite chunk-size and dependency directive warnings remain.

## 2026-11-19 - Open native date pickers from field clicks

- Added one shared click handler for date, datetime-local, time, month and week inputs. Applied it to public/workspace shared Inputs and the three remaining standalone receipt/evidence date inputs. Retained consumer click cancellation, keyboard entry and validation; skip disabled/read-only/text fields and fall back to native behavior when showPicker is missing or restricted.
- Validation: all 341 frontend tests and the production build/TypeScript check passed. Added eight interaction checks covering both input families, date/time types, keyboard changes, constraints, read-only/disabled inputs and browser restrictions. Isolated Chrome trusted clicks invoked actual native date and datetime-local pickers without errors; no forms were submitted. Existing Vite warnings remain.
- Preserved the existing registration-page and package-lock edits. No dependency, API, contract, environment or data changes.

## 2026-11-19 - Diagnose Hardhat builtin node loading failure

- Confirmed Hardhat 3.21.1 and its built-in node plugin are installed with deduplicated workspace dependencies. Read-only `hardhat node --help --show-stack-traces` succeeded outside the sandbox; loading the actual node task failed because Windows Application Control denied the installed EDR 0.25.0 native binary. The outer HHE200 message is misleading for this failure.
- Verified the Windows engine package/binary exists and the nested error names the denied file. The official `@nomicfoundation/edr-wasm32-wasi@0.25.0` registry lookup returned 404, so no supported published WASM fallback was installed. Documented the issue and approved-environment options in README.
- No config, dependency, security-policy, environment, blockchain state or deployment changes. Full node startup and contract execution remain blocked by the Windows policy; compilation/compiler WASM preferences do not address this native-engine load. Preserved the existing registration-page edit.

## 2026-11-19 - Human-readable company evidence sharing

- Replaced the Supplier company-claim checkbox form with accessible required/optional toggle rows, readable claim labels and role values, compact technical-value previews, copy/show-full controls and a selected-claim summary. Required request claims stay enabled and locked; unavailable required values prevent signing.
- Consolidated the response into one review flow: load the request, select optional claims, review recipient/purpose/expiry/claims in a confirmation modal, then explicitly sign and share. Decline and refresh remain secondary actions in a responsive sticky footer, and expired requests cannot enter the signing flow.
- Preserved the existing selective-disclosure/full-credential presentation creation, holder key check, recipient/challenge/expiry binding, encrypted submission, API calls and custody separation. Full technical claim values remain available in collapsed Technical details.

## 2026-11-19 - Compact shared information-request inbox

- Redesigned the shared received/sent company-evidence request cards for Supplier, Manufacturer, Distributor and Retailer with registered company names and logos, a compact participant route, aligned request facts, readable status/deadline badges and a prominent next-action row. Raw request IDs, references and workflow status remain in collapsed Technical details.
- Tightened the page header, category tabs, guidance, search and status-filter spacing. Category and status tabs remain keyboard accessible and now scroll horizontally at narrow widths instead of overflowing.
- Preserved the existing request selection, evidence sharing, privacy, permission, API and blockchain behavior. Request creation times are shown when supplied by the existing data shape; legacy records without that timestamp display `Not recorded` rather than an invented date.

## 2026-11-19 - Compact company evidence request details

- Redesigned the shared Supplier, Manufacturer, Distributor and Retailer company-evidence detail presentation with a compact header, breadcrumb, counted Company/Ingredient tabs, user-facing evidence statuses and a responsive request card with clear next actions. Raw workflow values and identifiers remain available only in collapsed Technical details.
- Custody-linked evidence details now load and present the authorized offer context: item, batch reference, requesting company, quantity, readable offer state and a direct custody-offer link. A single information banner clarifies that evidence sharing, custody acceptance and stock movement remain separate.
- Preserved the existing encrypted proof request, selective presentation, verification, permission and MetaMask transaction flows. Not-requested Supplier views show no action required with a small secondary refresh; pending and completed states expose their existing review/share or evidence-result controls.

## 2026-11-19 - Shared company profile and location management UI

- Reorganized the shared Supplier, Manufacturer, Distributor and Retailer Profile page around registered operational locations. Added compact real-data summaries, bounded responsive location cards, role-specific capability presentation, collapsed technical identifiers and compact skeleton, error and empty states.
- Moved the add-location workflow into a focused responsive modal with grouped name, address, capability and review sections. Existing owner checks, MetaMask transactions, Distributor warehouse registration and encrypted presentation updates remain unchanged; successful saves close the modal and refresh the authoritative list.
- Moved private registration documents below locations into a collapsed shared disclosure with the authorized document count and privacy guidance. Existing view, download, supplemental upload, authorization and object-URL cleanup behavior is preserved.

## 2026-11-17 - Correct empty-location centering on wide screens

- Fixed the remaining unlayered fixed-column rule that kept the empty state centered over only three 360 px tracks. An explicit empty-grid modifier now creates one full-width track; populated location-card layout stays unchanged.
- Corrected visual verification to compare the icon center with the full location form/content width, rather than with its own wrapper. Chrome at 2148/1440/768/375 px (with a 240 px sidebar offset on desktop) measured zero center difference and no horizontal overflow. The wide-screen screenshot was inspected. Three Profile tests and the frontend production build/type check passed.

## 2026-11-17 - Stacked location fields and end wallet-message trial

- Profile location setup now uses one full-width column at every viewport: name, address, then the existing right-aligned register action. The empty-state wrapper spans all location-grid columns so its map icon and message are centered across the section.
- Removed the optional transaction-preview signature flow, formatter/tests/exports and unused prepared-transaction ABI metadata. Normal MetaMask transaction confirmation remains, along with SIWE and registration ownership signatures, network checks, request snapshots, duplicate-request coalescing and the Admin workflow lock. Required multi-transaction operations remain separate.
- Validation: all 333 frontend and 358 API tests passed; root production build/type compilation passed. Chrome at 1440/768/375 px verified stacked full-width fields, centered map icon (zero center offset), right-aligned register action and no horizontal overflow. Direct-send tests confirm no extra signMessage request. No live signatures, transactions or contract changes.

## 2026-11-17 - Profile location form layout

- Scoped a dedicated location-form layout to Profile: top-aligned fields, 40/60 name/address columns, and the register action on its own full-span right-aligned row. Stack fields below 600 px of available workspace width. Preserved the separate pickup-time form layout.
- Validation: three Profile tests and frontend production build/type checking passed. Chrome at 1440/768/375 px verified equal field top alignment on larger layouts, full-width stacked fields on mobile, action placement below both controls, right alignment and no horizontal overflow. Synthetic profile data only; no location transaction was submitted.

## 2026-11-17 - Shorter wallet messages and duplicate-request guards

- Shortened trial signatures to purpose, up to six key values and essential website/wallet/network/contract/value information. Removed raw technical arguments and separate nonce/time/format explanations; one reference commits to the complete call and context, including omitted fields. Kept the distinction between message signing and real transaction execution explicit.
- Coalesce concurrent identical wallet requests so repeated calls share one preview and one transaction prompt. Guard Admin approval/rejection through confirmation and refresh with a synchronous workflow lock. Required approval and credential-registration transactions remain separate; their two signature/transaction pairs can legitimately produce four MetaMask prompts in this trial.
- Validation: 59 shared and 336 frontend tests passed; root production build and TypeScript compilation passed. Added tests for a single request under concurrent calls and binding omitted hash/CID arguments. Existing signature cancellation, wrong-wallet/network, exact-call and issuance tests remain passing. No real signatures, transactions or contract changes.

## 2026-11-17 - Readable MetaMask previews for all contract actions (trial)

- Added a shared ABI-based wallet-action formatter and named ABI fragments on prepared transactions from all web transaction gateways. Preview messages decode actual calldata, retain exact large quantities and identifiers, translate roles/units/permissions/dates where known, quote arbitrary strings and bind website, wallet, chain, target, ETH value, call fingerprint and a fresh request/time.
- Central web sender now requests a readable personal-message signature inside MetaMask, verifies it locally against the connected wallet, rechecks the network, then requests the unchanged real transaction. Rejecting the first prompt prevents sending; rejecting the second preserves normal wallet cancellation. Preview signatures are discarded without API submission, logs or persistence and do not establish login/authorization. No app review dialog was reintroduced.
- SIWE and Company Role ownership signatures remain separate. Multi-step issuance repeats the preview/transaction pair per contract call. No contract change/redeployment or new environment variable is required.
- Validation: 57 shared, 358 API and 335 frontend tests passed; shared/API/frontend type checking and root production build passed. Tests cover named argument decoding, units, UTC dates, exact large quantities, nested arrays, string injection, unknown/mismatched methods, preview cancellation, wrong signer, network changes, request snapshot and exact final transaction bytes. Existing build warnings remain. No real wallet signing or transactions were performed.

## 2026-11-17 - Remove the extra transaction-review dialog

- Removed the added TraceChain wallet-review dialog, its styles/tests and unused API transaction-review metadata/helper. Existing business approval/confirmation screens now proceed directly to MetaMask. Preserved named ABI parameters, exact calldata, network checks, local nonce handling, readable application ownership signatures and SIWE.
- Clarified the earlier implementation: the user wanted readable content inside MetaMask, not another app confirmation. Standard transaction RPC supplies transaction parameters rather than arbitrary confirmation prose; message-signature text remains under application control. No Snap, replacement signing flow, contract change or deployment was introduced.
- Validation: all 332 frontend and 358 API tests passed; root production build/type compilation passed. Added direct-send/cancellation/network/snapshot coverage to the existing transaction tests and confirmed no runtime references to the deleted review remain. Existing build warnings remain.

## 2026-11-17 - Centered document previews

- Centered image previews in both application-document review and local registration review with a dedicated media region. Preserve aspect ratio and limit images to the available width and viewport height.
- Moved application-document Download into a separate right-aligned row below the image/PDF, with spacing and an icon. Existing authorized retrieval, downloads and object-URL cleanup remain unchanged.
- Validation: eleven relevant registration/document/application tests and frontend production build (including TypeScript checks) passed. Chrome at 1440/375 px verified zero horizontal center offset, the download row below the image and no page overflow using a synthetic image. Existing build warnings remain.

## 2026-11-17 - Positive actions on the right

- Reordered actual JSX action controls across approvals, delivery acceptance, custody, evidence, receipts, registration, company credentials and batch dialogs. Negative/secondary choices precede affirmative actions: Reject then Approve, Decline then Accept and Cancel then Save/Confirm. Contextual information actions precede paired decisions so Reject/Approve remain adjacent.
- Preserved right alignment, responsive wrapping, handlers and authorization. Source order also matches keyboard/screen-reader order; no CSS visual-order workaround. Destructive confirmation dialogs retain Cancel before their explicit confirmation.
- Validation: all 334 frontend tests and frontend production build, including TypeScript checks, passed. Existing Vite warnings remain; no API or contract changes.

## 2026-11-17 - Right-aligned page and modal actions

- Applied a shared responsive action-row layout to approval/rejection, save/cancel, evidence, batch, order, shipment, document-related and export action groups across stakeholder pages and workspace dialogs. Right-aligned standalone form submission actions and registration footer controls; retained top-left page Back navigation.
- Removed conflicting full-width/flex-grow action-button settings, including modal confirmations. Actions keep natural widths, wrap when necessary and remain within the page/dialog. Shared public-modal footers use the same layout. Navigation, filters, input controls and action handlers are unchanged.
- Validation: all 334 frontend tests, frontend type checking and production build passed. Chrome at 1440/375 px checked page actions and both modal implementations: right alignment matched their content edges, no horizontal overflow, and approval/rejection/cancel labels remained visible. Synthetic preview only; no signing or transactions. Existing Vite warnings remain.

## 2026-11-17 - Readable wallet signatures and transaction review

- Replaced the raw JSON company-application ownership message with a shared readable v2 format: company, registration number, role and wallet first, then exact bound references. Omitted absent optional location/logo lines; retained signed profile/document fingerprints and quoted user strings to prevent misleading line injection. SIWE remains unchanged.
- Added API review metadata derived from actual ABI-encoded contract calls across Admin, ingredient, production, evidence, orders, delivery and receipt gateways. Added parameter names to existing write ABI fragments without changing selectors or calldata.
- All web contract sends now open a cancellable review before MetaMask. The review shows action, exact named values, wallet/network/contract/ETH amount and collapsed technical fields. Check the data fingerprint, snapshot the reviewed request and recheck the wallet network before sending. Cancellation never calls the signer. Existing nonce handling and real MetaMask transaction confirmation remain.
- Added keyboard focus handling, responsive scrollable review content and unique modal title IDs for nested confirmations. Chrome at 1440/375 px verified dialogs fit the viewport with no horizontal overflow and Cancel completes without a wallet action.
- Validation: 49 shared, 360 API and 334 frontend tests passed; shared/API/frontend type checks and the root production build passed. Tests cover all application-field signature bindings, line injection, ABI decoding, exact large quantities, cancellation, modified call data, request mutation and network changes. Existing build warnings remain. No live signatures/transactions, contract changes or deployments were performed. Restart API and refresh browser together; old in-progress application signatures must be regenerated.

## 2026-11-17 - Button icon alignment and spacing

- Scoped registration document metadata selectors to the file-details column, preventing Preview labels from inheriting top margins and metadata typography.
- Standardized shared public/workspace button content to centered icon/text rows with 6 px spacing, zero content margins and nonshrinking block SVGs. Applied the same spacing to custom QR/download/scanner actions; excluded the shared Back control from traceability action styling. Preserved navigation/card layouts and button actions.
- All 328 frontend tests and the production build (including TypeScript checks) passed. Isolated Chrome previews at 1440/375 px verified shared buttons have zero icon/label center offset, 6 px gaps and no horizontal overflow; native QR/download text differed by at most 0.5 px. No real documents, signing or transactions were used. Existing build warnings remain.

## 2026-11-17 - Consistent Back navigation and deferred location setup

- Added one shared left-chevron page-navigation control with a top-left row across workspace details, requests, shipments, traceability and registration. Kept bottom form-step navigation in place.
- Removed dispatch/receiving name and address fields from new registration state, validation, review and submitted payload. The third step is Wallet & identity. Profile location setup and legacy application metadata remain supported; logistics still requires registered locations.
- Updated registration/navigation tests and documentation. All 328 frontend tests, frontend type checking and production build passed. Existing Vite bundle-size and dependency directive warnings remain. No API, contract, stored record or authorization changes.

## 2026-11-17 - Local document review and explicit final submission

- Added per-file local PDF/image preview, filename/type-purpose/size review and a selected-file download fallback. Preview URLs are revoked on close/replacement/unmount; preview performs no upload or signing. Change documents preserves selected files and resets the declaration on returning to Review.
- Separated Continue and Submit button identities so a click cannot reuse a button whose type changes to submit during React reconciliation. Final submission requires the actual marked Submit button as submitter and the declaration; Continue only opens Review.
- Seventeen relevant UI tests, frontend type checking and production build passed. Isolated Chrome at 1440/375 px reached Review with three preview buttons, disabled Submit pending declaration, zero wallet signing requests, zero application preparation calls and no horizontal overflow; PDF preview dialogs opened at both sizes. Synthetic local files only; no application was submitted.

## 2026-11-17 - Clickable registration steps and centered button icons

- Replaced static progress items with accessible buttons. Backward jumps retain entries; forward jumps validate prerequisites and open the first incomplete section rather than bypassing required fields or documents. Navigation is disabled during wallet selection/submission.
- Added a trailing-icon slot to the shared public Button and separated registration Continue/Back/wallet icons from their text. Normalized label line height and SVG display for vertical centering.
- All 328 frontend tests, frontend type checking and production build passed. Chrome at 1440/375 px measured zero vertical center difference between Continue text and icon, five selectable steps and no horizontal overflow; desktop screenshot inspected.

## 2026-11-17 - Short five-step registration wizard

- Split the long information page into Company details, Contact & representative and Location & wallet, followed by Supporting documents and Review & submit. Render only the current page, validate only its fields before Continue and preserve data/files/wallet on Back. Final submission still validates the complete application.
- Updated the five-position responsive progress indicator, current-step count and heading focus/scroll behavior. Existing category groups, phone/wallet controls, encrypted upload and signed registration logic remain in place.
- Browser checks at 1440/375 px found one category on the first page, two on the contact page and no horizontal overflow. First-page cards measured approximately 764/947 px high, substantially shorter than the prior all-fields page; desktop screenshot inspected. All sixteen relevant registration/navigation tests, frontend type checking and production build passed. No API, contract, environment or stored-record changes.

## 2026-11-17 - Categorized company registration

- Grouped the first registration step into Company details, Contact details, Dispatch & receiving location, Authorised representative, and Wallet & digital identity. Added semantic fieldsets/legends with themed icons and separated legal business details from physical delivery details.
- Preserved field values, required validation, phone/wallet/document behavior and the three-step submission flow. Contact controls remain aligned; groups stack on mobile without horizontal overflow.
- Validation: fifteen registration/navigation tests and frontend type checking passed. Headless Chrome checks at 1440/375 px verified five named groups, no overflow and equal contact-field heights; both screenshots inspected.

## 2026-11-17 - Named physical dispatch and receiving addresses

- Added separate location-name and physical-address entry to registration, Profile add/edit and legacy shipment location setup. Registration binds the address into the wallet signature and stores only encrypted address details; approved Profile drafts include the address. New UI location registration requires both values.
- Location creation/edits keep addresses in existing encrypted private records; owner-only patches preserve the address on legacy name-only edits. Relevant authorized location selectors, production selection and custody routes display name/address while public traceability/catalogue projections remain private-address free. Existing records show a missing-address explanation.
- Existing location IDs, stock, contracts and historical movement records are preserved. Current profile edits do not move goods; use a new location for a different physical site.
- Validation: all 358 API and 325 frontend tests passed with four workers. Shared/API/frontend type checks and the root production build passed. Added tests for signed address binding, encrypted registration persistence, owner-only address editing, address preservation on label-only edits, registration drafts and separate required name/address entry. Tests use synthetic data and simulated pinning; no live files, chain records or keys were changed. Existing Vite bundle/directive warnings remain.

## 2026-11-17 - Consistent required-field markers

- Added shared RequiredLabel/RequiredMarker rendering for public inputs/selects and workspace FormField inputs/selects/textareas. Existing label asterisks are colored without duplication; required public fields without a marker receive one.
- Updated custom registration phone/address/wallet/document, legacy document reattachment, production-location and receipt/evidence-dialog labels. Optional fields and validation rules are preserved. Source audit found no remaining raw JSX asterisks outside the shared marker component.
- Validation: all 324 frontend tests passed with four workers after one phone-selector timeout in the unrestricted parallel run; frontend type checking and production build passed. Headless Chrome confirmed all ten visible registration markers use the same red color, optional logo remains unmarked, and email/phone heights and top coordinates remain aligned.

## 2026-11-17 - Registration phone-field alignment

- Prevented registration grid fields from stretching to a neighbour's helper/error rows and normalized single-line controls to 44 px, preserving multiline address height. Removed extra phone-container vertical padding so the flag and number align with email.
- Country selection no longer automatically focuses/blurs the empty number input or marks it touched; phone validation still runs when the actual phone input is blurred.
- Headless Chrome measurements at 1440 px showed identical email/phone top coordinates, 44 px heights and 455 px widths. At 375 px both controls were 44 px high and 278 px wide with no horizontal overflow; desktop screenshot inspected. Frontend type checking passed.

## 2026-11-17 - Flag and country-name phone dropdown

- Replaced the native phone-country dropdown with a page-specific searchable selector that uses bundled SVG flags. Options display flag plus country name; the closed trigger displays only the selected flag and dropdown arrow, with the country still available to assistive technology.
- Preserved react-phone-number-input formatting/validation and added keyboard selection, Escape/outside-click dismissal, and responsive bounded popup sizing. Fourteen relevant registration/navigation tests and frontend type checking passed. No backend or storage changes.

## 2026-11-17 - International registration phone input

- Installed react-phone-number-input in the web workspace and updated the lockfile. Replaced the sole system phone-entry field (registration contact number) with a country selector, local SVG flags, E.164 form values and max-metadata country-aware validation instead of the generic digit-count regex. Default country is Malaysia; international selection remains available.
- Retained theme colors/field sizing and added accessible required/invalid feedback. Updated registration fixtures to valid international numbers and tested Malaysia/US selection and invalid-number recovery. Thirteen relevant registration/navigation tests passed.

## 2026-11-17 - Explicit registration wallet selection

- Connect MetaMask now requests wallet account permissions before reading the selected account; existing connections can be changed explicitly. Added pending instructions, a success announcement and Change account label, cancellation/pending-request messages and a synchronous duplicate-request guard. The selected wallet is preserved if the user cancels.
- Eleven relevant registration/navigation tests passed, including three new account-selection tests; frontend type checking passed. Tests simulate wallet RPC responses; actual extension popup appearance remains controlled by MetaMask. No login, contract, IPFS or key changes.

## 2026-11-17 — Cross-role workspace UI consistency

- Added one shared stakeholder-overview presentation for Supplier, Manufacturer, Distributor and
  Retailer dashboards, with compact role-specific metrics, readable attention and activity records,
  company/item media fallbacks, explicit review actions and technical identifiers kept secondary.
- Consolidated shipment list presentation across stakeholder routes with four status summaries,
  counted tabs, search, expandable filters, sorting, readable quantities, company routes, logistics
  facts and read-only Review shipment actions. Information requests now share compact request cards,
  party context, next-action wording, filtering and collapsed identifiers; Retailer received products,
  company locations and authenticated traceability received matching responsive presentations.
- Improved stakeholder and Administrator audit readability with record tabs, search, business-first
  cards, summary metrics and collapsed identifiers. Receipt discrepancy management now uses the
  shared page header and summary cards. Existing transaction preparation, MetaMask actions, API
  calls, authorization, QR validation, contracts and deployment state were not changed.

## 2026-11-17 — Manufacturer product presentation and production location

- Added a Product presentation step to real Manufacturer product creation. The stable production
  location selected for accepted ingredient consumption is now also sent as the product's on-chain
  location, while its readable name, optional category, description and indicative currency/unit
  price are integrity-bound in the existing encrypted off-chain product metadata.
- Manufacturers can preview, replace or remove an optional PNG/JPEG/WebP image before submission.
  After the product transaction is confirmed, the image is byte-validated by the API and saved via
  the existing encrypted catalogue-media store. Authenticated responses expose only the safe product
  media route and allowlisted public presentation fields; raw images, CIDs and ciphertext remain
  private.
- Manufacturer list/detail views now display the saved image, readable production location,
  description, category and formatted indicative price. Authenticated custody/catalogue consumers
  receive the same safe summary, and public traceability receives only intended textual presentation
  fields. Existing products keep honest missing-value fallbacks. Product presentation editing remains
  unavailable because the deployed product record has no versioned metadata-update operation; no
  Solidity, deployment, environment or existing chain data changed.

## 2026-11-17 — Compact Manufacturer product inventory

- Replaced the oversized Manufacturer product cards with the existing Supplier/custody inventory
  presentation: compact summary cards, one responsive filter toolbar, a remembered List/Grid
  selector, stable left-aligned three-column cards, compact full-width rows and independent Show
  more/Show less details. Existing detail, transfer, refresh and create navigation remain unchanged.
- Product rows now use the shared authenticated catalogue-image fallback, readable company identity,
  status badges, date/price formatters and collapsed Technical details. Search covers product name,
  batch reference and batch ID; status, expiry, archived visibility and sorting remain client-side and
  do not refetch or change authoritative records.
- Extended the shared operational unit formatter to decode safe bytes32 and custom named units. For
  example, encoded `each` displays as `80 each`, custom `boxes` displays as `25 boxes`, and malformed
  values fall back to `units` while the raw value stays in Technical details. All 312 frontend tests,
  frontend type checking, changed-file formatting and the production build pass. Existing Vite
  bundle/directive warnings remain; no API, contract, environment, deployment or chain data changed.

## 2026-11-17 — Exact-balance product production recovery

- Fixed Manufacturer product confirmation when production consumes the final accepted unit at a
  location. New production still rejects only quantities greater than the exact bigint balance;
  confirmed-product readback now checks the product batch and its stored ingredient links before
  applying pre-transaction availability rules, so a legitimate zero remaining balance is retained
  as historical traceability rather than reported as insufficient stock.
- The product form keeps exact integer unit conversion, displays a locally known zero remaining
  balance when positive-stock queries omit the consumed batch, and treats a mined transaction with
  temporarily unavailable readback as confirmed/pending refresh. The creation action is removed in
  that state and Refresh records performs a read-only idempotent check without another MetaMask
  transaction.
- Regression coverage includes partial, exact and excessive API quantities, zero-balance product
  readback with preserved ingredient links, decimal conversion, duplicate-submission prevention and
  exact on-chain consumption. All 25 production-flow API tests, 308 frontend tests and 62 contract
  tests pass; monorepo type checking and the production build pass. The initial sandboxed Hardhat
  launch hit the known Windows `uv_os_get_passwd` error and the unchanged isolated suite passed
  outside that sandbox. No contract source, deployment, environment or chain state changed.

## 2026-11-16 - Consolidate company management

- Renamed the Admin Company credentials navigation/page to Manage companies. Individual permission editing now exists only inside the selected company Manage details; removed the separate Permissions sidebar entry, Access Control tab and company picker. Role permissions and the permission matrix remain separate.
- Existing /admin/permissions/companies and /admin/personal links resolve to Manage companies. The established /admin/credentials URL remains compatible. Preserved credential lifecycle actions and exact-wallet MetaMask confirmation, with no API/contract changes.
- Validation: ten relevant company permission/navigation/login tests and frontend type checking passed.

## 2026-11-16 - Individual permissions in credential management

- Added the existing individual company permission editor directly to Company Credentials Manage details, locked to the credential subject wallet. Extracted one shared component for the existing Access Control page and credential details; Allow/Deny/Inherit and explicit MetaMask confirmation use the same API/contracts. Role defaults remain separate.
- Normalize role names to exclude System Admin for both enum and display names; revoked/unregistered wallets cannot be selected. Added Refresh permissions for read failures and confirmed-transaction refresh recovery without resending.
- Validation: five relevant UI tests and frontend type checking passed; includes selected-credential wallet binding, confirmation before write and protected Admin handling. No API, contract, deployment or permission-state changes.

## 2026-11-17 — Compact Manufacturer ingredient-order detail

- Replaced the duplicated Manufacturer order-detail headings and generic stacked request card with
  one ingredient-led header, the shared responsive four-stage workflow timeline and a compact
  current-stage / next-action panel. Refreshing and viewing remain read-only.
- Consolidated authenticated ingredient, Supplier, quantity, fulfilment, route, shipment, receipt
  and company-evidence presentation into a compact summary and balanced detail panels. Shipment
  receipt actions appear only for a real linked shipment, while orders awaiting dispatch show an
  explicit waiting state. Wallets, location IDs, hashes and contract references remain inside
  collapsed Technical details.
- Reused the shared company avatar, catalogue image, badge, button, route timeline, alert and
  technical-detail components, including responsive horizontal-to-vertical timeline behaviour.
  Added focused shipment/no-shipment, evidence-separation, status-stage, image-fallback,
  company-name, route, quantity and read-only coverage. All 302 frontend tests, frontend type
  checking, changed-file formatting and the production build pass.

## 2026-11-16 — Distributor ingredient-delivery workspace

- Replaced the Distributor Ingredient deliveries route's plain arranged-order rows and generic
  shipment table with navigation-style status summaries, connected counted tabs, compact search /
  sort controls, expandable detailed filters and structured delivery cards using real ingredient,
  company, warehouse, route, timing and vehicle data. Cards use the shared responsive route timeline
  for Supplier → Distributor warehouse → Manufacturer without changing status calculations.
- Added a read-only review step before physical dispatch, with the shared responsive four-stage
  workflow timeline, company avatars, ingredient imagery, evidence state, explicit MetaMask notice
  and collapsed Technical details. Record dispatch now continues into a matching workflow screen
  with a compact Supplier-to-Distributor-to-Manufacturer route, separate pickup-to-receiving bar,
  conditional missing-location action, structured logistics fields and the existing validated
  MetaMask submission. Opening either step remains read-only and does not prepare or sign.
- Added focused coverage for delivery cards, names, quantity, image fallback, summary/tab filtering,
  expandable company/warehouse filters, status-dependent actions, safe timing fallbacks, responsive
  structure, conditional route actions, true and filtered empty states and transaction safety. All
  300 frontend tests, frontend type checking, focused formatting and the production build pass.

## 2026-11-16 — Consistent custody inventory presentation

- Aligned Distributor Ingredient custody with Supplier My ingredients using the existing compact
  summary cards, combined filters, remembered List/Grid selector, stable three-column grid,
  full-width list rows, authenticated catalogue images, company avatars, status badges and
  independent Show more/Show less interaction.
- Extended the already shared custody-inventory page for Distributor product, Supplier-owned and
  Manufacturer-owned custody records with role-specific wording while preserving their original
  API datasets, wallet scoping, quantity calculations, route parameters and read-only actions.
  Expanded rows use already-loaded data and keep wallets, batch IDs, position IDs and location IDs
  inside collapsed Technical details.
- Extracted only the genuinely shared inventory summary, view-toggle, fact and expand controls for
  Supplier and custody consumers. Added coverage for every shared consumer, view persistence,
  filter preservation, independent expansion and private-stock isolation. All 293 frontend tests,
  frontend type checking and the production build pass after rebuilding the shared workspace's
  generated declarations.

## 2026-11-16 - Admin approval without credential download

- Removed the automatic plaintext Company Role VC download and its helper from application approval. Renamed the approved-application action to Complete credential activation, preserving resumable registry writes. Successful issuance closes the dialog and tells Admin that the company accesses its credential through My Company Identity.
- Preserved encrypted credential storage/retrieval, existing exports/backups and holder recovery. No API, contract or key changes. Five application UI tests passed, including new/resumed approvals without file downloads; frontend type checking passed.

## 2026-11-16 - Registration document storage and review

- Fixed registration hashing filenames without uploading bytes. PDF/PNG/JPEG supporting document contents now participate in the applicant signature, undergo size/type/signature validation and are encrypted before IPFS pinning. Pinning failure prevents transaction preparation.
- Added owner/current-Admin review routes, sandboxed preview/download in Admin application details and company Profile, and pending-applicant review on Login. Added applicant-only legacy reattachment; saved sets cannot be overwritten and original application hashes are preserved.
- Files are stored in encrypted IPFS and an ignored encrypted local cache. No keys, credentials, contracts or old documents were changed. Historical hashes cannot recover missing document bytes.
- Validation: all 345 API tests and 262 frontend tests passed; shared/API/frontend type checks and root production build passed. Six new API security/storage tests and three document UI tests cover separate-company denial, current/pending-owner access, immutable legacy attachment, encrypted restart persistence, signature substitution, malformed/oversized files, storage failure and explicit preview. Tests use temporary encrypted stores and simulated IPFS; no real supporting documents were uploaded. Existing Vite chunk/directive warnings remain.

## 2026-11-16 — Resilient shipment QR image decoding

- Reproduced ZXing's message-less `NotFoundException` in `GridSampler.checkAndNudgePoints` for a
  dense downloaded 57-module shipment QR rendered at 10 pixels per module. The same unchanged
  payload decodes after nearest-neighbour downscaling, confirming an image-sampling failure rather
  than a payload, shipment or authorization problem.
- Hardened the shared QR image reader while retaining the original decode attempt. It now waits for
  image loading, flattens transparency onto white, retries bounded aspect-ratio-preserving sizes and
  a high-contrast variant, optionally uses `BarcodeDetector`, and releases all object URLs, images
  and temporary canvases. Camera scanning and post-decode chain, contract, shipment, recipient and
  status validation remain unchanged.
- Warehouse-arrival uploads now distinguish unreadable/corrupted images from malformed labels and
  shipment/chain/contract mismatches, and show the selected filename with **Shipment QR verified**
  before receipt confirmation is enabled. Added real generated PNG/JPEG/WebP and cleanup regression
  coverage; all 284 frontend tests, frontend type checking and the production build pass.

## 2026-11-16 — Unified transaction workflow details

- Standardized active order, ingredient-delivery, product-delivery, shipment-tracking and Retailer
  receipt details around the same responsive circular progress flow, compact summary, information /
  next-action panels and collapsed Technical details hierarchy.
- Shipment details now reuse one role-aware presentation for Supplier, Manufacturer, Distributor and
  Retailer routes. Existing QR verification, image upload, camera, MetaMask, evidence, inventory and
  role-specific controls are unchanged; the superseded duplicate shipment-detail markup was removed.
- Added focused Retailer receipt coverage. All 271 frontend tests, repository type checking and the
  production build pass. The repository-wide formatter still reports its existing unrelated baseline;
  every file changed for this UI update passes the focused Prettier check.

## 2026-11-16 — Ingredient photo review preview

- Replaced the Supplier ingredient-registration review's filename-only optional-image row with a
  local preview of the already selected file. The contained 200 × 150 px thumbnail shows the whole
  image, keeps the filename below it and returns to ingredient information through Change photo
  without clearing other form values.
- Object URLs are revoked on replacement and unmount. No-photo registration remains supported, and
  image validation, post-registration upload and blockchain registration behavior are unchanged.

## 2026-11-16 — Registration document-selection feedback

- Refined the shared registration document-upload card for all three required proofs and optional
  certifications. Empty cards retain upload guidance; valid PDFs/images show a checkmark, explicit
  **File selected** label, safe wrapping filename and Change file action; rejected files show a
  slot-local validation error without a success state.
- Added a live required-document counter that excludes optional certifications. Selection and
  replacement state survives review-step navigation, remains keyboard accessible and uses icons and
  labels in addition to color. Document storage and submission behavior are unchanged.

## 2026-11-16 ? Remove browser backend-key backup tools

- Removed the Admin audit backup panel, dialogs and dedicated frontend API client. No separate backup page/navigation route was found. Retained audit JSON/CSV exports and printing.
- Removed the dedicated POST /api/ssi/storage-key-backup route, controller, service methods and app secret-export/pin-check wiring after confirming no other workflow uses them. Retained server-only backup-format/pin-check helpers for operator use and existing backup compatibility.
- Preserved environment secrets, encrypted local stores, downloaded backups, credential issuance/verification, IPFS retrieval, SIWE and holder recovery. Added retired-endpoint and Admin audit UI regression coverage.
- Validation: all 334 API tests and 250 frontend tests passed; API/frontend type checks and production builds passed. Live local API returned 404 for both export and restore-check payloads on the retired endpoint. Existing Vite bundle-size/dependency-directive warnings remain. No secrets, encrypted stores or backup files were changed.

## 2026-11-16 — Windows compiler launch fix

- Confirmed Windows Application Control blocks the cached native Solidity 0.8.34 executable, causing Hardhat's compiler subprocess `spawn UNKNOWN` failure. Configured `preferWasm` for both build profiles on Windows, preserving the compiler version, viaIR and per-contract optimizer overrides. No node_modules edits or security-policy changes.
- Validation: forced compilation passed for 15 Solidity files with solc 0.8.34; all 61 contract tests passed (3 Solidity and 58 Mocha); contract TypeScript checking passed. No deployment, environment, account or chain-data change.

## 2026-11-16 — Encrypted SSI cache and separate storage/holder recovery

- Audited plaintext VC-store dependencies: Admin bootstrap and export use IDataStore queries. Moved the Veramo data plugin to an AES-GCM encrypted cache while retaining public DID/key metadata and existing encrypted issuer keys. Migrated the current local public store after encrypted write/read-back; verified zero readable credential/claim/presentation/message collections remain.
- Added authenticated registry-CID retrieval through the configured IPFS gateway for Company Identity, including fresh-session retrieval without a local VC journal/cache. Hash/wallet mismatches fail closed; an unavailable gateway does not silently use cached ciphertext. Existing manual cryptographic/lifecycle verification and SIWE login architecture remain separate.
- Added Admin Audit-report controls to download a portable scrypt/AES-GCM backend-key backup and upload it for restore/pinned-credential checks. No terminal or plaintext key export; only currently authorized Admin can use it. The backup excludes Pinata tokens, MetaMask and holder keys. Verification does not change configuration. No user-password backup is claimed before Admin download.
- Added migration/restart/preservation, encryption/wrong-key/tamper/gateway, same-wallet two-session SIWE retrieval, Admin backup-access and no-terminal UI tests. Extended holder recovery tests to sign a new bound selective presentation with the recovered key and reject an unrelated key. Automated Pinata tests use simulated HTTP with real encryption; live results are recorded separately.
- Added `docs/STORAGE_AND_RECOVERY.md` and optional backend `IPFS_GATEWAY_URL` configuration. Contracts, issued credential contents/IDs, roles, wallet records and stock are preserved. Public-media publishing and moving historical vehicle fields off-chain remain outside this storage-recovery stage.
- Validation: 25 SSI, 334 API and 251 frontend tests passed; root type checking and production build passed. Four backup-dialog mobile/desktop browser checks passed. Live read-only IPFS recovery matched 41 pinned credentials; 4 non-IPFS/unsupported references were skipped. Actual portable backup creation remains an explicit Admin UI download with the user's password, not a claimed automatic export.

## 2026-11-16 — Company-logo review hardening

- Required an applicant-wallet signature for every registration, including applications without a
  logo. The signed message binds the application ID and every submitted field, plus the validated
  logo digest when present. Signature and image-byte validation now finish before metadata or media
  persistence; rejected submissions leave no records. Identical retries are no-ops, while any changed
  signed input conflicts even if it reuses the same profile hash.
- Serialized the complete application-metadata JSON read–modify–write cycle per file while retaining
  temporary-file rename persistence. Concurrent saves through separate repository instances no longer
  lose either application, and existing records remain readable.
- Added shared company-branding state and media revisions. Replacing a logo updates My company
  identity and the workspace header immediately, uses the unchanged authenticated endpoint, bypasses
  an older in-flight media promise and preserves initials fallback. Pending/rejected visibility and
  exact active-application checks remain unchanged.

## 2026-11-16 — Application-bound company branding

- Added an optional Company logo field to registration, separate from supporting documents, with
  PNG/JPEG/WebP selection, 2 MB client guidance, preview, replace/remove and review-screen preview.
  Registration remains valid without a logo.
- Bound pending branding to the exact application ID, applicant wallet, profile hash and image
  digest using an applicant MetaMask signature. The API validates the actual image bytes, encrypts
  the media through the existing off-chain content store and exposes it only to authorized Admin
  application review until the same application becomes the stakeholder's active verified identity.
  Pending or rejected logos remain unavailable through normal stakeholder branding routes.
- Reused `CompanyAvatar` with initials fallback in workspace headers, company identity, catalogues,
  product/ingredient details, order and shipment lists/details, Admin application review and
  authenticated business traceability. Approved-company upload/replace behavior is preserved; no
  logo was added to the public QR page and no contract, credential claim or authorization rule changed.

## 2026-11-16 — Shared stakeholder record layouts and media loading

- Standardized stakeholder inventory lists/details, shipment summaries/details and real-state status
  timelines while retaining role-specific data, actions and API authorization. Manufacturer and
  Distributor inventory now share search/location filtering and quantity facts; Manufacturer,
  Distributor and Retailer shipment rows expose the important parties, route, quantity, ETA and
  status before a read-only detail review.
- Refined Manufacturer product creation and product detail hierarchy, added field-level validation
  and final review, and introduced a fail-closed unit formatter. Known `bytes32` `each` values render
  as units (including `123 units` and `MYR 12.00 per unit`); unknown units are never guessed and raw
  values stay in Technical details. Product orders now show fulfilment choice, and Retailer
  traceability leads with the selected product and batch reference.
- Moved Distributor product dispatch behind **View shipment**. Opening a shipment detail does not
  prepare or sign a transaction; confirmation remains explicit within the detail. Intake offers now
  use the shared icon timeline with the current real state, responsible party and next action.
- Reused `CatalogueImage` with lazy loading and explicit missing/denied/failed states. The existing
  authenticated API media mapping and authorization were already correct; inconsistent rendering
  came from independent duplicate reads and a generic fallback that hid transient/request failures.
  Identical concurrent media and workspace-state requests are now deduplicated without caching later
  refreshes or confirmed stock/shipment updates.
- Comparable six-file UI test runs remained effectively unchanged at 5.25 s before and 5.26 s after;
  deterministic request coverage confirms two simultaneous identical image/state reads now make one
  request instead of two, while a later refresh performs a fresh request. Full validation passed:
  255 frontend tests, repository type checking and production build. The existing QR-image upload
  issue was not changed. Live multi-wallet/chain workflow timing and narrow-screen visual review
  remain manual follow-up checks.

## 2026-11-16 — Fresh product custody-offer inventory fix

- Fixed Manufacturer custody offers for a newly created product batch whose custody inventory has
  not yet been initialized. The original product quantity is considered available only when the
  initialization event is verifiably absent, the authenticated holder is the Manufacturer and the
  selected pickup is the recorded production location.
- Initialized inventory now always uses its actual location balance, including zero. Failed
  initialization-history reads fail closed rather than treating a batch as fresh. Supplier custody
  offers keep their existing ingredient-availability path, and offer creation remains read-only.
- The Manufacturer offer form now shows the validated available units at the selected pickup using
  the existing logistics response. Regression coverage includes fresh 123-unit acceptance of 2,
  excess and wrong-location rejection, initialized zero/insufficient stock and unchanged Supplier
  behavior.

## 2026-11-16 — Single traceability flow

- Removed both direction buttons and their unused state/styles. The batch selector uses the available width; stage details and evidence requests remain accessible. Supplier/Manufacturer/Distributor use forward order, Retailer uses backward order.
- Added coverage for the single flow across all four company roles. Relevant traceability tests, frontend type checking and production build passed. No route/API/contract or data-access changes.

## 2026-11-16 — Exact sidebar selection and timed toasts

- Fixed Received/Sent requests highlighting together: sidebar links now match their exact destination instead of matching child URL prefixes. Added coverage for both directions across all four company roles.
- Set automatic toast dismissal to 4 seconds for success/info and 7 seconds for errors, retaining manual dismissal and inline error details. Fake-timer regression checks ensure messages stay visible until their deadline and then disappear.
- Focused frontend tests, type checking and production build passed. No chain, session, environment or dependency changes.

## 2026-11-16 — Consistent loading, feedback and navigation

- Reused LoadingIndicator for centered page loading across orders, catalogue, stock/custody, shipments, company identity, evidence, reports, administration and dashboard reads. Inline wallet/action spinners remain inline; full route loading uses the same spinner in its full-screen presentation. Replaced standalone skeleton/text-only loading states and added missing initial evidence loaders.
- Added shared dismissible success/error notifications with accessible announcements, duplicate suppression and responsive placement. Notifications remain visible above native modals and after closing them. Existing inline errors remain available. API/UI error formatting extracts safe human-readable messages and handles wallet rejection, stale nonce, insufficient funds and network failures without rendering RPC payloads, private URLs or raw JSON. Confirmed transaction messages remain separate from workflow completion; copy actions also report success/failure.
- Workspace modals now dismiss on backdrop clicks as well as Escape/Close; content clicks remain inside the modal. Workspace logout and confirmed company registration navigate to Login with replacement history. Sessionless workspace entry returns to Login. Logout uses a pending state to prevent an intermediate idle-state redirect before the logout call completes.
- Removed embedded order-direction/back navigation from company-proof management under Sent requests and corrected outgoing proof links from Distributor delivery and Supplier evidence screens. Product shipment links now select the product destination. Supplier traceability has only forward stages; Retailer has only backward stages. Existing API company access boundaries remain unchanged.
- Validation: full frontend suite, frontend type checking and production build pass; see `docs/UI_REFINEMENT.md` for final counts. Browser review passed 192 canonical page/viewport checks and 12 centered-loader/notification/native-modal checks at 320/768/1440px using isolated synthetic responses. No live chain transactions, deployments, dependency or environment changes.

## 2026-11-16 — Separate Received and Sent request contents

- Removed incoming company-proof presentation controls from Manufacturer and Retailer sent ingredient-evidence lists. Incoming company-proof responses remain managed in Received requests; Sent retains outgoing evidence review/verification actions.
- Fixed sidebar request pages to their selected direction and stopped the Supplier Received ingredient section from loading unrelated sent-company-proof data. Existing standalone legacy request views remain compatible.
- Added regression coverage for fixed sidebar directions, Supplier received-only reads and removal of incoming proof controls from sent evidence. Frontend type check, focused tests and production build passed. Login, proof verification and backend authorization are unchanged.

## 2026-11-16 — Role workflows, pickup planning and bidirectional traceability

- Replaced per-page guidance drawers with distinct sidebar destinations: orders by direction, received/sent information requests, custody offers, warehouse arrivals and ingredient/product deliveries. Retailer has product-only shipments; Admin retains company/permission/discrepancy/audit tools. Added order progress and the current next action; overview quick actions remain.
- Added participant-bound encrypted custody offers for Supplier ingredients and Manufacturer products. Assigned Distributor accepts/rejects and schedules pickup before the original sender records physical handoff. Existing exact-QR receiver receipt and stock guards remain authoritative; ingredient receipt records warehouse acceptance and physical arrival as explicit sequential confirmations. No offer or plan credits inventory. Current participant roles, source registration block/deployment binding, routes, integrity, expiry and ownership are checked.
- Reused existing Company Role proof signing, verification and DIDComm for custody-offer sender proof. Bound it to exact offer, batch and participants without inventing on-chain attestations. A requested valid proof is a prerequisite for progression, not automatic acceptance. Added accepted-carrier direct pickup planning; both product and ingredient physical pickup preparation fail closed without a plan.
- Added authenticated bidirectional traceability from current batch links and shipment/receipt events, role-scoped roots, clickable stages and exact-context ingredient-evidence actions. Missing stages are explicit. No confidential inventory, encrypted records, unrelated source fields or signature-verification claims are inferred from the graph.
- Registration collects the initial location name; Profile registers company locations/Distributor warehouses, resumes interrupted warehouse registration and edits owner-only display labels. Original on-chain location IDs/names remain available. Warehouse selection is available when requesting already-received stock; supplier demand projections exclude custody orders to avoid double deductions.
- Added focused API/UI tests for offers, pickup, source/route substitution, expiry, privacy, proof context, traceability, profile ownership, scan-only receipt and failed-service retry. Manual guide: `docs/testing/ROLE_WORKFLOWS_TEST_GUIDE.md`. Browser review passed 192 canonical role/public page checks at 320/768/1440px with isolated synthetic responses. Final suite/build results are recorded in `docs/UI_REFINEMENT.md`.
- No dependency/environment change, live account/ingredient mutation, contract redeployment, commit or push. Earlier pending ProductDelivery deployment/preservation limitations remain; this stage does not reset live records. Offers/plans are server-decryptable off-chain prototype coordination, not on-chain reservations. Multi-wallet/camera testing remains necessary.

## 2026-11-16 — Workspace usability and responsive layout refinement

- Grouped all five role sidebars into task sections while preserving existing routes. Added role-specific overview quick actions and collapsed page guidance. Removed repeated authorized-network banners, improved secondary-text contrast and made the shared content area use available screen width.
- Improved mobile navigation with Escape dismissal, focus containment/restoration, background scroll locking and an inert main area while open. Added wallet-copy feedback, accessible selected-state buttons and larger mobile touch targets. Tables scroll within their own keyboard-accessible regions.
- Shortened order, shipment, custody and information-request introductions; separated company-proof direction guidance; clarified ingredient/product delivery sections and progress. Product creation now groups product details before production-location/received-ingredient selection. Identity status and verification precede collapsed optional logo and signing settings. Audit scope remains visible with detailed provenance available on demand.
- Refined Admin application review/filtering, used actual available company names and fixed the disabled Review button. Empty shipment searches now explain that no matches were found instead of showing an empty table. Existing confirmations, privacy checks, credential verification and transaction behavior are retained.
- Validation: 210 frontend tests passed; frontend type checking and production build passed. Browser checks use isolated synthetic responses, not live blockchain transactions: all role/public pages at 320/768/1440px plus expanded forms/dialogs at 320/375/768/1024/1440/1920px and ingredient/product delivery panels in both themes. See `docs/UI_REFINEMENT.md` for coverage and limits. Existing bundle-size/dependency-directive build warnings remain.
- Updated README. No environment, dependency, API, contract, deployment or live record changes were made for this UI refinement. Prior unrelated work remains intact; no commit or push.

## 2026-11-15 — Manufacturer → Distributor → Retailer product fulfilment

- Implemented Retailer product requests with receiving locations, Manufacturer approve/reject and two fulfilment choices: request a direct Distributor carrier with accept/decline and scanned physical pickup, or reserve sufficient already-received exact-product stock at one Distributor location. Manufacturer → Distributor → Retailer progress, explicit vehicle/actual-time/ETA confirmation, pickup QR and final shipment QR, and Retailer scanned receipt use the existing theme and responsive components. Added Manufacturer Custody inventory and Retailer Shipments navigation. Product creation, ingredient delivery, MetaMask/SIWE and credential issuance are unchanged.
- Added a CustodyTransfer-created ProductDelivery coordinator so Orders/IngredientDelivery remain below deployment limits. Child-only inventory callbacks enforce location/holder ownership, atomic custody reservation, no mixed/double fulfilment, current participant/source authorization and replay protection. Direct pickup debits/reserves Manufacturer stock and records the assigned Distributor as carrier/dispatch confirmer without creating Distributor warehouse stock. Final stock-ledger sender remains Manufacturer for direct mode; existing generic Manufacturer → Retailer transfers remain prohibited. Custody dispatch does not debit Manufacturer again. Only intended Retailer receipt settles stock and completes delivery.
- Added explicit cancellation/expired-reservation release before dispatch, with exactly-once refunds. Dispatched deliveries use receipt/discrepancy reconciliation instead of generic automatic-restock cancellation/rejection; Admin reconciliation cancellation closes the coordinator too. Fixed receipt timestamp ordering so the coordinator records the actual submitted receipt time atomically. Supplier/Manufacturer delivery proof sessions now derive and check the actual presenter role, reuse existing signed Company Role credentials and browser-held selective proofs, and remain bound to the assigned carrier/order/current credential. All proof management stays under Information requests.
- Added product actions/capability discovery to the Orders API and dynamic child ABI lookup. Actual assigned carriers can read their product orders/shipments, without private buyer/seller notes. Manufacturer custody visibility is limited to its own products; Distributor inventory remains wallet-scoped. Added real-contract gateway carrier-read coverage, cryptographic Supplier/Manufacturer proof tests, stock/QR/ownership/expiry/cancellation checks and explicit UI selection/scan/decision tests. Added `docs/testing/PRODUCT_DISTRIBUTOR_RETAILER_FLOW.md`; updated README, project decisions/context and API/contract guidance.
- Validation: 304 API tests, 200 frontend tests and 61 isolated contract tests passed. Contract build, repository type checks and production builds passed; existing bundler size/directive warnings remain. Orders/ingredient deployment limits remain enforced; CustodyTransfer and ProductDelivery deploy normally under Ethereum size limits, without unlimited-size settings.
- Deployment remains pending. The local preservation helper's read-only preflight detected newer live ingredient history (`arrangeFromCustody`, `dispatchCustodyOrder`, `receiveRoadShipment`) and stopped before writes. Replaying historical actual departure before a newly mined approval/arrangement is invalid; no timestamps, current ingredients, temporary accounts, custody/received balances, `.env` or live contracts were reset/replaced in this stage. Enabling the feature on that running dataset needs an expanded preservation-aware migration. No public deployment, commit or push was performed.

## 2026-11-15 — Redeployed local two-mode suite and preserved test records

- User explicitly authorized redeployment and root environment updates while retaining ingredients and temporary accounts. Verified loopback Hardhat chain 31337 without resetting it. Added a restricted, dry-run-by-default standalone redeployment helper; it uses unlocked local test signers, never wallet private keys, new credentials, external uploads or storage/code patching. Unsupported source activity aborts before deployment. Old contracts, Ignition journals and encrypted application/credential/messaging records remain intact.
- Deployed a fresh complete suite and replayed 23 supported original transactions, preserving the ingredient's original ID, hashes/CIDs, dates, quantities/unit/status and Supplier; the physically received 12-unit Distributor custody balance; three location IDs/owners; original approved order ID/details; four company applications and credential records; Admin and four active temporary accounts. Verified 25 source/target state comparisons before editing the seven root `.env` registry addresses. Replay creates new blockchain recording/approval times; original history remains on the old deployment.
- The completed custody intake's two expired proof request/attestation transactions were not replayed as new proof verification. Their original historical records remain on the old child; no credential signature, hash, validity or supporting content was changed. Subsequent proof requests must follow normal fresh challenge/verification rules. Regenerate locator QR labels for the new registry addresses.
- New addresses: StakeholderRegistry `0x70e0bA845a1A0F2DA3359C97E0285013525FFC49`; CredentialRegistry `0x4826533B4897376654Bb4d4AD88B7faFD0C98528`; EvidenceRegistry `0x0E801D84Fa97b50751Dbf25036d067dCf18858bF`; IngredientRegistry `0x8f86403A4DE0BB5791fa46B8e795C547942fE4Cf`; ProductRegistry `0x5eb3Bc0a489C5A8288765d2336659EbCA68FCd00`; CustodyTransfer `0x809d550fca64d94Bd9F66E60752A544199cfAC3D`; SupplyChainOrders `0x4c5859f0F772848b2D91F1D83E2Fe57935348029`. The automatically deployed delivery child reports fulfilment policy 2. Standalone migration manifest: `.tracechain/migrations/2026-11-15T12-20-12-347Z/manifest.json`; this is not an Ignition journal.
- Confirmed real SIWE authorization through the application for Admin, Manufacturer (`0x7099…79C8`), Supplier (`0x3C44…93BC`), Distributor (`0x90F7…b906`) and Retailer (`0x15d3…6A65`). All four Company Identity endpoints returned Active. Supplier ingredient API returned its original batch with decrypted metadata; Supplier/Distributor retained their custody views. Manufacturer/Supplier retained the original order and two-mode capability is true.
- The running API initially retained its old environment. Triggered its development watcher using only server-file mtime, without changing source content or stopping the chain. Confirmed the actual port-3000 API now uses the new Orders address and reports both delivery modes. Existing browser sessions need sign-in after the watcher reload. Contract TypeScript checks and the helper dry run passed; actual migration and application acceptance checks passed. No public deployment, commit or push occurred.

## 2026-11-15 — Supplier-selected direct or custody ingredient fulfilment

- Changed normal Manufacturer ingredient requests to ask the Supplier first, without selecting a Distributor warehouse or reserving custody at placement. Manufacturer chooses its receiving location; Supplier separately approves/rejects, then chooses direct carrier delivery or sufficient existing custody. Preserved explicit earlier custody orders and their reservation-at-placement semantics. Fixed request-only transaction selection so supported ingredient delivery requests are not overwritten with generic requestInterest calldata.
- Reused the direct carrier request/accept/decline, Supplier VP, camera/image QR pickup and Manufacturer receipt flow. Distributor Shipments now exposes direct offers separately from custody intake and warehouse dispatch jobs. Approval/assignment alone does not debit origin stock; direct pickup debits it once. A declined carrier reopens Supplier selection before the original 48-hour deadline, without extending it.
- Added `IngredientDelivery.fulfilmentPolicy() = 2` and owner-only `arrangeFromCustody`: after approval and before carrier assignment/deadline, require sufficient received/unreserved exact-batch stock at one warehouse, validate Manufacturer receiving-location ownership, reserve atomically and arrange the Distributor dispatch job. Reject shortages, wrong parties/locations/batches, conflicting reservations and double/mixed fulfilment. Existing dispatch and receipt accounting are reused; Supplier stock is never debited a second time for custody fulfilment.
- Added API preflight checks and capability reporting; Supplier sees only eligible owned custody positions. Manufacturer catalogue reports Supplier and custody availability separately. Carrier receives only a validated destination projection/label from the request metadata, without buyer/seller private notes. Tracking and final stock credit retain existing role/ownership and scan controls. No login, credential issuance or proof-consent behavior changed.
- Added `docs/testing/TWO_MODE_INGREDIENT_DELIVERY.md`, updated README, source-of-truth decisions/context and API/contract guidance. A fresh complete-suite deployment is required for custody selection after approval; no running network, environment, deployment journal or wallet registration was changed automatically. Direct delivery continues to use its order-bound pickup/receipt records; it does not fabricate a warehouse RoadShipment. Full-order custody selection currently uses one warehouse, with no mixed modes or multi-warehouse split.
- Validation: 300 API tests, 197 frontend tests and 56 isolated contract tests passed. Contract build, repository type checks, production builds and diff whitespace checks passed; existing bundler size/directive warnings remain. Orders runtime is 24,166 bytes and delivery runtime is 23,553 bytes; Orders initcode plus its five constructor addresses is 48,960 bytes, within Ethereum's limit with little remaining headroom. No live transactions, chain reset, commit, push or public deployment were performed. Real MetaMask/camera checks follow the new manual guide after deployment.

## 2026-11-15 — Company ownership and cross-company access review

- Scoped operational API records to the authenticated wallet, retaining actual transfer/evidence participants and existing Admin inspection. Manufacturer owned-product grids and direct detail references also enforce the recorded Manufacturer; another Manufacturer's product cannot become manageable just because it appears in a mixed gateway response. Orders catalogue projections preserve intended buyer discovery while excluding unrelated management records.
- Added API ownership/participant checks before order and logistics transaction preparation or private workflow writes: proposals, closure, evidence linking, recall, product/ingredient dispatch, warehouse decisions, registration, vehicle updates, scanned receipt and rejected-stock return. New order receiving locations must belong to the authenticated buyer; buyer role checks precede storage. Existing contract simulations remain in place.
- Evidence inbox/detail/review reads recheck exact live registry participants and workflow binding before private reads. Inbox context is explicitly whitelisted. Supplier ingredient metadata must match the current owner, hash, credential and CID before decryption, including after a reused batch ID. Unrelated authenticated companies receive only the public traceability projection; owners, actual custody participants and authorized Admin retain technical inspection.
- Reviewed existing credential self-access, company proof participant checks, DIDComm recipient/thread isolation, custody inventory and role routing. Added same-role substitution, foreign product detail, foreign receiving location, wrong shipment recipient, owner/custodian success, stale workflow and metadata isolation regressions. Added `docs/OWNERSHIP_ACCESS_REVIEW.md` with the resource policy, exceptions and a two-company manual test flow; updated README.
- Validation: 290 API tests and 194 frontend tests pass; repository type checks and production builds pass. Existing bundle-size/dependency-directive warnings remain. No contracts were edited for this review, and no deployment, environment change, live transaction, commit or push was performed. Restart/rebuild API/web; no additional deployment is required for these application checks. Public blockchain state/events remain readable outside the app. This review is not a formal security audit; multi-wallet browser verification remains a manual check.

## 2026-11-15 — Private custody pages and centralized company proof requests

- Restricted serialized Orders inventory on the API: a Distributor receives only its own custody positions; Suppliers see only their own supplied batches in custody. Other Distributors' private positions are also excluded from catalogue and product-location projections. Manufacturer ordering retains a minimal public availability summary, without full physical/reserved inventory totals. Existing authorized administrator reads remain unchanged. Public blockchain records are not made confidential by these application checks.
- Added a standalone Custody inventory route for Supplier and Distributor, separate from shipment/transfer tabs, with search, ingredient/product categories, authorized item detail URLs, quantities, reservations, location balances and related shipments. Supplier detail access is limited to its own supplied batches. Shipments no longer embeds inventory controls or inventory rendering.
- Added Information requests navigation for all five stakeholder workspaces. Company credential proofs have participant-filtered Received/Sent tables and context-specific management for custody/delivery, quantity orders and ingredient information. Shipment and ingredient response screens link to the central manager; existing holder signing, cryptographic verification, DIDComm transport and ingredient evidence controls are reused. No login, issuance or contract permissions were changed.
- Added a read-only proof-workflow listing to the existing JSON repository and `GET /api/orders/information-requests`, returning safe request metadata only. Updated Supplier/Retailer canonical Information requests URLs with backward aliases. No SQL/database, contract change, deployment, environment edit, live transaction, commit or push was introduced.
- Validation: 256 API tests and 193 frontend tests passed, including cross-Distributor inventory response checks, Supplier ownership, foreign detail URLs, minimal Manufacturer availability, central inbox filtering, stale/reset-chain proof contexts, linked proof management and explicit verification. Root type checks and production builds passed; existing bundler size/directive warnings remain. Restart/rebuild API/web for the new access filters and routes; no additional contract deployment is required.

## 2026-11-15 — Onboard four test wallets to the newly configured registries

- Restored the requested Manufacturer, Supplier, Distributor and Retailer wallets against the current local chain-31337 StakeholderRegistry (`0xc6e7DF5E7b4f2A278906862b61205850344D4e7d`) and CredentialRegistry (`0x59b670e9fA9D0A427751Af201D676719a970857b`). Reused verified, locally encrypted credentials; the normal login resolver confirmed AUTHORIZED with each expected role. No external uploads, private-key imports, deployment, reset or environment edits were performed.

## 2026-11-15 — Role-specific custody review and Supplier-arranged delivery

- Implemented the confirmed workflow: Supplier sends stock to Distributor custody; Distributor separately requests/verifies Supplier Company Role VP, accepts or rejects custody, then scans and confirms physical receipt. Acceptance alone credits nothing. Rejection leaves stock return-pending; only the original Supplier's scanned physical-return confirmation restores availability, exactly once. Partial rejection/return after acceptance remains outside this narrow flow.
- Manufacturer quantity requests still reserve actual received custody stock at placement. After approval, the Supplier explicitly arranges delivery from its order detail. Only then does a dispatch job appear for the Distributor; arbitrary ingredient/order selection and ingredient onward-transfer controls are removed. The Distributor records vehicle/actual departure/ETA against the order's bound batch, warehouse and Manufacturer location. Contracts reject unapproved, unarranged, expired, wrong-party and backdated-before-arrangement dispatches.
- Supplier now uses Sent shipments / Send to custody; Distributor uses Custody & deliveries / Product transfers, with different headings and actions. Supplier shipment-bound company proof reuses existing holder signing, verification and DIDComm services, with exact sender/recipient/reference authorization. Login and credential issuance are unchanged.
- Removed manual QR entry from current Shipments, legacy ingredient handoff and product receipt scanners. Camera/image upload unlocks receipt confirmation; receiving parties do not get sender QR-print actions. Invalid QR, wrong deployment/reference, unauthorized actor, stale requested proof and replay remain blocked. QR scanning is a UI entry restriction, not cryptographic evidence of physical arrival.
- Added `reviewPolicy() = 1`, custody decisions, Supplier arrangement and original-Supplier return guards to the delivery child. Updated complete-suite deployment is required; current network, addresses, environment, credentials and registrations were not changed. Orders runtime 24,166 bytes/init 47,884 and delivery runtime 22,635 remain within Ethereum limits. Updated README/API/contract context and the manual warehouse flow guide.
- Validation: 249 API tests, 185 frontend tests and all 53 isolated contract tests passed. Repository type checking and production builds passed; existing bundle-size/dependency-directive warnings remain. No commit, push, chain reset or public deployment occurred; real-device/MetaMask testing requires the updated deployment.

## 2026-11-15 — Prevent unselected product transfer crash

- Guarded the dispatch-location filter when no product stock matches the selected batch. Manufacturer transfer forms and Distributor product transfers now render with no eligible dispatch locations and keep submission disabled until stock is selected, instead of reading `locations` on undefined stock.
- Added regressions for empty selection, a stale/missing batch ID and switching Distributor transfers to Products. All 7 shipment workspace tests, frontend type checking and production build passed; existing bundler warnings remain. No contract or deployment changes are required.

## 2026-11-15 — Restore requested test stakeholders

- Ran the existing local-only onboarding helper for the requested Manufacturer, Supplier, Distributor and Retailer wallets, preserving their existing signed, locally encrypted credentials. Completed any missing local registrations and confirmed AUTHORIZED with the expected role through the normal login authorization resolver for all four on chain 31337. No IPFS uploads, private-key imports, deployment, chain reset or environment changes were performed.

## 2026-11-14 — Streamline Supplier custody dispatch and stakeholder inventory visibility

- Updated Supplier ingredient dispatch to custody inventory:
  - Removed the receiving location selector when a Supplier dispatches ingredients to a Distributor warehouse. Suppliers now simply select the authorized Distributor; the destination is automatically bound to the selected Distributor's registered warehouse.
  - Removed the vehicle registration requirement for Supplier custody dispatches. Suppliers dispatch to custody inventory without recording a vehicle number.
  - Added support for the Distributor to record the vehicle registration number upon receipt confirmation or update it after acceptance using `setShipmentVehicle`.
- Enhanced custody inventory visibility for Suppliers:
  - Updated the Custody Inventory view to clearly display which stakeholder (Distributor/custodian) holds custody of the Supplier's ingredient batches across warehouses, with custodian badges, company names, warehouse names, and search filtering across stakeholders.
  - Enriched custody positions in `orders.service.ts` with verified distributor and supplier company names, enabling Suppliers to inspect their custody stock across different stakeholders in both Shipments and Ingredient batch details.
- Contract updates in `IngredientDelivery.sol`:
  - Allowed optional vehicle strings in `dispatchToWarehouse`.
  - Added `receiveRoadShipmentWithVehicle` and `setShipmentVehicle` allowing the Distributor to record or update the vehicle registration upon or after physical receipt.
- Validation: all 51 contract tests, 85 orders API tests, and 177 frontend tests passed; monorepo typecheck and production builds passed cleanly.

## 2026-11-14 — Register temporary local test stakeholders

- Ran the local onboarding helper for the four requested wallets:
  - `0x70997970C51812dc3A010C7d01b50e0d17dc79C8`: `MANUFACTURER`
  - `0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC`: `SUPPLIER`
  - `0x90F79bf6EB2c4f870365E785982E1f101E93b906`: `DISTRIBUTOR`
  - `0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65`: `RETAILER`
- Verified and reused existing signed, locally encrypted Company Role credentials and completed application/registration against the configured local chain-31337 registries.
- The normal login authorization resolver confirmed `AUTHORIZED` with the expected role for all four wallets. No private keys, IPFS uploads, chain reset, or environment modifications were performed.

## 2026-11-13 — Clarify Distributor selection and shipment legs

- Updated the unified Shipments workspace so a Supplier must select an authorized on-chain Distributor before selecting a receiving warehouse. Warehouse choices are filtered to that Distributor, and the dispatch route makes the Supplier → Distributor handoff explicit.
- Removed the legacy Distributor Incoming shipments screen from workspace routing and exports. Distributor, Supplier and Manufacturer now use the unified Ingredient/Product Shipments and Transfers views, with separate status labels for the two ingredient shipment legs.
- Validation: web typecheck passed and all 177 frontend tests passed.

## 2026-11-13 — Restore requested local test stakeholders

- Ran the existing local-only onboarding helper for the four requested wallets, in order: Manufacturer, Supplier, Distributor and Retailer. Reused cryptographically verified, locally encrypted Company Role credentials and completed any missing registration against the configured localhost chain 31337. The normal login authorization resolver confirmed AUTHORIZED with the expected role for all four. No private-key imports, IPFS uploads, chain reset, deployment or environment changes were made.

## 2026-11-13 — Warehouse-first custody, reservations and unified shipments

- Implemented Supplier warehouse stocking, Distributor physical-receipt custody and Manufacturer orders limited to that warehouse's received, unreserved stock. Reservation occurs atomically at placement, per the user's answer; rejection/expiry releases undispatched amounts. Supplier remains seller and is debited once at initial dispatch. Manufacturer receipt alone credits production inventory; existing multi-ingredient production and optional evidence remain.
- Added on-chain road shipment/order references, original batch/unit, locations, vehicle, actual departure/receipt times, ETA, separate block recording times, sender, partial totals and product location balances. Parent source validation delegates to its immutable child to preserve deployment limits: Orders runtime 24,022 bytes (init 44,667), IngredientDelivery runtime 19,600 and CustodyTransfer runtime 17,626. One-time wiring requires a fresh complete suite; current deployment/environment are unchanged.
- Added responsive themed Ingredient/Product Shipments, custody inventory, approved orders ready to dispatch, Supplier/Manufacturer/Distributor Transfers, warehouse/location setup, camera/image/link QR validation and explicit physical confirmation. Old Distributor orders/incoming/ingredient-delivery links redirect to Shipments. Details distinguish Distributor storage from production origin. Custodians cannot read confidential buyer/seller notes, including before Supplier approval.
- Existing SIWE login, credential issuance, holder-signed company evidence, legacy records and product reconciliation remain separate. Manual setup/test guide: docs/testing/WAREHOUSE_CUSTODY_FLOW.md. Ingredient shortage/returns/warehouse relocation still need dedicated reconciliation UI. No live transactions, reset, account registration, secret output, commit or push were performed.
- Validation: 247 API, 177 frontend, 43 shared and 23 SSI tests passed; all 51 contract tests (48 Mocha + 3 Solidity) passed with Ethereum size enforcement. Root type checks and production builds pass. Existing bundler size/directive warnings remain. Phone/MetaMask acceptance testing still requires the new deployment.

## 2026-11-12 — Distributor delivery navigation

- Removed Distributor Browse & requests navigation, retained Ingredient deliveries and existing finished-product shipment/inventory/transfer pages, and redirected old `/distributor/orders` links to the delivery-management page while preserving query parameters. Distributor screen routing now uses management mode even for old internal orders links; no backend or contract permissions were changed.

## 2026-11-12 — Restore four requested local stakeholder accounts

- Re-ran local onboarding for the requested wallets, mapped in order to Manufacturer, Supplier, Distributor and Retailer. Verified and reused their existing signed, locally encrypted Company Role credentials and application profiles; completed any missing on-chain onboarding against the configured chain-31337 registries.
- The normal login authorization resolver confirmed AUTHORIZED with the requested role for all four wallets. No private wallet keys were imported, no IPFS upload or public-chain transaction occurred, and existing credentials, expiry dates, deployment addresses and unrelated work were preserved. Resetting the local chain removes its registrations again.

## 2026-11-12 — Distributor-assisted ingredient delivery

- Implemented the user-requested Supplier → Distributor → Manufacturer handoff with the user-selected 48-hour assignment deadline (capped by request expiry), explicit Distributor acceptance/withdrawal, scanned pickup and Manufacturer scanned/partial receipt. Supplier approval creates the printable QR prompt; only physical pickup allocates source stock, and received quantities are credited without double debit. Missed deadlines cancel effectively through contract reads/action guards; optional expiry finalization records a transaction/event without inventing a timer service.
- Added an automatically created IngredientDelivery child contract, module discovery through Orders, direct actor/role/permission guards, events, challenge/hash proof attestations, request-bound QR validation on both client/API, responsive theme-matched tracking and a Distributor Ingredient deliveries page. Existing SIWE login, finished-product custody, optional Ingredient evidence and legacy receipt records are preserved. Contracts are not deployed or environment addresses changed automatically.
- Reused actual Company Role VC verification, authority-derived selective proofs/full-disclosure fallback, participant-held holder signing and backend DIDComm authcrypt for optional Distributor-requested Supplier company evidence. Proof, acceptance, pickup and receipt remain separate. Interrupted proof-request signing can resume the same challenge; expired proofs can be renewed. Cross-company routes hide unrelated order notes/decision reasons.
- Added contract, QR, API/UI, current-authorization/expiry/replay and real browser-signer + authority-signed Supplier VC integration regressions. Deployment, stock arithmetic, phone/local URL setup, manual test steps and current exception-flow limitations are documented in docs/testing/INGREDIENT_DISTRIBUTOR_DELIVERY.md.
- Final validation: 239 API tests, 172 frontend tests, 39 shared tests, 23 SSI tests and all 47 isolated contract tests passed; repository-wide type checks, root production builds and the final frontend build passed. API/frontend full-suite runs used four workers to avoid host oversubscription. The real proof test follows the actual clock for browser key-binding JWTs instead of freezing time before signing. Orders runtime is 24,522 bytes and the delivery module runtime is 7,631 bytes, below the enforced Ethereum size limit. Existing chunk-size/dependency-directive build warnings remain. No live-network deployment, account re-registration, commit or push was performed.

## 2026-11-12 — Merge Supplier inventory and request design

- Resolved six merge conflicts by retaining the incoming compact Supplier ingredient inventory, request review dialogs and document-assisted registration alongside the existing Manufacturer physical receipt controls, Supplier remaining-stock projections and partial/full receipt statuses. Combined both branches' confirmed decisions and progress records without adding an architectural decision.
- Preserved both navigation and stock regressions, added receipt-status coverage for the redesigned inbox, and installed the already-declared document-extraction dependencies. No commits, deployments or live-chain writes were performed.
- Validation: 161 frontend tests, 72 Orders API tests and 10 document-extraction API tests passed, along with repository-wide type checks, root production builds and whitespace checks. Existing bundler warnings remain. Conflict resolutions are staged; the merge commit is left to the user.

## 2026-11-12 — Product detail QR configuration error

- Added the missing public application origin to the ignored local root environment for browser testing. Production labels still require an explicitly configured, externally reachable origin; no automatic production URL is invented.
- Fixed Manufacturer product-detail metadata loading to catch synchronous QR configuration failures as well as asynchronous resolver failures. The existing QR section reports configuration errors while on-chain product records and ingredient navigation remain usable.
- Added regressions for missing QR configuration, resolver outages and successful metadata/QR rendering. No contract changes or redeployment are required; restart Vite to pick up environment edits.

## 2026-11-12 — Supplier remaining stock after ingredient requests

- Added Supplier-only stock projections to authenticated Orders state and displayed them in owned ingredient cards and Supplier order details using the existing theme and responsive layout. Values come from registered batch balances and current on-chain request decisions, batch bindings, expiry and confirmed received quantities, with exact bigint arithmetic.
- Show current stock, pending demand, approved quantities awaiting receipt, remaining after open requests and any demand shortfall. Rejecting, expiring or completing a request removes its outstanding demand. Partial receipts count only the unreceived remainder, avoiding double deductions. Legacy physical orders already reserving stock are excluded, and legacy multi-batch requests without a trustworthy binding show an unavailable projection rather than guessed stock.
- This is a read-only demand estimate: requests/approvals still do not reserve or transfer stock. Manufacturer physical receipt continues to debit Supplier stock atomically. No contracts, credentials, keys, root environment or live-chain records were changed.
- Validation: Supplier demand arithmetic and privacy regressions, ingredient-card/order-detail integration, full frontend suite, root type checks and production builds. Existing dependency directive/chunk-size build warnings remain. Manual receipt/partial-receipt/shortfall checks are documented in `docs/testing/MANUFACTURER_REQUESTS.md`.

## 2026-11-12 — Receipt preparation on an idle local chain

- Reproduced the Manufacturer receipt conflict using read-only calls: the latest local block predated wall clock by over two minutes, so latest-state staticCall rejected the actual receipt timestamp as future. The identical receipt succeeds against pending state and normal gas estimation. Order approval, location and stock were valid.
- Changed the Orders gateway preflight to pending-state simulation. Kept the supplied receipt time, contract future-time checks, role/location/stock validation and explicit wallet confirmation; no clock clamping, manual mining, contract change or running-chain transaction was performed.
- Added an isolated end-to-end gateway regression with a receipt later than the latest block, asserting that preparation preserves the timestamp and neither mines nor credits stock. Validation: 65 Orders API tests, 19 scoped contract tests, API build and API/web/contracts type checking passed. No redeployment is required for this API-only fix.

## 2026-11-12 — Optional ingredient evidence after receipt

- Updated the user-confirmed production rule: confirmed received ingredients can be selected and consumed without requesting or accepting an Ingredient presentation. The API and receipt-backed ProductRegistry path no longer gate production on accepted evidence; valid ingredient/credential lifecycle, Manufacturer permission, owned production location, available received quantities and atomic deductions remain mandatory. Existing optional evidence request, verification and acceptance flows are unchanged and no verification result is fabricated.
- Added a production-purpose ingredient query that requires REGISTER_PRODUCT instead of REQUEST_EVIDENCE and does not load evidence acceptance. The product form lists received balances directly, supports multiple unverified-by-presentation inputs and keeps stock/unit validation. Legacy integrations with no receipt ledger preserve their previous security gate.
- Added ProductRegistry.receivedProductionPolicy and a preparation-time capability check with a specific deployment-update error. Existing deployed bytecode is unchanged; this policy requires the updated full suite with fresh deployment ID/addresses because the existing contract wiring is configured once. Existing accounts, credentials, keys, .env and running chain are untouched.
- Validation: 139 frontend tests, 211 API tests, 39 isolated contract tests, root type checks and production builds passed. Tests include no evidence permission/query, production without any Ingredient evidence request, unchanged evidence status, rejection before physical receipt, quantity limits and recall blocking. The first compiler process failed to start; retry compiled and passed the complete suite. Existing bundler warnings remain.

## 2026-11-12 — Register four local test stakeholder roles

- Re-ran local restoration at the user's follow-up request after the optional-evidence changes. All four existing signed test credentials were verified and all four wallets again passed normal login authorization against the currently configured local registry; no IPFS uploads, public transactions, key changes or configuration changes were made.

- Registered the user-listed wallets in order as Manufacturer (0x70997970C51812dc3A010C7d01b50e0d17dc79C8), Supplier (0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC), Distributor (0x90F79bf6EB2c4f870365E785982E1f101E93b906) and Retailer (0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65) against the currently configured local chain-31337 registry, where all four were unregistered.
- Reused the existing Manufacturer/Supplier credentials and encrypted application profiles without overwriting history. Issued and verified synthetic temporary Distributor/Retailer Company Role credentials, encrypted them locally and completed application/credential registration and approval using unlocked local accounts. New credentials expire after approximately 30 days; existing credential expiries were preserved.
- The normal GatewayLoginAuthorizationResolver returned AUTHORIZED with the correct role for all four accounts. No wallet private keys were imported, no IPFS upload or public-chain transaction occurred, and contract addresses/configuration were unchanged. Local chain resets remove these registrations; changing registries requires registration against that registry.

## 2026-11-12 — Explain unavailable Manufacturer receipt action

- Read-only diagnosis confirmed the user's 12 g request is approved on local chain 31337, while the running SupplyChainOrders has no approvedReceiptPolicy capability. The updated receipt source is served by the web dev server; no chain, environment or deployment changes were made.
- Made Manufacturer receipt status visible even when ingredient metadata is missing or approval is still pending, with an explicit deployment-update explanation for the old contract. Company-evidence navigation is now shown only when a nonzero identity challenge exists and is labelled Respond to company evidence request, rather than appearing as an unrelated action on every order.
- Added a regression for the approved/old-deployment/missing-metadata case. Receipt and company identity remain separate; no approval or receipt is fabricated.
- Validation: 139 frontend tests and frontend production build/type checking passed, with the existing bundler warnings.

## 2026-11-12 — Confirmed receipts and multiple production ingredients

- The user confirmed that Supplier approval must not credit stock until the Manufacturer confirms physical receipt. Added an explicit approved-request receipt action with an owned receiving location, quantity, occurrence time and confirmation declaration. Supplier stock debit, Manufacturer credit and request totals update atomically; partial receipts are capped by the outstanding approved amount, and receipt IDs cannot be reused. Legacy reservation/dispatch behavior is preserved.
- Added the SupplyChainOrders receipt policy getter, exact requested-batch binding, receipt totals and audit event. API preparation validates role/ownership, approval/state/deadline, source validity/stock, event time, owned location and outstanding amount; older deployments return a specific update message instead of fabricated stock.
- Product creation now offers explicit multiple-ingredient selection, separate output-unit choice, exact compatible input-unit conversion and per-ingredient remaining previews. It reads the authenticated Manufacturer's stock at the selected production location, decodes registered units, rejects duplicate links/overspending and reloads real balances after confirmation. Supplier approval and physical receipt remain separate from credential/evidence verification and acceptance.
- Validation: 138 frontend tests, 210 API tests and 38 isolated contract tests passed; root type checks and builds passed. New tests cover exact g/kg and ml/litre conversion, multiple ingredient debit with atomic rollback, location-specific balances, duplicate ingredients/receipts, role isolation and explicit receipt confirmation. Existing bundle/apg-js warnings remain. Live deployment and wallet transactions were not performed.
- Deployment: the new receipt capability requires a fresh full suite because ledger wiring is configured once. Existing chain state, journals, root .env, credentials and keys are untouched. Updated README and docs/testing/MANUFACTURER_REQUESTS.md include the deployment prerequisite and the 5000 g / 3000 ml consumption test flow.

## 2026-11-12 — Company-evidence messaging recovery

- Diagnosed the Supplier's missing-thread error: stored backend company agents retained reversed historical roles, while the earlier ingredient-request notification was absent for the new request. Updated agent role/name metadata from current authenticated participants without replacing the DID, encrypted key or history.
- Allowed company-identity requests to start an encrypted business-linked thread when the ingredient notification is missing, only after confirming the exact current on-chain request, matching persisted request hashes/reference/batch/parties, current authorization and an unexpired REQUESTED identity challenge. Explicit wrong parents, unrelated recipients/threads and response replay remain rejected. Replies must bind to the real newly delivered identity-request message; no Manufacturer message or VP is fabricated.
- Added current-chain validation to ingredient messaging context resolution so old workflow records after chain reset cannot authorize delivery. Retrying an existing pending identity request preserves its challenge instead of invalidating an in-progress presentation.
- Validation: 206 API tests and API type checking passed, including real encrypted request/reply packing, metadata refresh with historical decryption, missing source notification, idempotent delivery, invalid participants/parent/thread/expiry and stale/cancelled on-chain context. No contract, login, key reset or deployment change. Restart the API and retry Request Company Identity Proof; the live user's action still requires their session.

## 2026-11-12 — Restore temporary test accounts after local chain reset

- Confirmed both requested wallets were unregistered on the current local chain 31337. Cryptographically verified and reused their existing locally encrypted Company Role credentials, then submitted applications, registered the credentials and approved the Manufacturer (0x70997970C51812dc3A010C7d01b50e0d17dc79C8) and Supplier (0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC) through unlocked local test accounts.
- Preserved credential expiry, existing issuance history, secrets and deployment configuration. Saved only encrypted synthetic application profiles locally; no IPFS upload or public-chain transaction occurred. The normal login authorization resolver confirmed AUTHORIZED for both requested roles. Resetting the local chain removes these registrations again.

## 2026-11-12 — Supplier document-assisted ingredient registration

- Added an authenticated Supplier-only `POST /api/ingredients/extract-document` endpoint with the existing current-role, Company Role credential and ingredient permission checks. Uploads are limited to one 10 MB file, processed in memory, signature/MIME/extension checked and never persisted or uploaded to IPFS.
- Added modular embedded-text extraction for text PDFs, paragraph/table text extraction for DOCX, bundled local English OCR for PNG/JPEG, independent alias-based ingredient-field mapping, registration-schema validation, per-field High/Review required/Missing confidence and safe warnings. Scanned PDFs without usable embedded text return an explicit PNG/JPG or manual-entry instruction.
- Added a drag-and-drop/manual choice to Supplier registration, extraction progress and failure states, editable prefilling, missing-field highlighting, safe filename metadata, the required accuracy confirmation and the supplier-claim limitation. The existing credential issuance, MetaMask transactions and on-chain verification do not start during extraction.
- Added focused API and frontend coverage for formats, OCR confidence, aliases, invalid values, authentication/role denial, size/type mismatch, in-memory cleanup, no registration side effects, manual fallback, loading/errors and the review-confirmation gate.
- Validation: 10 document-extraction API tests, 6 existing ingredient-batch API tests, 23 SSI package tests, 12 SSI API tests and all 149 frontend tests passed. Repository-wide type checks and production builds passed, changed-file formatting and diff checks passed, and a local bundled-OCR smoke check completed without a network service. Existing Vite bundle-size/directive warnings remain. `npm audit --omit=dev` reports the existing moderate transitive Veramo/MetaMask findings; the new extraction dependencies were not in those advisory paths.

## 2026-11-12 — Supplier page density refinement

- Compacted the Ingredient batches summary, filter toolbar, result heading and card internals with page-scoped styles. The ingredient grid now uses auto-fit tracks at desktop widths so one or two records use the available row sensibly, while tablet and mobile layouts retain two and one columns without changing inventory, listing or image behavior.
- Consolidated the Order requests heading and Refresh action, replaced the duplicate status-tab row with five keyboard-accessible clickable summary filters including All requests, and kept search, sort and result count in one compact toolbar. Request cards use the existing four-section desktop structure with reduced padding/gaps and no fixed clipping height.
- Removed the redundant authorized-connection sentence from the Supplier Ingredient batches and Order requests pages only; the shared workspace header remains authoritative and unauthorized/error messaging is unchanged. Request IDs, wallets, batch IDs and transaction identifiers were removed from list cards and remain available in the review modal's collapsed Technical details.
- Updated focused regressions for summary filtering, absence of duplicate tabs, modal-only technical identifiers and unchanged request/listing actions. No backend, contract, authentication, SSI, DIDComm, request-state or transaction behavior changed.
- Validation: all 146 frontend tests, repository-wide type checks, the root production build, changed-file Prettier checks and `git diff --check` passed. The production CSS compiles the requested 320/375/768/1024/1440/1920 density transitions; screenshot-based overflow inspection could not run because the browser/native automation hosts were unavailable. The repository-wide Prettier command still reports the existing 197-file formatting backlog outside these changed files.

## 2026-11-12 — Supplier Ingredient batches inventory UI

- Redesigned Ingredient batches as a responsive authenticated inventory page with real active, available, expiring-soon and archived summaries; mixed quantity units are never combined. Added name/reference search, category and lifecycle filters, four sort modes, archived visibility, clear filters and a visible result count.
- Replaced full-width text cards with a three/two/one-column ingredient grid using the existing protected CatalogueImage path and equal-size category fallbacks. Cards keep readable identity, origin, quantity/unit, indicative price, dates and credential state prominent while wallet addresses and hashes remain out of the grid.
- Added a single-scroll structured detail dialog with Supplier presentation-data boundaries, inventory/listing/date groups, collapsed technical details, image upload/change, listing edit and reversible archive/restore controls. Corrected the old Delete wording because the operation only archives a listing and preserves credentials and traceability.
- Grouped registration into basic details, origin/dates, quantity/price, immutable credential claims and an optional presentation image. The existing two-step MetaMask review now explains which values become signed/on-chain records and which listing fields remain editable; a failed optional image upload does not misreport a confirmed batch registration as failed.
- Added focused frontend coverage for calculated summaries, mixed units, search/filter/sort/reset behavior, archived views, media fallbacks, long values, quantities, expiry warnings, credential state, collapsed technical details, safe image rejection, loading/empty/RPC states and the absence of technical identifiers or fixture data from cards. No backend, contract, authentication, SSI, DIDComm, deployment or API business rule changed.
- Validation: all 146 frontend tests, repository-wide type checks, the root production build, changed-file Prettier checks and `git diff --check` passed. The requested 320/375/768/1024/1440/1920 breakpoints are encoded as a one/two/three-column grid and compiled successfully; the browser automation host was unavailable for screenshot-based visual inspection. The repository-wide Prettier check still reports the existing 197-file formatting backlog outside these changed files.

## 2026-11-12 — Supplier Order requests inbox

- Renamed Supplier Manage orders to Order requests and replaced the repeated heading/table layout with one Incoming quantity requests page, real calculated summary counts, status tabs, search, four sorting modes and one responsive row-card list. Ingredient images, Manufacturer initials, readable names, quantities, dates, deadline warnings and next actions stay prominent; wallets and technical IDs remain collapsed.
- Reused the shared single-scroll modal for structured request review, including ingredient/Manufacturer context, workflow and company-evidence state, explicit next action, existing confirmation-gated approve/reject controls and company-evidence navigation. Approval remains a decision record only and cannot reserve stock, take payment or dispatch goods.
- Refined each request into one compact responsive row: a prominent undistorted ingredient image, item and larger Manufacturer identity together, compact quantity/date facts, and status/next action/review controls together. Technical details remain collapsed without reserving a blank column and expand into a responsive identifier grid below the row.
- Added focused frontend coverage for summaries, attention/evidence filtering, search/sorting, long names, media fallbacks, responsive structures, technical-detail boundaries, loading/empty/API/RPC states, confirmation gates and duplicate decision prevention. No backend, contract, authentication, SSI, DIDComm, deployment or storage behavior changed.
- Validation: all 141 frontend tests, repository-wide type checks, the root production build, changed-file Prettier checks and `git diff --check` passed. The repository-wide Prettier check still reports the existing formatting backlog outside these changed files; browser automation was unavailable for screenshot capture in this session.

## 2026-11-12 — Resolve Orders page merge

- Reconciled the Manufacturer Products/My orders changes with the catalogue/media and responsive request-summary redesign. Preserved browse/manage modes, ingredient-only discovery in Products, linked-batch detail opening, sent/received filtering, Supplier and Manufacturer decisions, company-proof handling, duplicate-submit protection and collapsed technical identifiers.
- Connected linked-batch navigation to the new catalogue dialog and retained request-ID search in the responsive overview. Updated conflicting UI regressions for the dialog controls and desktop/mobile request layouts. No backend, contract, credential or environment edits were needed for the resolution.
- Validation: 133 frontend tests passed, repository-wide type checks passed and the frontend production build passed with the existing bundle-size/apg-js warnings. No commit, push or deployment was performed.

## 2026-11-12 — Manufacturer products, orders and information requests

- Replaced Manufacturer Browse navigation with Products, My orders and Information requests. Products contains searchable owned-product and Supplier-ingredient grids, with real registered metadata, quantities/units, dates, status and available indicative prices. Product detail links open the exact linked ingredient's detail/request view. Legacy Ingredient evidence routes redirect to Information requests.
- Reused existing preparation, MetaMask submission and encrypted evidence delivery to request ingredient information or quantities from ingredient details. My orders separates sent Supplier requests and received buyer requests in tables, with detail review, explicit seller approval/rejection confirmation and links to company-evidence management.
- Added Manufacturer Received/Sent information-request tables. Received company proofs cover both Supplier ingredient-information and quantity-request challenges. Sent ingredient requests expose actual requested claims/reason and preserve separate View, Verify and Accept/Reject actions; sent company proofs from product buyers reuse existing order identity handling. Missing services/statuses show explicit partial-load errors rather than fabricated verification results.
- Preserved SIWE, browser holder presentation signing, backend DIDComm, tenant checks, contract authorization and physical-stock requirements. Quantity requests/decisions never credit stock; production still requires accepted physical receipts. No contract, deployment, environment or dependency change was required.
- Validation: all 125 frontend tests, repository-wide type checks and frontend production build passed. Browser checks of grids, detail/request forms and sent/received tables passed at 375, 768 and 1440 pixels without horizontal page overflow, using isolated synthetic service responses for layout review. Existing bundle-size/apg-js warnings remain. Live multi-wallet transactions were not sent; the manual checklist is in docs/testing/MANUFACTURER_REQUESTS.md.

## 2026-11-12 — B2B Browse & requests catalogue redesign

- Replaced the sparse Browse & requests grid with a responsive one-to-four-column catalogue containing search, item type/category/origin/credential/availability filters, sorting, clear filters, result counts, lifecycle and credential summaries, verified company names, long-name handling, image/logo fallbacks, safe empty/error/loading states and an accessible detail dialog. Quantity and evidence requests remain separate and reuse the existing MetaMask and consent/verification flows.
- Added a responsive My requests overview with a compact desktop table and mobile cards, readable counterpart names, status and next-action summaries, while keeping request IDs and wallet addresses in collapsed technical details. No cart, checkout, payment, stock reservation or automatic fulfilment was introduced.
- Added optional Supplier-owned ingredient images and authenticated own-company logos. The API restricts PNG/JPEG/WebP files to 2 MB, validates MIME/extension/binary dimensions, encrypts presentation records through the existing content store, checks authoritative ownership, and returns only safe authenticated media routes rather than CIDs, ciphertext or keys. Images remain Supplier/company presentation data and do not alter signed credentials or authorization.
- Added focused API and frontend coverage for upload validation, tenant isolation, safe responses, catalogue search/filter/empty/loading/error behavior, request validation, desktop/mobile structures, Supplier image upload and company-logo ownership. Documentation now records the security and request-only boundaries. No contract, SSI issuance, deployment, environment file, commit or push was performed.
- Validation: root build and typecheck passed; 63 Orders API, 6 ingredient-batch, 15 production-flow and 122 frontend tests passed; changed-file Prettier and `git diff --check` passed. The unchanged Hardhat sub-suite invoked by `test:orders` could not start because the local Windows Hardhat/compiler cache was locked after `uv_os_get_passwd` returned `ENOMEM`; API and web portions of that command passed, and no Solidity files were changed.

## 2026-11-12 — Tailwind styling migration

- Added Tailwind CSS and its official Vite plugin (tested with 4.3.5). Centralized utility generation and inline aliases for the existing public/workspace color and font tokens in `apps/web/src/styles/tailwind.css`. Kept the current reset instead of Preflight.
- Migrated 1,560 layout/spacing/typography declarations across all seven existing frontend stylesheets to Tailwind `@apply` within the components layer. Retained existing selectors and media/container breakpoints, theme variables, effects, animations, print rules and specialized CSS. Shared buttons, cards, form controls, tables, section headings, badges and alerts now use utility classes; runtime colors and caller style overrides remain supported.
- Preserved the current page designs and behavior. An ignored isolated headless-browser harness compared the previous source with migrated shared controls in both workspace themes and login/registration screens at 375, 1024 and 1440 pixels. Those sampled element dimensions, positions, colors, font sizes and padding matched, with no viewport overflow. This is representative coverage, not an assertion that every page/state received manual visual review.
- Validation: 116 frontend tests passed, repository-wide type checks passed, and the frontend production build passed. Existing large-bundle and apg-js directive warnings remain. No environment, credential, contract, authentication or deployment changes were needed.

## 2026-11-12 — Temporary local Manufacturer and Supplier accounts

- Registered the user-requested 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 as Manufacturer and 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC as Supplier on local chain 31337, with temporary synthetic test-company identities expiring in approximately 30 days.
- Issued and cryptographically verified actual Company Role VCs using the existing authority, saved encrypted payloads in ignored local issuance storage, and approved/activated matching on-chain records through unlocked local test accounts. No private wallet keys were imported or exposed.
- Automatic approval review rejected the initial encrypted IPFS upload plan. The user chose local preparation; the completed setup used local encrypted content references/files only, with no IPFS upload or public-network transaction. Existing API decryption reads the stored encrypted payloads; these local references are not distributed IPFS CIDs.
- Synchronized seven stale public .env addresses to the already deployed current local suite, preserving secrets and existing records. Both accounts passed the normal login authorization resolver as AUTHORIZED with their requested roles. API restart and fresh SIWE sign-in are required to reload configuration; resetting the local chain removes these on-chain registrations.

## 2026-11-12 — Supplier ingredient management and incoming order decisions

- Replaced Supplier browsing with an owned, searchable ingredient grid. Added explicit edit/delete confirmation, archived filtering and restore. Supplier detail views distinguish the current business listing from original credential fields. Shared cards, responsive forms, badges, icons and internally scrolling paginated tables retain the system theme.
- Added owner/permission-protected on-chain listing metadata references, optimistic expected-hash edit checks and reversible archive state. Listing name/category/description/price can change without rewriting signed VCs, quantities or units. Archived sources remain traceable for existing products but cannot receive new requestInterest submissions.
- Added Supplier My orders table/details with real Manufacturer, ingredient, quantity/unit, deadline, private note and approve/reject/request-company-evidence actions. Decisions are recorded once on-chain, reasons remain encrypted off-chain with authoritative hash/CID matching, rejection closes the request and neither decision reserves or dispatches stock.
- Split Information requests into Received ingredient-evidence requests and Sent company-proof requests linked to quantity or ingredient-evidence contexts. Company evidence management lives there; proof verification and order approval remain separate. Partial load errors are displayed instead of fabricating request or verification data.
- Added ABI/schema/preparation/discovery updates using existing IPFS and atomic workflow storage. Current request-only restrictions, SIWE, holder signatures, backend DIDComm and history are preserved. Updated full-suite deployment is required; running chains, addresses, secrets and journals were not changed.
- Validation: 116 frontend tests, 199 API tests and 36 contract tests passed; all workspace type checks and production builds passed. Tests cover tenant/permission denial, stale edits, archive/restore, unchanged credential/source data, blocked archived requests, duplicate decisions, unchanged inventory, confirmation controls and received/sent table separation. Contract tests ran on an isolated network. No public deployment, commit or push occurred.

## 2026-11-11 — Restore local Admin authorization configuration

- Diagnosed successful wallet authentication followed by UNAVAILABLE authorization: chain 31337 was running, but the configured StakeholderRegistry address had no deployed code.
- Verified both saved local suites against live public bytecode and registry references, then synchronized the seven ignored root .env contract addresses to the newer tracechain-local suite. RPC/chain settings, secrets, deployment journals and chain state were preserved.
- Confirmed the suite administrator resolves to role 1 and isAuthorized(admin, 1) returns true. All 13 login-authorization tests passed. The API must be restarted to reload .env; the browser still needs the matching Admin wallet and a fresh SIWE session. No deployment or authorization bypass was performed.

## 2026-11-11 — Remove inline key setup from messaging and evidence flows

- Confirmed DIDComm pack/encrypt and unpack/decrypt calls exist only in the API backend-agent service; the frontend sends approved messages through authenticated API transport.
- Removed the signing-key setup/backup panel from registration, Supplier evidence and Company Identity request/presentation screens. Replaced it with SPA links to a collapsed Presentation signing settings section in My company credential; removed the quoted DIDComm/key-management explanation from the UI.
- Kept existing browser-held VP signing, holder-key binding and verification intact. This is separate from backend-managed messaging keys; no private signing key was moved to the API, no credential was rebound and no server-issued presentation was substituted.
- Validation: frontend tests, web type checks/build and backend DIDComm/security tests passed. No contract, environment, login or DIDComm transport change was required.

## 2026-11-11 — Limit Browse & requests to the requested review stage

- Removed the numbered workflow and location/proposal/reservation/dispatch/receipt/recall controls from Browse & requests. The page now exposes only Browse items, My requests, item-detail evidence and company proof exchange. Removed obsolete workflow-only styles and retired UI tests for those removed controls.
- Added location-free `requestInterest` records with an explicit requestOnly flag. They do not reserve stock or create deliveries, and the contract rejects proposal/allocation/dispatch for these records while still allowing recipient company-identity requests and verification attestations. Existing physical records and methods remain unchanged.
- API preparation requires the request-only capability for this mode, returns an explicit deployment-update error on older suites, and does not fabricate locations or silently create a physical order. New UI submissions use this mode with no fulfilment prerequisites.
- Added docs/BROWSE_REQUESTS_README.md documenting current functions, exact data/proof behavior, every deferred physical-flow function, source locations, restoration constraints and a review checklist. Marked the earlier physical-flow guide as a deferred reference and linked the current scope prominently from README.md.
- Validation: 112 frontend tests, 195 API tests and 34 contract tests passed; all workspace type checks and root production builds passed. Tests cover location-free submission, absence of physical controls, unchanged stock, rejection of fulfilment transitions and preserved company evidence. Contract tests ran on an isolated in-process network. No live deployment, environment change, history reset, commit or push occurred. Updated seven-contract deployment is required for the new location-free request endpoint.

## 2026-11-11 — Automatic browsing, supply requests and selective company proofs

- Replaced manual publishing in the UI with a responsive ingredient/product grid discovered from actual registration events and registry records. Details expose only company/name/category/reference/unit/expiry and optional indicative price metadata; confidential source fields and raw credentials are excluded. Names/prices are checked against registered metadata hashes and missing values remain unavailable.
- Added optional decimal price and currency fields to ingredient/product registration and bound them into existing encrypted metadata. Quantities keep their original units. Navigation and primary actions use Browse & requests / Manage request; no checkout, payment or automatic fulfilment was introduced.
- Added `requestBatch` and a deployment capability getter to SupplyChainOrders. It resolves the registered source, seller and exact unit in the same buyer request transaction, preserving existing request/proposal/reservation/evidence/receipt behavior and legacy getters. Tests cover direct ingredient and finished-product requests without a seller listing transaction. Full suite redeployment with fresh addresses is required; existing journals, data, `.env` and chains were not changed.
- Added item-details evidence requests before a quantity request, with necessary/optional claim selection. Retailers may ask for ingredient evidence linked to an active registered product before receiving/ordering it; an active Manufacturer and exact ingredient link remain mandatory, and no confidential claims are returned without the existing Supplier response/consent flow.
- New request-linked company identity challenges produce custom issuer-derived SD-JWT attestations using existing @sd-jwt/core 0.24.3, ES256K issuer signatures and browser Ed25519 holder key binding. Original Company Role JWT VCs stay unchanged. The original issuer signs an attestation derived from a verified source VC; its hash, holder DID, request, purpose, audience and challenge are bound, source claims are cross-checked, current authorization is rechecked, and necessary fields are enforced. API retains existing source decryption/issuer custody; holder controls presentation selection/signing. Source-store outages are separate from invalid proofs.
- Added holder optional-claim checkboxes and recipient display of only disclosed company values; wallet/role/subject binding remains visible. Identity verification never automatically releases ingredient evidence. Legacy full-disclosure challenges remain explicitly labelled rather than being falsely redacted.
- Validation: 119 frontend, 193 API, 23 SSI and 33 contract tests passed; all workspace type checks and root production builds passed. Tests include real Manufacturer/Retailer issuer/holder signatures, omitted necessary claims, wrong key/audience/challenge, tampering, expiry, replay, revocation, source outage, safe metadata discovery and price validation. Existing bundling warnings remain. Manual live MetaMask review is still required; no public deployment, commit or push occurred.

## 2026-11-11 — Physical dispatch diagnostics

- Added dispatch-specific preflight errors for seller access, order deadline/state, missing or insufficient reservation, effective permission, buyer authorization, required/expired/replaced identity, missing/invalid/expired linked evidence, source validity and Distributor routing/arrival time. Invalid preparations are rejected before encrypting shipment metadata.
- Dispatch checks source validity independently of unreserved stock, preserving dispatch of fully reserved batches with zero availableQuantity. Existing chain simulation remains authoritative and no proof requirement is bypassed.
- Added reservation/evidence/identity guidance and bounds to the dispatch form, defaulting quantity to the remaining reservation. Tests cover evidence blocking before submission and API expiry, reservation, identity, evidence and finished-product routing failures.
- Validation: 39 order API tests and 13 order UI tests passed; API TypeScript checking and API/web production builds passed. No contract or deployment change. The exact live failure still requires the user's public order ID and attempted dispatch quantity.

## 2026-11-11 — Reservation preflight diagnostics

- Added explicit allocation validation for seller ownership, open/unexpired order, confirmed proposal, existing reservation, outstanding quantity, effective permission, available ingredient stock and current ingredient usability. Contract simulation remains the final authority; no stock is reserved by these reads.
- Pre-filled the outstanding order quantity and displayed the remaining/reserved amounts. Disabled repeat allocation while stock remains reserved, and disallowed quantities above the outstanding order amount.
- Added API and UI regressions for invalid states, partial reservation and duplicate prevention. Relevant tests, API/web type checks and production builds passed.
- Live read-only diagnosis found the configured network is Sepolia; the public history query failed, so the user's exact order failure has not been confirmed. Requested the public order ID and attempted quantity. No transaction, deployment, environment or chain state was changed.

## 2026-11-11 — Simplified order navigation

- Removed the redundant Catalogue/Orders/Shipments/Locations/Recall tab row and the repeated introductory paragraph; workflow tiles remain the primary section navigation with active-step semantics.
- Moved Refresh data beside the page title and Recall & tracing into a separate stock-safety utility below the workflow. Admin retains its Trace recalls tile. Supplier has a Track deliveries tile so shipment history stays reachable without the old tabs.
- Updated navigation tests to exercise the workflow tiles and verify refresh/recall placement. Web tests, TypeScript checking and production build passed.

## 2026-11-11 — Guided catalogue and order workflow

- Added a role-specific workflow navigator and an explicit location-setup entry point, with a continuation action after a location exists.
- Separated catalogue browsing from order creation and order lists from the selected order workspace. New orders return to Orders with a clear seller-next message.
- Added ledger-state next-step guidance and numbered seller proposal/reservation, buyer evidence review, seller dispatch and recipient receipt sections. Buyer evidence actions wait for a proposal; reservation remains disabled before one exists. Existing API/contract checks remain authoritative.
- Moved optional identity checks, reference/history details, interrupted-binding recovery and cancellation into distinct expandable sections. Closed/expired orders show history and closure without active proof or dispatch forms. Identity checks can still happen before ingredient disclosure.
- Added responsive workflow tiles, keyboard-accessible expandable sections and active navigation semantics. No login, credential, environment or contract change is required for this UI update.
- Validation: all 116 frontend tests passed, including five new setup/workflow/state regressions; web TypeScript checking and production build passed. Existing bundle-size and dependency-directive warnings remain. Manual MetaMask business-flow testing is still described in the updated guide.

## 2026-11-11 — Preserve registered stock units in catalogue orders

- Removed the g/each-only catalogue rule. Catalogue entries retain the registered quantity and named unit; API requests require an exact match to the catalogue item's unit without converting quantities.
- Removed the redundant registered-unit warning for normal batches and restored normal kg/litre/unit option labels. Inactive and unreadable-unit records retain actionable validation.
- Added a catalogue unit-policy capability getter so older deployed contracts return an explicit upgrade-required response for valid non-g/each units instead of another generic rejection. The immutable deployed contract suite requires redeployment to use the relaxed rule; existing data and configuration are not rewritten.
- Added API/UI and contract regressions for litre/kg/unit listing and exact quantity preservation through order reservation, dispatch and receipt, while still rejecting mismatched units.
- Validation: 111 frontend, 170 API and 32 contract tests passed; all workspace type checks and production builds passed. RPC policy-read outages are reported separately from outdated deployments. No existing batch, credential, root environment value or live contract was modified.

## 2026-11-11 — Responsive workspace layouts and catalogue controls

- Replaced Orders' unstyled native select markup with the shared themed SelectField and gave order forms two equal desktop columns with a single-column layout when the usable workspace narrows.
- Allowed form fields, labels and controls to shrink inside grid columns; constrained controls/media/long identifiers without hiding page overflow. Added workspace-width container queries so forms also collapse beside the desktop sidebar on tablets.
- Updated shared cards, action headings, buttons and dialogs to respect available width; retained horizontal scrolling inside table containers, and added spacing/active navigation styling to order cards and tabs.
- Validation: all 110 frontend tests, web type checks and the production web build passed. Headless Chrome checks used isolated test data at 320, 375, 768, 1024 and 1440 px for order tabs/details, shared forms/tables and long dialogs. Additional navigation checks covered all 35 workspace pages and three public routes at mobile/tablet/desktop widths. These are layout checks, not a replacement for authenticated business-flow acceptance tests.

## 2026-11-11 — Catalogue publishing unit diagnostics

- Diagnosed the live local publishing rejection: the existing ingredient batch uses `litre`, while the deployed catalogue accepts only `g` and `each`. No stock, signed credential or existing unit was rewritten or converted.
- Added API validation that returns `CATALOGUE_UNIT_UNSUPPORTED` with the actual registered unit before transaction preparation, plus owner/role/active-batch checks.
- Added an authenticated seller batch selector with actual on-chain units and eligibility, disabled publishing for ineligible selected batches, and marked legacy unit options as unsupported by Catalogue & orders during ingredient registration.
- Validation: 24 scoped order API/security/transport tests and 4 order UI tests passed; API and web type checks passed. These application changes require a server/browser refresh, not a contract redeployment.

## 2026-11-11 — Catalogue orders, physical inventory and recall integration

- Added SupplyChainOrders and the Catalogue & orders / Order shipments / Orders & recall workspace routes. Requests, versioned batch proposals, reservations, dispatches, receipts, evidence acceptance and buyer identity remain separate states sourced from the ledger.
- Added exact-unit integer g/each catalogue requests, competing-reservation enforcement, partial dispatches, sequential replacement batches with fresh order/proposal-bound evidence, cancellation and permissionless expiry release transactions.
- Added manufacturer ingredient inventory per batch/company/location. Only accepted physical receipts credit usable inventory; damaged, rejected and missing quantities remain distinct. Production consumes accepted stock at an owned location, records reported production time separately from the block timestamp, and retains exact ingredient quantities/links.
- Preserved Manufacturer → Distributor → Retailer routing and extended existing custody inventory with order reservation hooks, linked downstream transfers, explicit missing quantities and authorized location/time references. Direct Manufacturer → Retailer dispatch remains unsupported.
- Reused actual Company Role VC and holder verification for optional/required buyer identity, full-disclosure consent, required claims, context/challenge/expiry/replay/current-status checks and encrypted backend-agent DIDComm delivery. Ingredient SD-JWT signing/disclosure and MetaMask/SIWE login remain unchanged. Exact secure-message retries now reject conflicting contents instead of silently reusing a different delivery.
- Added role/company-scoped recall traversal from ingredients to remaining/received/in-transit stock, finished batches and downstream shipments. Admin corrections preserve originals and consumed quantities; reductions of currently usable stock are supported while unresolved/positive adjustments remain reconciliation records.
- Added fresh seven-contract Ignition wiring, root SUPPLY_ORDERS_ADDRESS documentation, a compatible local custody seed path, test:orders automation and docs/ORDERS_PHYSICAL_FLOW_TEST_GUIDE.md with deployment mapping, role-by-role demo and negative cases.
- Validation: 109 frontend tests, 160 API tests, 23 SSI tests and 29 Solidity/Hardhat tests passed, including real authority/holder signatures, separate-agent DIDComm packing/unpacking and the 100000/95000/60000/35000 g ledger flow with actual API-gateway recall traversal. All workspace type checks and production builds passed. The complete Ignition module was also validated on an isolated in-process network, without changing the running localhost chain or root .env.
- Limits: one active batch allocation per order at a time, with sequential batch replacements; finished-product balances remain company-wide; expiry release requires a transaction; no automatic positive correction or legacy-data migration. Contract redeployment and generated ABI artifacts are required. The manual browser/MetaMask walkthrough is provided but was not executed as browser extension automation. No public deployment, commit or push was performed.

## 2026-11-11 — Individual company permission overrides

- Preserved role defaults and the permission matrix; added an Individual Permissions tab with company-wallet selection, role defaults, effective on-chain access, tri-state Inherit/Allow/Deny settings, explicit confirmation and MetaMask signing.
- Added administrator-only API reads and unsigned transaction preparation with input/state validation and fail-closed deployment/RPC errors. The blockchain test command now includes the individual-permission regression suite.
- Added wallet-scoped StakeholderRegistry overrides and auditable change events. Current stakeholder/credential authorization remains mandatory; approved role changes invalidate previous exceptions and replacement wallets start with role defaults.
- Updated ingredient issuance/registration and production-flow API permission checks to use wallet-effective `hasPermission` instead of role defaults.
- Validation: 106 frontend tests, 139 API tests and 21 contract tests passed; all workspace type checks and production builds passed. Hardhat tests used a local isolated network, outside the Windows sandbox after its user-info syscall failed.
- Deployment limitation: the updated StakeholderRegistry and consistently wired dependent suite require fresh deployment and configured addresses before individual controls work. No public deployment, migration, environment change, employee-account model or automatic credential/role changes were performed.

## 2026-11-11 — Form validation and button alignment

- Added native required/length/pattern/range constraints and accessible error messages to shared form controls, plus submission checks for company onboarding, ingredient/product registration, evidence and transfer workflows, and Admin decisions.
- Added non-empty/type/size checks for registration documents, credential/key uploads and receipt attachments; retained receipt quantity/reconciliation validation with note limits and arrival-time checks.
- Replaced permissive API date coercion with validated calendar/ISO input and added SD-JWT issuance shape/time/claim limits, including rejection of reserved-claim injection before signing.
- Kept button icons and labels in horizontal flex rows in both public and workspace button components. Updated transfer test fixtures to use future dates and added validation regression cases.
- Validation: 103 frontend, 127 API and 23 SSI tests passed; all workspace type checks and production builds passed.

## 2026-11-11 — Security verification and hardening

- Bound evidence proof verification to the request ID, ingredient batch, requester/verifier, Supplier, purpose, challenge, issue/expiry times, and exact Ingredient Credential ID/hash. Added substitution, replay, expiry, signature, and consumed-challenge regression coverage without changing DIDComm-owned files.
- Confirmed and expanded exact on-chain ingredient/batch/Supplier/type/status/expiry/hash enforcement before evidence acceptance.
- Fixed administrator transfer so valid historical Company Role Credentials do not depend on the current administrator address, while the former administrator loses authority and the new administrator can issue and manage credentials. This Solidity change requires redeployment.
- Fixed Retailer evidence-acceptance retry to use accepted request status instead of the Manufacturer-only product-creation flag, including restart-safe idempotent completion.
- Hardened private evidence and receipt retrieval with authoritative participant checks and existence-hiding not-found responses; public traceability remains privacy-minimized.
- Added fail-closed corrupt-workflow handling and a confirmed-transaction/refresh-pending frontend state so a mined transaction is never presented as an ordinary failure. In-memory SIWE sessions still require sign-in after an API restart.

## 2026-11-09 — Backend-managed DIDComm evidence delivery

- Removed the user-facing Secure Messages navigation and moved DIDComm authcrypt packaging, recipient-agent unpacking, routing and delivery validation under normal evidence actions.
- Added persistent, logically separate company `did:key` agents whose private keys are AES-256-GCM protected in the ignored atomic JSON store; missing or damaged existing keys fail closed rather than silently rotating.
- Preserved browser-controlled holder keys for Ingredient SD-JWT and Company Role presentation signatures, relabelled their backup controls accordingly, and did not change MetaMask + SIWE login.
- Added idempotent automatic delivery IDs and explicit `RECEIVED_DECRYPTED` state while keeping verification and business acceptance separate.
- Inspected and preserved two legacy browser messaging identities and six encrypted envelopes. They require the original browser key for user-assisted migration and are not falsely reported as migrated.
- Added backend-agent restart, separation, wrong-recipient, ciphertext tamper and missing-key coverage. No contract change was required for messaging custody.

## 2026-11-07 — Requester company identity proof for restricted evidence

- Added a Supplier-triggered, linked identity-proof request for both Manufacturer and Retailer evidence requesters with a fresh challenge, intended Supplier audience, purpose, and expiry.
- Added browser-held Company Role presentation preview with explicit approval or rejection, encrypted DIDComm delivery, holder/wallet/role/recipient/challenge/expiry checks, current on-chain credential status verification, and semantic response replay protection.
- Kept identity-proof lifecycle separate from Ingredient EvidenceRegistry status and acceptance; verified identity never grants ingredient access automatically.
- Added focused DIDComm coverage for Manufacturer and Retailer presenters plus rejection/replay routing. Expired requests now report an explicit `EXPIRED` identity state.

## 2026-11-07 — Manufacturer received-evidence review completed

- Added a Manufacturer-only received-evidence review endpoint that decrypts the authorized stored presentation and returns a whitelisted view of the actual Ingredient Credential claims rather than raw VP JSON, hashes, or CIDs.
- Added full-disclosure labeling plus Supplier, ingredient, batch, quantity, provenance, allergen, certification, presentation-expiry and credential-expiry display with explicit unverified and verified states.
- Separated View Evidence, Verify Evidence, Accept Evidence and Reject Evidence. Successful verification is persisted independently, and acceptance now requires a recorded successful verification while still rechecking the presentation and current chain state.
- Added API and frontend regression coverage for actual claim display, unverified labeling, full-disclosure warning, persisted verification and the rule that verification does not automatically accept evidence.

## 2026-11-07 — DIDComm delivery for real Ingredient VP requests

- Connected real EvidenceRegistry Manufacturer requests to authenticated DIDComm request delivery and explicit Supplier full-credential consent to encrypted VP delivery using existing browser-held messaging keys.
- Strengthened signed VP context with request, batch, verifier, purpose, domain and fresh-challenge bindings; separated Manufacturer verification from on-chain business acceptance and added participant-only private request/presentation retrieval.
- Added versioned TraceChain presentation, decline, decision and follow-up message types without claiming Present Proof or OpenID4VP support. VP signing remains backend-managed and selective disclosure remains unavailable.
- Hardened EvidenceRegistry acceptance against unrelated valid credentials by enforcing exact IngredientRegistry batch, Supplier and registered-credential relationships. This contract change requires redeployment.
- Added authorized decline/cancel/reject transaction preparation. The complete follow-up/decision notification UI and end-to-end browser automation remain outstanding.

## 2026-11-07 — Browser-held DIDComm evidence-message proof of concept

- Added separate browser-generated `did:key` messaging identities using Veramo 7.0.2 DIDComm v2 authcrypt (`ECDH-1PU+A256KW` and `A256GCM`) without changing MetaMask + SIWE login or existing VP workflows.
- Added fresh challenge/DID-JWT control proofs binding each public messaging DID to the authorized SIWE wallet, TraceChain domain, chain and purpose; private keys remain client-side with optional password-encrypted recovery kits.
- Added a durable no-SQL ciphertext relay and verified participant directory for Manufacturer evidence requests and Supplier acknowledgements with role, recipient, expiry, replay and thread enforcement.
- Added separate-agent cryptographic pack/unpack, wrong-recipient and tamper tests plus API impersonation, recipient substitution, expiry, duplicate, authorization and thread-correlation tests. OpenID4VP remains deferred and full DIDComm 2.1 conformance is not claimed.

## 2026-11-07 — Receipt workflow hardening

- Made the clean-checkout custody test command build both shared and SSI workspaces, and isolated frontend tests from private `.env` files with non-secret Vite test-mode defaults.
- Replaced one-record-per-action receipt persistence with schema-versioned, content-hash-addressed drafts. Exact retries reuse encrypted content, corrected preparations create new drafts, and the atomic JSON repository reads legacy schema-version-1 records without overwriting them.
- Bound finalized private evidence to authoritative contract references: `ReceiptConfirmed` hash/CID, discrepancy details hash/CID, or rejection reason hash. Unrelated and superseded drafts are not returned.
- Added authorized sender, recipient, and System Admin actual-arrival presentation with an honest `Not recorded` fallback, while keeping actual arrival and all private evidence out of public product traceability.
- Added API and frontend regression coverage for corrected MetaMask-cancellation retries, multi-draft preservation, legacy migration, finalized evidence matching, unauthorized access, final-state correction rejection, test-only configuration, and actual-arrival privacy.

## 2026-11-07 — Receipt reconciliation and discrepancy resolution

- Replaced simplified full-quantity receipt confirmation with recipient-entered actual, damaged, and rejected quantities plus system-calculated usable inventory and expected/actual arrival presentation.
- Added deterministic receipt metadata, validated optional evidence, AES-256-GCM encryption through the injectable IPFS abstraction, opaque encrypted filenames, restart-safe stage-specific workflow records, idempotent retries, and fail-closed storage behavior.
- Added unsigned `confirmReceipt`, `reportDiscrepancy`, `reject`, and Admin `resolveDiscrepancy` preparation while retaining MetaMask as the only blockchain signer.
- Added a real Admin discrepancy screen backed by `DiscrepancyReported` events and current contract reads, authorized private evidence access, company/product presentation, accept/cancel decisions, and post-mining refresh.
- Extended public product timelines with privacy-minimized receipt, discrepancy, resolution, rejection, and cancellation events without exposing notes, evidence, CIDs, hashes, wallets, or private files.
- Added focused API and frontend coverage for reconciliation validation, exact calldata, encryption failure, idempotency, wrong recipient/inactive authorization, Admin decisions, post-resolution recipient confirmation, inventory refresh callbacks, and MetaMask failure handling.
- Confirmed no Solidity change was needed. The existing direct `reject` method accepts only a reason hash; encrypted rejection evidence remains accessible through the authorized off-chain repository.

## 2026-11-07 — Product traceability QR and custody history

- Added a strict canonical HTTPS product QR codec containing only version, chain, ProductRegistry address, and real product batch ID, with permanent QR display, PNG download, printable label, and copied-link actions after product creation.
- Audited the completed flow so Manufacturer details, creation success, printable labels, public verification, and Retailer history present the readable product name and batch reference first; the product hash remains internal or inside collapsed Technical details.
- Added safely public, read-only product resolution from configured ProductRegistry, IngredientRegistry, CredentialRegistry, CustodyTransfer, encrypted metadata, and verified stakeholder names, with privacy-filtered public output and authorized Technical details.
- Replaced the Retailer QR and product-history fixtures with responsive loading, verification, lifecycle-warning, camera/image/manual input, real current-custodian, and chronological custody-history views.
- Added focused shared, API, and frontend coverage for canonical phone URLs, strict parameters, deployment mismatch, unknown and lifecycle states, ingredient and company enrichment, public filtering, authorized details, timeline ordering, PNG models, and read-only behavior.

## 2026-11-07 — Stakeholder audit reports connected to chain

- Replaced the fabricated stakeholder product-history report with an authenticated, wallet-scoped snapshot from the configured ingredient, product, custody-transfer, and evidence registries.
- Added current lifecycle states, quantities, resolved company names, integrity hashes, refresh, print, CSV export, service-error handling, and honest empty states without inventing transaction hashes or verification outcomes.
- Added regression coverage proving that on-chain records render and former sample product data does not.

## 2026-11-07 — Distributor-to-Retailer custody transfer

- Replaced the Distributor transfer fixtures, hardcoded company identities, simulated timer, and fake QR transfer ID with authenticated inventory and verified Retailer APIs.
- Added positive-available-inventory filtering, active Retailer directory resolution, Distributor and Retailer permission checks, product/inventory/date validation, encrypted shipment details, idempotent transfer IDs, unsigned `createTransfer` preparation, and authoritative post-mining verification.
- Added the MetaMask review/submission flow, real QR and PNG rendering, company-first presentation, collapsible technical identifiers, duplicate-submit protection, and post-write inventory/history refresh.
- Added focused API and frontend tests for inventory filtering, roles, inactive recipients, insufficient inventory, exact transaction inputs, verified completion, recipient wallet retention, real QR IDs, and duplicate submission.

## 2026-11-07 — Company Digital Identity Card

- Added authenticated retrieval of selected claims from the current wallet's actual server-managed encrypted Company Role VC.
- Added explicit user-triggered Veramo and registry verification with individual signature, issuer, wallet/DID, role, date, hash, lifecycle/replacement, and authorization results.
- Reworked the shared stakeholder credential view into a responsive Company Digital Identity Card with accessible copy actions, separate lifecycle/cryptographic states, collapsed technical details, and a generated PDF identity summary.
- Added cross-wallet isolation, lifecycle-state, identity rendering/copying, verification failure, missing-service, and summary-content tests without changing SIWE login or contracts.

## 2026-11-07 — Stakeholder credential pages connected to chain

- Replaced the Supplier, Manufacturer, Distributor, and Retailer credential-page fixtures with a shared authenticated page backed by `GET /api/blockchain/credentials/me`.
- Added current-wallet credential and stakeholder reads without accepting a caller-selected address.
- Removed fake DIDs, transaction hashes, block numbers, company identities, and always-valid verification labels; the UI now distinguishes authoritative registry state from optional private issuance metadata and off-chain cryptographic verification.

## 2026-11-07 — Verified stakeholder identity presentation

- Added a reusable stakeholder directory backed by existing Company Role issuance records and the live fail-closed registry authorization resolver; revoked or stale entries are excluded, legacy names fall back safely, and duplicate names are disambiguated with shortened wallets.
- Added verified company names to authorized session responses and workspace identity areas, with optional Account details and a plain Sign out action.
- Enriched authenticated operational, evidence, recipient, and custody-transfer responses with safe company display names while preserving wallet addresses for authorization and MetaMask transaction recipients.
- Updated stakeholder, transfer, evidence, and receipt presentation so company names are primary and technical identifiers are available through collapsible copyable details.
- Added API and frontend regression coverage for resolution, revoked exclusion, fallback, duplicates, session enrichment, recipient values, transaction recipients, and technical disclosure.

## 2026-11-07 — Administrator credential on-chain linkage

- Added an authenticated Admin workflow that retrieves the cryptographically verified bootstrap Company Role VC, encrypts and pins it off-chain, and prepares separate MetaMask transactions for `CredentialRegistry` registration and `StakeholderRegistry` reference linkage.
- Added the Admin credential to the credential-management journal so its lifecycle is read from the same on-chain records as Supplier, Manufacturer, Distributor, and Retailer credentials.
- Added linked Admin credential identifiers to refreshed SIWE authorization summaries while retaining the constructor-admin bootstrap recovery path.

## Completed foundation

- Created the TypeScript npm monorepo with `apps/*` and `packages/*` workspaces.
- Added React/Vite frontend, Express API, shared, SSI, and contract package boundaries.
- Added repository formatting, environment templates, ignore rules, and documentation structure.
- Consolidated frontend, API, blockchain, and SSI configuration into one ignored root `.env` with one tracked root template and deterministic loaders for both applications.
- Implemented the responsive TraceChain landing page, branding, registration shell, and role route hierarchy.
- Replaced the registration preview with the complete three-step company onboarding interface, including wallet association, supporting-document validation, review, and declaration.
- Persisted company name and registration number against the application ID/profile hash so new Admin credential-issuance forms populate these reviewed values automatically.
- Added environment-driven local-chain configuration, MetaMask network switching for chain 31337, real local company-application transactions, and an API endpoint that checks bytecode at all six configured contract addresses.
- Implemented ERC-4361 wallet authentication with MetaMask and Sepolia.
- Added the official MetaMask Connect EVM adapter with accessible Browser extension and Mobile QR tabs, including explicit mobile transport selection when an extension or previous extension session exists.
- Added five-minute address-bound nonces, signature validation, single-use nonce handling, HttpOnly-cookie sessions, restoration, logout, and 13 authentication tests.
- Added repository interfaces and process-local development implementations for nonces and sessions.
- Added `POST /api/ssi/company-role/verify`, authenticated credential presentation, safe session restoration, and logout cleanup.
- Added a JSON credential picker that does not use browser storage and reports verification results without exposing JWT material.
- Added shared role-to-workspace mapping and fail-closed production workspace guards; local verification still cannot authorize access.
- Added a development-only Admin holder export command with overwrite protection.
- Added 8 SSI presentation API tests and 3 workspace access tests.
- Added the versioned custody-transfer QR locator codec, safe error codes, canonical normalization,
  and focused shared-package tests. The QR contains only chain, contract, and transfer references.
- Added authenticated custody-transfer QR resolution with configured chain/contract matching,
  read-only `getTransfer` lookup, intended-recipient enforcement, minimal safe responses, and 11
  injected-gateway API tests.
- Added canonical QR rendering and PNG download plus camera, image-file, and manual-paste scanning.
  Distributor and Retailer receipt screens now show transfer data only after authenticated API
  resolution and release camera resources deterministically.
- Added a chain-31337-only seed command that reuses the configured deployed contracts and unlocked
  Hardhat accounts to create one real Manufacturer-to-Distributor `AwaitingReceipt` transfer.
- Added recipient-only receipt confirmation: the API revalidates authorization and returns unsigned
  calldata, MetaMask submits it, the UI waits for the receipt, and the API refreshes the confirmed
  contract record. QR scanning remains read-only.
- Replaced newly generated custody custom-URI locators with canonical HTTPS
  `/receive/transfer` links tied to `VITE_PUBLIC_APP_URL`; added the public responsive phone route,
  SIWE session restoration, MetaMask Mobile login, exact origin/path validation, copy/PNG/print
  actions, real-ID-only generation, and explicit lifecycle error states. Legacy custom URIs remain
  available only through manual paste.
- Receipt resolution and transaction preparation now also require an active Distributor or Retailer
  credential and effective on-chain `RECEIVE_TRANSFER` permission; opening a QR remains read-only.
- Expanded the custody-transfer API suite to 16 injected-gateway tests, including exact
  `confirmReceipt` calldata encoding without a live RPC.
- Implemented the real Manufacturer-to-Distributor production workflow: encrypted challenge-bound
  evidence requests, Supplier full-credential JWT VPs, cryptographic/on-chain evidence acceptance,
  accepted-ingredient product creation, active-Distributor transfer creation, and QR rendering from
  the verified real `AwaitingReceipt` transfer ID.
- Added authenticated `/api/production-flow` reads and unsigned transaction-preparation endpoints,
  current role/credential/permission rechecks, ignored restart-resumable workflow records, and safe
  failure handling that never returns plaintext credentials, VPs, encryption keys, or private metadata.

## Current frontend version

- Corrected Retailer product catalogue presentation to use current orderable Manufacturer
  inventory, recorded country of manufacture, and ProductRegistry linked-credential traceability
  checks. Product images now flow through the authenticated catalogue-media component on received
  product, delivery, traceability, and evidence views.
- Unified Retailer sent company/ingredient evidence under compact tabs and status filters, removed
  the false Product deliveries empty state, widened the request-review dialog with persistent action
  controls, and compacted product dispatch and product-creation confirmation layouts.
- Integrated all approved stakeholder screens into the canonical admin, supplier, manufacturer, distributor, and retailer routes.
- Organized screens by role and workflow, with separate receipt, report, and shared UI folders.
- Removed the former UI-preview route and role selector.
- Added responsive workspace navigation, Lucide icons, scoped light/dark themes, centered accessible loading states, and viewport-safe dialogs.
- Added shared client-side table pagination with 5, 10, 25, 50, and 100-record page-size options.
- Replaced mandatory Company Role VC upload during login with MetaMask SIWE plus direct, fail-closed registry authorization. Sessions now distinguish wallet authentication, current on-chain authorization, and optional off-chain VC verification; authorization is refreshed on restoration and protected operations.
- Removed the temporary account-free localhost bypass; local workspaces now require wallet, credential, and on-chain authorization.
- Replaced Admin overview and company-application fixtures with authenticated API-gateway StakeholderRegistry reads, real empty/error states, and a MetaMask-signed on-chain rejection action.
- Centralized contract addresses and ABIs in the API; live frontend writes now request validated unsigned transaction data and retain the stakeholder wallet as `msg.sender` through MetaMask.
- Completed the company approval path with authority-signed Company Role Credential issuance, backend-prepared credential registration and stakeholder approval transactions, sequential Admin MetaMask confirmation, and credential JSON download for holder delivery.
- Replaced the Admin credential-management fixtures with live CredentialRegistry records and MetaMask-signed suspend, reactivate, and permanent-revoke actions; authorization now rejects non-active registry credentials.
- Replaced Admin Access Control fixtures with live stakeholder and credential lifecycle records, MetaMask-signed stakeholder suspend/reactivate/revoke actions, live role counts, and a configurable on-chain role-permission matrix; replaced the Admin audit fixture with exportable registry snapshots.
- Added authenticated, wallet-scoped operational reads across IngredientRegistry, ProductRegistry, EvidenceRegistry, and CustodyTransfer. Supplier, Manufacturer, Distributor, and Retailer primary dashboards, batch/shipment/inventory lists, and their detail views now display current chain state instead of sample records.
- Made Company Role Credential issuance durable and idempotent: generated VCs are verified before use, deterministically hashed, AES-256-GCM encrypted, pinned through an injectable IPFS gateway, and persisted for restart-safe partial-failure recovery.
- Added cancellable mobile-wallet guidance, connection rejection/expiry handling, wallet transport cleanup on logout, and lazy initialization that leaves session restoration non-interactive.
- Reused existing authorized extension providers, serialized connection attempts, added bounded timeouts and one stale-transport retry, and moved connection progress into the visible authentication card.
- Added mocked MetaMask client, EIP-1193 provider, transport-tab, QR-selection, stale-session, timeout, StrictMode, listener-cleanup, custody-transfer and product QR, receipt-confirmation, Supplier registration, production-flow, and stakeholder identity-card tests; the frontend suite now contains 81 tests and performs no live relay or RPC calls.
- Validated all 29 workspace pages at 320, 390, 768, and 1440 pixel widths, including canonical navigation, pagination, filters, dialogs, local access, and production denial.

## Current contract and SSI version

- Added a Hardhat 3 workspace using Solidity 0.8.34, ethers, Mocha, Ignition, and Foundry-compatible Solidity tests.
- Implemented StakeholderRegistry, CredentialRegistry, EvidenceRegistry, IngredientRegistry, ProductRegistry, and CustodyTransfer contracts with role/status enforcement and bounded paginated registry reads.
- Added application review, additional-evidence, resubmission, reviewed role-change, wallet replacement, credential lifecycle, ingredient/product linkage, evidence acceptance, and custody discrepancy workflows.
- Added one Ignition module that deploys and wires the complete suite and a TypeScript integration test covering authorization, credential lifecycle, traceability, reservation accounting, and duplicate-receipt protection.
- Separated pre-consumption ingredient usability from post-consumption traceability validity, so a
  finished product remains transferable after consuming the final ingredient unit while ingredient
  lifecycle, Supplier authorization, and credential validity still gate transfer.
- Confirmed production contracts compile with the cached native Solidity 0.8.34 compiler and the
  complete Hardhat suite passes locally.
- Added AES-256-GCM encrypted JSON content storage with an injectable IPFS pinning gateway and tamper-detection tests.
- Implemented the Supplier Ingredient Credential and batch workflow: Supplier-specific issuer DIDs,
  typed W3C JWT claims, immediate cryptographic verification, canonical SHA-256 hashes, encrypted
  IPFS storage, and restart-resumable workflow records.
- Added authenticated `POST /api/ingredient-batches/prepare` and `GET /api/ingredient-batches`.
  The API rechecks Supplier role/status and both contract permissions, prepares credential and batch
  writes sequentially, and verifies each on-chain record before advancing or reporting completion.
- Replaced the Supplier ingredient registration timer and batch fixtures in the registration,
  list, detail, and overview screens with the real two-transaction MetaMask workflow and
  event/getBatch-backed API data. Errors remain resumable and duplicate submissions are blocked.
- Added 4 Ingredient Credential SSI cases, 6 focused ingredient-batch API cases, and 4 Supplier
  frontend workflow/list cases, all using mocked external services or local cryptographic agents.
- Implemented a Veramo 7 server-side agent with DID, resolver, key-management, JWT VC/VP, verification, and JSON data-store plugins.
- Added `did:ethr` Sepolia authority creation, separate atomic JSON stores, and SecretBox encryption for private issuer keys.
- Added typed Company Role Credential issuance and verification with trusted issuer, subject/SIWE wallet binding, shared roles, date, local status, and deterministic SHA-256 checks.
- Added an idempotent Product Traceability Authority and bootstrap System Admin service plus a safe CLI command.
- Added 21 offline SSI tests, including successful challenge-bound Ingredient VP verification plus challenge/signature rejection, without live RPC, MetaMask, or test ETH.
- Connected credential presentation to on-chain stakeholder role/lifecycle and credential hash/status checks; authorized sessions now set `onChainStatusChecked` and `authorizationReady` to true.
- Added holder-controlled Ingredient SD-JWT issuance and selective presentation with `@sd-jwt/core` 0.24.3: the credential is bound to the Supplier's wallet-authenticated browser `did:key`, the private key remains client-side, Manufacturers classify requested claims as Required or Optional, Suppliers preview and explicitly consent, and the API verifies issuer/holder signatures, challenge, recipient, batch, hash, expiry, and current on-chain status before acceptance.
- Preserved legacy Ingredient JWT credentials as a clearly labelled full-disclosure path and kept OpenID4VP deferred. See `docs/INGREDIENT_SELECTIVE_DISCLOSURE.md` for key ownership, recovery, transport, and remaining rotation limitations.

## Remaining work

- Select the database and replace process-local nonce and session storage.
- Replace prototype filesystem issuance metadata and Veramo JSON key storage with production-managed database and key-management services.
- Replace the remaining non-admin report fixtures with authenticated chain-backed workflows.
- Complete a clean Hardhat test run and deploy the suite to Sepolia when the deployment wallet is ready.
- Add committed end-to-end browser tests and production deployment configuration.
- Add an authorized replacement-credential workflow for participant-key rotation; current SD-JWT credentials remain bound to their original recovery-kit key.

## Important distinction

The Admin application, credential, access-control, discrepancy, and audit screens use authoritative chain records. Primary Supplier, Manufacturer, Distributor, and Retailer dashboards and their batch, product, shipment, inventory, detail, and company-identity views are backed by authenticated services. Supplier Ingredient Credential/batch registration and the Manufacturer evidence, product, Manufacturer-to-Distributor transfer, Distributor-to-Retailer transfer, QR handoff, recipient reconciliation/evidence, and public product traceability flows use verified credentials where required, encrypted IPFS content, MetaMask writes, contract events, and authoritative reads. Remaining non-admin reports still require fixture removal.

## 2026-11-23 — RPC batch response correlation repair

- Reproduced the configured Sepolia endpoint returning bare `-32005 Too Many Requests` objects without JSON-RPC IDs during parallel dashboard reads. The previous retry path could send an empty batch and surface omitted-response errors as authorization unavailable.
- Added a 60-second individual-read fallback for uncorrelated/unsupported batch errors, recovery of omitted replies by exact request ID, normalization of bare single-request errors, and batch-fallback diagnostics. Never infer successful response ownership from array position. Writes remain single-send without automatic retries.
- Set the ignored active environment and example to `RPC_BATCH_MAX_COUNT=1`; preserved the original environment in an ignored recovery backup. Other user configuration and secrets are unchanged. Added a 15-second RPC transport timeout with bounded read-only timeout retries.
- Validation: 193 tests passed across blockchain, auth, ingredient batches and production flow; API build and typecheck passed. Live read-only validation located the approved Supplier; the individual-call dashboard burst recorded zero rate-limit errors but exceeded a 45-second diagnostic deadline. Provider latency remains a limitation; full authenticated browser success was not established by that probe.
- No contract or deployment changes. API restart clears process-memory sessions, requiring users to sign in again.

## 2026-11-23 — Supplier ingredient creation review redesign

- Refined the existing three-step frontend with consistent Back/primary footer placement, grouped quantity/unit inputs, section dividers and focus movement. Review edit links preserve draft values, certification uploads and the selected image.
- Separated optional listing price/photo controls from three signed-data review groups. Added accessible image selection, filename/thumbnail, Replace/Remove and inline validation; retained PNG/JPEG/WebP and 2 MB limits. Currency/basis keep their existing behavior/options.
- Review uses readable category labels, explicit date-only UTC formatting, exact grouped registered quantities, nonempty source fields and a prominent textual allergen declaration. Certification summaries are compact collapsed rows with scope/file counts and existing preview controls. Upload rules are beside upload inputs; technical detail is expandable.
- Reused the current registration state callbacks, duplicate-submit lock, frozen input and retry behavior. Submission/confirmation uncertainty is separately labelled; no changes to API, contracts, credential claims or MetaMask transaction sequence.
- Validation: all 28 Supplier batch/list/transaction tests passed, including review/submitted payload consistency, image/price retention, earlier-step editing, three attachments across two certifications, preview, pending confirmation and existing rejection/stale-read/duplicate-submit cases. Frontend typecheck and production build passed (existing bundle-size and third-party directive warnings remain).
- Responsive CSS uses single-column mobile form/review grids and wrapping file/action layouts. Real desktop/mobile visual inspection, keyboard/browser behavior and live MetaMask/IPFS transaction acceptance still require manual testing; no public writes were performed. README and ingredient creation guide updated.

## 2026-11-24 — Evidence Exchange UI consolidation

- Replaced the two visible Received/Sent request sidebar entries with one Evidence Exchange entry;
  legacy sent-request URLs remain valid for existing links.
- Added shared Company Role and Ingredient claim catalogues with stable identifiers and credential
  paths, plus a reusable searchable checkbox selector with Required/Optional classification.
- Added a reusable request-review modal and connected the delivery Company Role proof flow to an
  explicit requester-chosen deadline instead of its former hidden 30-minute deadline.
- Updated Manufacturer and Retailer ingredient request forms to use the same claim selector and
  added requested/required field counts to Evidence Exchange summaries.
- No contract or deployment change was made. Durable cross-device notification read state and
  disclosure preferences remain blocked by the absence of a private mutable reference discoverable
  from the current deployed registries; no localStorage or machine-local substitute was introduced.
- Redesigned the custody-offer company-evidence route with an Evidence Exchange breadcrumb, concise
  custody context, separate evidence status, responsive 4/8-column desktop layout and a clear
  not-requested state. Request creation no longer competes with a redundant page-level refresh.
- Replaced the inline company-proof request form with a two-step Configure/Review dialog. The dialog
  keeps its header and actions visible, identifies both companies and roles, summarizes required and
  optional claims, and keeps evidence sharing explicitly separate from custody acceptance and stock
  movement. Existing request, IPFS, MetaMask and on-chain workflows are unchanged.
- Fixed Required/Optional claim overlap at the shared selector and normalized every company-proof
  payload from one canonical classification map before submission. Backend overlap and duplicate
  validation remains fail-closed.
- Custody company-evidence requests now compare their presentation deadline with the custody-offer
  deadline. A later selection shows an explicit warning and requires the requester to confirm using
  the earlier custody deadline before review and submission.
- Evidence-request creation now stays in context: custody offers, orders, ingredient deliveries,
  product deliveries and traceability open the shared two-step request modal instead of navigating
  to the Evidence Exchange. Existing Evidence Exchange screens remain available for received/sent
  request management and responses.
- Removed recurring frontend blockchain polling from Orders, custody inventory, receipt and shipment
  workspaces. These screens load on entry, refresh after confirmed writes and expose manual Refresh;
  they no longer issue background RPC reads while idle. The ingredient-delivery deadline clock still
  updates locally and does not call the API.

## 2026-12-04 - Nothing private saved before chain confirmation (orders, custody, issuance)

- Private order records, company logo, company-role issuance and custody handoff time/shipment are no longer saved before their transaction confirms. The issuance journal is written from the chain reference after approval.
- Custody company-proof gate reads the registry directly. Delivery proof requests send the registry transaction before the delivery challenge.
- `OPERATION_CONFLICT` and `HANDOFF_TIME_RECOVERY_REQUIRED` are no longer returned; this supersedes the 2026-11-28 saved handoff timestamp.


## 2026-12-06 - Atomic order approval and retired credential paths

- Started the approved storage/contract/VC cleanup plan in `tasks/plan.md`; the full refactor is
  still in progress. No live deployment, data reset, branch, commit or push was performed.
- Supplier custody approval now authorizes Distributor dispatch without a separate release.
  Manufacturer Product approval atomically authorizes delivery and reserves the request's custody
  source; failed stock/route validation rolls back approval. Removed the separate Ingredient release
  contract method, API action, optional release-transaction response and seller UI follow-up/buttons.
- Bumped `supplierManagementPolicy` to 2. API rejects older deployed approval semantics before uploads
  or transaction preparation. Both order kinds recheck current verified batch evidence before approval.
- Removed Access Grant repository/wiring, API endpoints, runtime policy branches, browser client and
  UI, including the grant-based carrier credential download. Holder-controlled requested Product VPs,
  participating Manufacturer presentations, context attachments and ordinary carrier delivery views
  remain. Existing ignored grant JSON files were preserved, not read or deleted.
- Replaced the per-order Ingredient issuer with a batch-only adapter. Removed its JSON repository,
  gateway and SSI format/exports. Orders share the original verified Ingredient Batch VC; cancellation
  cannot prepare revocation of that shared evidence. No replacement per-order issuance fallback exists.
- Fixed shared Ingredient evidence lifecycle: custody dispatch/receipt stages preserve evidence access
  through the order deadline and completed-order status; rejection/cancellation still closes it. The
  current batch/credential expiry, revocation and authorization checks remain separate and active.
- Local identical-state gas regression measured Product atomic approval at 687,936 gas versus 746,967
  for approval plus selection (59,031 gas / about 7.9% less; one rather than two wallet transactions).
  Ingredient approval with delivery authorization measured 303,981 gas. These are local fixture gas
  units, not live fee quotes or whole-system latency measurements. Actual deployment-size tests pass.
- Corrected contract test method access without type suppressions; root typecheck passes. Made the
  restart test's mocked pinning provider explicit so local Filebase configuration cannot change it.
- Verification and outstanding work are recorded in `tasks/implementation-log.md`. Full storage
  separation/recovery, Product Retailer-bound credential holder design, broader direct-delivery and
  obsolete API/contract cleanup, and live browser/performance measurements remain unfinished.


## 2026-12-06 ? Process-level Product evidence and further refactor cleanup

- Applied the confirmed original Manufacturer holder model: process participants request selective
  VPs from that holder, without Retailer-bound issuance, delegated holder signatures or Access Grants.
  Requests bind an exact Product process order; recurring authorization uses constant contract reads,
  with role/holder, kind/batch/Manufacturer and live carrier checks. Review regressions cover cancelled
  older contexts, carrier replacement and colliding Ingredient/Product IDs.
- Removed Product standalone selection/response, direct-mode branches and the remaining Ingredient
  custody-release selector/API/UI. Public Product approval cannot bypass atomic custody reservation.
  Removed the redundant Ingredient approval wrapper and unused local replay script.
- Modern signed-manifest application/Company Role views bypass metadata/issuance journals and
  application preparation no longer persists unconfirmed local company metadata. Added wrong-subject
  protection and eliminated duplicate manifest resolution. Receipt journals serialize same-process
  cross-instance writes and recover after explicit repair without silently resetting corrupt files.
- Verified API 902, frontend 995, SSI 103 and contract 87 tests; all workspace typechecks and builds
  passed. Product approval measured 687,513 gas; Ingredient approval 304,329 gas. Full measurements,
  bytecode sizes, remaining legacy/storage work and limitations are in tasks/implementation-log.md.
- The refactor remains in progress. No live deployment, reset, commit or push occurred; actual contract
  deployment remains with the user. Existing keys, identities, environment and user data are preserved.


### 2026-12-06 ? Batch-only Product evidence and confirmed content recovery

Per-order Product issuance/repositories and order-screen register/revoke/replacement controls are
removed. Product proof requests retain the original Manufacturer holder and exact process binding.
The shared panel conceals prior-company/session claims and revoked/expired evidence. Retailer order
details expose only a business summary; private Product quality/location claims require a holder-signed
VP. Confirmed private order/listing/media reads bypass local JSON and check chain hash/bindings;
corrupt-journal recovery is covered. Root typecheck/build and full API 865, web 977, contracts 87 passed
before the latest content-reader/privacy changes; focused 169 order and 35 batch/runtime process tests
passed afterward. Remaining work stays unchecked in `tasks/todo.md`. No live deployment.


### 2026-12-06 ? Directory recovery and deployment preparation

The verified company directory now reads signed confirmed manifests without an issuance repository;
source-list outages produce a retryable503. Eight directory tests pass. Deployment configuration
requires CompanyProofRegistry and atomic approval policy 2, preserves the data directory and defaults
to a fresh v4 journal; its local policy regression passed. A conditional deployment/cutover checklist
is in `tasks/deployment.md`. Root typecheck/build and full API867, web979, SSI 86, contracts87 passed
before these latest directory/configuration changes; final rechecks follow. No live deployment or
environment changes. Broad legacy/recovery/performance work remains in `tasks/todo.md`.


Final checkpoint for this continuation: root typecheck/build passed; full API870, web979, SSI 86 and
isolated local contracts88 passed (2,023 tests total). Nine directory tests include actual application
manifest-source outage handling. Reviewer findings were fixed and regression tested. The final
review found no remaining concrete issue in this slice. The plan still tracks unfinished legacy,
recovery/performance and real-browser acceptance work; deployment is not yet the only remaining task.
No deployment, environment changes or user-data reset was performed.


### 2026-12-06 ? Confirmed organisation/location metadata

Organisation name/logo and edited company location metadata now use confirmed chain references and
encrypted IPFS, with no local alias/profile discovery or writes. Each owner confirms one wallet
transaction; expected-hash checks reject stale forms and competing writes. Existing location IDs,
registration events, owner and stock remain unchanged. Initial-site prefill uses approved signed
manifests, without company JSON; recognized local references only omit optional prefill. Confirmed
refresh failures cannot offer a second save. Original keys, files and pins are preserved.

Configuration now verifies branding policy 2/location metadata policy 1 as well as atomic approval.
Current sources need a matching full redeployment. API 880, web 985 and local contracts 90 passed;
root typecheck/application build/Solidity compile passed. Existing SSI 86-test checkpoint is unchanged.
Orders runtime24530 stays below 24,576, with only 46 bytes remaining. Logical location getter calls
batch 32 at a time; the 80-call fixture used 4 transports including runtime verification. This does not
certify live performance. Remaining journals, legacy routes and full recovery/browser acceptance stay
open in `tasks/todo.md`; no live deployment or environment update occurred.

## 2026-12-06 ? Receipt contract selector cleanup

Removed the unused four-argument `IngredientDelivery.receiveRoadShipment` source ABI selector and routed optional-vehicle API receipts through `receiveRoadShipmentWithVehicle`; empty vehicle keeps the existing shipment vehicle. The corrected API covers both cases. Local contract deployment/size gates, 90 contract tests, 881 API tests, root typecheck/build and Solidity build passed. IngredientDelivery runtime/initcode are 22,388/22,926 bytes; Orders remains 24,530 bytes with 46 bytes of runtime headroom. Active company-logo reads also stopped using locally staged application logos as confirmed branding; the approved signed manifest and current registry reference remain supported. This is a narrow contract/storage cleanup, not completion of storage migration, contract redesign, full-flow performance testing or live deployment.

Ingredient and Product catalogue discovery now resolves confirmed encrypted metadata by registry CID and validates hash/batch/owner binding without a local business-record fallback. Remote failure remains explicit. The full API suite passed 881 tests after this change. Other journal consumers and whole-system performance/recovery gates remain open.

### 2026-12-07 — Storage and contract continuation

Confirmed traceability, Ingredient list/document, Product presentation and production transfer
reads use chain references and encrypted IPFS with hash/context checks. Confirmed Ingredient
credential retries reconstruct signed metadata from the chain CID; local records remain a
rebuildable cache and old random-ID discovery aid. On-chain custody offers no longer write a
private preconfirmation copy, and the shared proof inbox skips the local evidence-file scan.
Ingredient list reads are capped at eight concurrent batch lookups per chunk.

The direct Ingredient assignment/response/pickup path and standalone approved-receipt contract
function are retired; supported custody orders still require Supplier approval, Distributor
delivery and Manufacturer physical receipt. Old listing/proposal/allocation/dispatch/receipt
contract paths remain for a separate stock/caller audit. Current local checks: API 882, web 978,
contracts 82, workspace typechecks and production build passed. Mock order workload was 367
cold and 80 warm read-model contract reads for 40 orders/20 catalogue batches, with no IPFS
downloads in that fixture. Live performance, full-flow gas, browser/wallet/camera and complete
fresh-backend recovery remain unverified. Deployment remains with the user.
Latest local runtime bytecode is Orders 23,052 and IngredientDelivery 19,344 bytes, both below
the 24,576-byte limit; approval fixtures report 304,507/688,283 gas for Ingredient/Product.
Local mined custody-to-buyer operational legs total 2,366,616 gas across six Ingredient
transactions and 2,560,258 gas across five Product transactions. They exclude registration,
order creation and credential/proof steps and are not live fee estimates.
Confirmed Manufacturer and Distributor transfer retries now report the existing transfer even
after receipt without repeating current product/inventory checks; new transfers still require them.
Company Role VP listings no longer scan the local issuance journal for an optional issuer name;
the issuer DID and any verified disclosed name remain available.
Own Company Role identity/verification reads work with no issuance repository when encrypted
CID retrieval is configured, as shown by the fresh-service regression.
Modern approved Company Role issuance/status retries also verify the signed chain CID without
reading or saving an issuance journal; old v2 records without remote retrieval retain their
local fallback. Application, role and expiry bindings are checked against the chain reference.
Shared certification downloads now use only the CID disclosed in the verified Ingredient VP,
with file hash checks and no local attachment read.
Retailer Product-source evidence options now resolve linked Ingredient metadata by confirmed
batch CID as well; local batch workflow files are no longer a read path for those names. Product
and linked Ingredient lookups process two at a time at each level to bound the new IPFS fan-out.
Remote-enabled Ingredient evidence no longer falls back to a local credential if the chain
credential or CID is missing.
Remote-enabled Company Role evidence also fails closed when its chain credential content
reference is missing; it does not consult the local issuance journal. A focused regression
passes, and the full API, web, SSI and local contract suites, workspace typechecks and production
build passed after this edit (880/978/86/82 tests). No live deployment was performed.
The custody Company Role VP source now follows the same chain-CID rule. Its modern test fixture
reads signed source credentials from encrypted CIDs; a missing CID returns an error without
consulting the local issuance journal. After that API-only edit, 881 API tests and root
typechecks passed; web/SSI/contract results above remain valid.
The custody Ingredient Batch VP source also uses the chain credential CID when remote retrieval
is configured. A missing CID no longer returns a local signed copy; the certification regression
now uses encrypted CID content. Full API 882, root typechecks and production build passed after
this edit. Whole-system latency and recovery remain unverified.

Workflow cache recovery now preserves corrupt JSON bytes before rebuilds. Confirmed ingredient
credential drafts and event indexes rebuild from verified chain/IPFS sources; journals that may
contain pending uploads or workflow operations remain fail-closed. Verification in this continuation:
workspace typecheck passed; blockchain 174, ingredient-batch 42, production-flow 35,
custody-transfer 42, SSI API 14, JSON-cache 5, and frontend 976 tests passed. Live chain/IPFS
recovery and shared-directory multi-process safety remain unverified.
## 2026-12-08 - System-wide read performance (offline-verified)

- Custody-offer list/detail and the VP list now read through the display read model (`?refresh=1` forces live);
  VP display verification is memoized for 30 s and cleared by confirmed chain events (`custody-credential-vp.ts`).
  `verify()`, `respond()` and the duplicate-pending check in `createRequest` always verify fresh.
- Four caller-independent views joined the Multicall allow-list; pinned page reads share one `eth_blockNumber`.
- Custody-offer actions reconcile one offer instead of the whole list.
- Not done: live before/after (needs redeploy with `RPC_TRANSPORT_LOG=1`), pagination, targeted invalidation,
  audit of other pages. Details: `docs/performance/`.

## 2026-12-08 - Custody-offer list paging (sender view)
- `GET /api/orders/custody-offers` accepts `tab=current|history` with `page`/`pageSize`, returns the page, total
  and both tab counts, and hydrates only that page; the Supplier/Manufacturer page uses it unless a search is typed.
  The Distributor view still loads the full list (merged with on-chain handovers). See `docs/performance/`.

## 2026-12-08 - Post-action reads (all pages)
- New `refresh=sync` read mode: after a confirmed write, list reads catch the event index up and re-read only invalidated
  records instead of rebuilding the page live. Reconcile loops and the first read after a write use it; manual Refresh stays live.
  Custody-handoff reconcile polls one offer per attempt. See `docs/performance/implementation-log.md` section 15.

## 2026-12-08: Removed unused pages

- Removed the in-workspace **Traceability** page for every stakeholder (web route/menu entry, `TraceabilityWorkspace`, `GET /api/orders/traceability`, `business-traceability.ts`). The public product traceability / QR lookup is unchanged. Retailer "Received products" → View now opens the existing history detail.
- Removed the **Request product fields** button and form (`?new=product`) from Evidence Exchange. Existing product-field requests stay readable and can still be answered; the create endpoint on the API is unchanged.

## 2026-12-08: Calmer "confirmed, still updating" messages and registration address

- After a confirmed transaction whose list has not caught up (location, order request, shipment/handoff, permissions), the app now says the action is confirmed and records are still updating, instead of an error-style "do not register/submit again" text. The profile location case uses the shared `TransactionSyncBanner` with a "Check for updates" button.
- Company registration: the existing Business address now has a checked-by-default option "Use this address for pickups and deliveries". It sends the signed business address as the manifest's initial location (name "Head office"), which Profile pre-fills when adding the first location. Locations can still be added or changed in Profile.

## Navigation, custody inventory and product evidence fixes
- The Retailer "Received products" page and its Overview card were removed.
- Sidebar entries, tabs and in-page headings now share one name through `workspacePageTitle` (Shipments, Orders, Stock at distributors, Send to custody, Applications, Audit reports, Activity log, My products).
- Custody inventory (Supplier and Distributor) was empty because the API response did not include `actor`, which the page uses to keep only the company's own positions. It is now returned.
- Evidence Exchange (Manufacturer and Retailer) has a "Product evidence" filter next to Company identity and Ingredient evidence.
- Retailer product detail lists the product's ingredients in a paginated table with a per-ingredient "Request evidence" action; the "Ingredient links" claim was removed from the product credential request dialog. Browse now reads each product's ingredient links (with supplier names).
- Distributor product delivery review: "Next action" uses the shared card style, and attachments below are status-only until dispatch, where the Company Role VC toggle lives.
- Not verified in the browser.

- Evidence Exchange filters (All / Company / Ingredient / Product) now share one search and status filter and cache their last records per wallet session, so switching no longer reloads. Retailers create ingredient evidence requests only from Browse products → product details (per-ingredient "Request evidence"); the inline "New evidence request" composer was removed from Ingredient evidence.
- Ingredient evidence request (Browse products → product → ingredient) now uses the same "Request details" dialog design (`ClaimToggleGrid`) and only offers fields the Supplier's ingredient credential contains (`GET /credential-vp/available-ingredient-claims`, same role gate as a VP request; fails open to the Supplier's own response limits).

## Performance pass 2 (2026-12-09)

Measured first (live, Sepolia ~450 ms per RPC transport): most warm GETs cost 1.7-3.3 s because a non-allow-listed route paid a live three-round authorization on every call, custody offers / information requests / credential VP lists were rebuilt (~10 transports) on every call, and `display()` blocked on the event sync every 5 s.
- Live authorization is now one read round for a known wallet: the credential status and record are read alongside the stakeholder using the credential last seen for that wallet, and used only when the stakeholder still points at it. Revocation, expiry, role and permission changes are still read live every time (offline tests cover revocation and a rotated credential).
- Production-flow `getAccess` starts the credential-status read with the stakeholder read when the (write-once) credential id is already known.
- 15 s positive authorization cache extended to pure display reads: `orders/action-counts`, `orders/credential-vp` (list), `blockchain/operations`, production-flow list GETs and `ingredient-batches` list. Evidence, material, document and write routes stay fully live.
- `OrdersService.snapshotList`: custody offers (list and detail), information requests, credential VP list, company profile and own branding use the shared stale-while-revalidate snapshots (fresh 5 s, max 2 min, keyed by chain, contract, wallet, role and query). Any non-GET orders request clears them when it finishes, events touching the wallet clear them, and `refresh=1|sync` forces a rebuild. The web adds `refresh=sync` to these reads for 10 minutes after the session's own write.
- `ReadModelGateway.display()` no longer waits for the 5 s event catch-up on a plain page read once one has succeeded; forced reads still wait.
- Web: parallel `/api/auth/session` callers share one in-flight request.
- Post-action latency floor is the chain confirmation depth (2 blocks), not the API.
- The unscoped orders state (`GET /api/orders` without a scope or order detail; used by Shipments, Receive shipment and Orders) now also uses the page snapshot. Live probe before this step: 5-15 s on every call (23 RPC transports); the scoped pages were already 3-5 ms warm.
- Live probe after the first batch (Manufacturer, Sepolia), cold -> warm: custody offers 883 -> 16 ms, information requests 13 -> 5 ms, credential-VP 1903 -> 3 ms, profile 948 -> 3 ms, action counts 5 ms (cache hit) / 1272 ms (live check), operations ~950 ms (3 transports, still live), company-role/me ~2 s (live decrypt), scoped `catalogue` 1634 -> 5 ms, `browse` 6262 -> 3 ms, `shipment-workspace` 3016 ms cold.
- Order detail (`GET /api/orders?scope=order-detail&orderId=`) was not snapshotted and ignored `refresh`, so every open and every post-write poll rebuilt it live (10 s, 39 RPC transports observed). Every orders page state, including a single order, now uses the snapshot keyed by wallet, role, scope and order id, and the route honours `refresh=1|sync`.

## Post-action responsiveness and UI consistency pass (2026-12-09)

- Post-action lag: reads of confirmed records are pinned about two blocks behind, so reloads right after a confirmed write showed pre-write data and several waits gave up after 9.5 s. One central mechanism replaces per-page waits: the web app records the receipt block and sends `X-Min-Block` on later GETs; the API answers `409 INDEX_UPDATING` at once (never holding the request) until the confirmed index reaches it and proves it with `X-Index-Block`. Applied to orders, production-flow, custody-transfers and ingredient-batches. Client budget 30 s then a plain read; signed-out requests are not gated. See `docs/api/README.md`.
- Removed the 9.5 s custom reconcile schedules and fixed the sidebar badge poll; transaction-progress limit 20 s -> 65 s; the read cache no longer serves reads invalidated in flight.
- Custody-offer creation and product prepare start independent chain reads together (error order unchanged); batch evidence is fetched only for the sender's own batch.
- UI consistency: one shared status-to-badge mapping (`credential-status.ts`; Expired is red, Accepted and Verified stay distinct); hard-coded "Verified" fallbacks removed; tabs, error/retry, back links, headings, jargon and wording unified across admin, orders, shipments, custody and traceability; width caps removed from registration, receipt and trace pages; `BtnLink` added; unused components removed (`WorkspacePage`, `CredentialGatePage`, old receipt-confirmation screens).
- Validation: root build and typecheck passed; web 1049 tests and all API, ssi, qr and workspace-access suites passed. Contract tests could not run (Hardhat environment fault). Live read-only smoke on Sepolia (Manufacturer): no console errors on orders, shipments and evidence pages; warm reads 2-4 ms. Not measured live: cold page loads, post-action receipt-to-visible time, other roles. No contracts, deployment or commit.

## Direct record reads, RPC cooldown and sync backoff (2026-12-09)

- Per-record GETs right after the caller's own confirmed write are served at the receipt block (`X-Read-Source: tip`) instead of waiting about 24 s for the confirmation-depth index; the depth (`CHAIN_EVENT_CONFIRMATIONS`) is unchanged. Tip reads bypass every cache; the web app keeps them in memory, labelled provisional, until the index proves the block. Lists keep the 409 wait. See `docs/api/README.md`.
- A rate-limited RPC endpoint is re-probed at doubling intervals (30 s up to 5 min, `RPC_ENDPOINT_COOLDOWN_MAX_MS`); a mocked 7 s rate-limit test sends at most 3 probes instead of 7. A failed event-index catch-up backs off 2-30 s so repeated gate retries add no provider load.
- The 30 s wait budget no longer drops the pending block silently: the read is served, the user is told lists may not show the transaction yet, and the block stays pending until the index proves it.
- Validation: API 1004 and web 1053 tests pass. Not measured live: receiptToVisibleMs with tip reads, because it needs a Sepolia write. Production-flow and product-batch workflows were not individually exercised.

## Index catch-up watcher and probe backoff (2026-12-12)

- `CHAIN_EVENT_CONFIRMATIONS` is unchanged (2): persistent indexing and pinned reads keep their depth, and the index still re-verifies its checkpoint hash to rebuild after a reorg.
- Web: when a read gives up waiting for the index (30 s), `min-block.ts` now starts one background watcher per block. It re-checks `/api/orders/action-counts` with backoff up to the server's Retry-After for 10 minutes. When the index proves the block it clears the pending flag and provisional tips, drops cached reads and remounts the workspace page so its lists re-read. If 10 minutes pass it tells the user to refresh. Every write path uses `recordConfirmedBlock`, so this applies to all transaction workflows. Per-record reads still show the confirmed record from the chain tip first.
- API: a passing RPC health probe no longer resets the endpoint's backoff streak; only a successful live read does. A primary whose cheap probes pass but whose live reads are still rate limited now backs off 1 s, 2 s, 4 s instead of receiving live traffic every cooldown (test: 8 live reads before, at most 4 after).
- Not measured: receiptToVisibleMs and RPC transport counts need a signed Sepolia transaction. The 429 failover only helps when a secondary or emergency endpoint is configured (a single primary retries in place).

## Post-write reads: sync instead of full rebuild, short gate hold (2026-12-12)

- Web: `getOrders` forced with `refresh: true` right after a confirmed write now sends `refresh=sync` (re-reads only what the confirmed events touched); a manual refresh once the view has seen the write still sends `refresh=1`. Order lists are unchanged (they take only `1`). Reason: a live Sepolia log showed one `refresh=1` read making 99 sequential RPC calls over about 26 s after the index wait.
- API: `minBlockGate` holds a read behind the index for up to 6 s (`INDEX_HOLD_MS`) before answering 409 with `Retry-After: 1`, polling the in-memory watermark every 250 ms and stopping if the client disconnects. This cuts the client's 3 s poll rounds (about 8 409s per write observed) to a few. The 24 s confirmation wait is unchanged.
- Validation: API 608 tests (blockchain and orders) and the web feature suite pass (one full run had 2 unidentified failures that passed on rerun); both type-checks pass. Not measured live: the new receiptToVisibleMs, 409 count and RPC count need a signed Sepolia write.

## VP claim check no longer rejected after a write (2026-12-12)

- Bug: for 10 minutes after any write, `refreshAfterWrite` added `refresh=sync` to `GET /credential-vp/available-claims`, whose schema is strict, so the server answered 400. The form swallowed the error, offered every field, and the request then failed with 409 `REQUESTED_CLAIMS_UNAVAILABLE`.
- Fix: `orders.api.ts` adds `refresh` only to GET list/detail reads (custody offers, information requests, the VP list, profile, branding), never to the claim checks or POSTs. Test in `orders-fresh-read.test.ts`.
- Not changed: the form still ignores a failed claim check silently (`CredentialPanelWithModal.tsx`).

## Gate re-kicks the index catch-up; per-request timing (2026-12-12)

- API: a read held by `minBlockGate` now asks the index to catch up once a second while it waits (the source deduplicates and throttles it, so no extra RPC pressure). Before, the single kick before the hold was the only one, so the index could advance only if another request started a scan. The gate is shared by orders, production-flow and custody-transfers reads. Test: the index advances only after a second sync; it fails (409) without the re-kick.
- API: gated reads add `Server-Timing: index-hold;dur=<ms>` and the orders route now appends its own Server-Timing (RPC transports, queue, failover) instead of replacing it, so one response header shows where a read spent its time.
- Finding, not changed: the order-state build is already parallel per stage (`Promise.all`); the roughly 260 ms steps in the log are dependency depth (order, attachment, credential, status, stakeholder), so no shared parallel read layer was added. Still open: order lists rebuild fully after a write (the server accepts only `refresh=1` for them), and `credentialPanelFor` does a full forced `state()` on every VP request (not switched to `sync`: it is a fail-closed attachment check).
- Not measured live.

## Order list and forced list reads use sync after a write (2026-12-12)

- API: `GET /api/orders?scope=order-list` now accepts `refresh=sync` (the reader serves the read model and re-reads only what new events invalidated); `1` still rebuilds everything. Test: `sync` does no extra chain reads, `true` does.
- Web: `getOrders` uses `sync` for every view, order lists included, when a write is not yet seen; a manual refresh still sends `1`. `getCustodyOffers` and `getInformationRequests` with `refresh` send `sync` within 60 s of the session's own write (`forcedRefresh`), otherwise `1`.
- Unchanged on purpose: `credentialPanelFor` (VP request) still does a forced full read, because `sync` could return a stale "not attached" and wrongly refuse a valid request; a safe fix is a targeted attachment read, not built. Per-record polls (`getCustodyOffer`) keep `refresh=1`: they are tip reads of one record.
- Reorg handling is already covered by tests: `contract-events.test.ts` (checkpoint change rebuilds the index) and `min-block.test.ts` (confirmed read replaces a differing tip).
- Not measured live.

## Cheap catch-up probe; action-counts accepts sync (2026-12-12)

- Live run showed `GET /action-counts` costing 15-25 RPC transports (3-4 s) five times in one action. The catch-up watcher probed it. It now probes new `GET /api/orders/index-block` (behind the same gate, no chain reads).
- `action-counts` now accepts `refresh=sync`; the navigation badges send `sync` right after the session's own write (`forcedRefresh`), `1` otherwise.
- Not measured live.

## Single-record reads after shipment and credential actions (2026-12-13)

- Shipment actions and pickup handoff re-read one shipment (`GET /api/orders?scope=shipment-detail&shipmentId=`); credential actions on custody offers and shipments re-read only that record; the lists follow behind.
- Tip reads now find new shipments and credential requests in up to 64 blocks past the confirmed index. These blocks only discover record ids and are never stored.
- Evidence, create request, delivery identity, custody VP, supplier batch and product batch pages now read one record after their action. New single reads: `GET /api/orders/credential-vp/:requestId`, `supplier-inventory/:batchId`, `product-batches/:batchId`; `organisation` and new orders are served at the receipt block.
- Security review fixed: tip-read paths are matched case-insensitively (a differently cased URL let a permission check read unconfirmed events).
- Fixed: the credential panel on Retailer receive-product detail never appeared (it read `shipments`, not `logistics.shipments`); it now uses the single-shipment read. 1080 web tests; not checked in a browser.
- Also fixed from review: a URL with very many query keys is never a tip read, and `?refresh=1` on one VP request no longer clears the shared verification cache.
- Verified: API 1021 and web 1079 tests, both type-checks. Not checked in a browser or on a live chain.
- Then finished T11, T16, T17, T20 and T22: catalogue credential panel, replaced images, newly registered ingredient batch, admin credential page and location registration read only the changed record. New reads: `GET /api/ingredient-batches/:batchId`, `GET /api/blockchain/credentials/:credentialId` (security review: nothing above low; its one low cost finding, the admin read scanning every application, is fixed).
- A later audit against a stricter five-step flow found 11 actions that still break it; `docs/transaction-refresh-tasks.json` now shows 15 of 26. Verified: API 1023 and web 1089 tests, both type-checks. Not checked in a browser or on a live chain.
- Those 11 are now fixed: all 25 user actions follow the flow by code and unit tests (T23 has no reachable control). New single reads: `GET /api/orders/profile/locations/:location`, `catalogue/products/:batchId`, `credential-panel/custody-position/:positionId` (ingredient positions only), `GET /api/blockchain/applications/:applicationId`. Verified: API 1028 and web 1113 tests, both type-checks, security review. Not checked in a browser or on a live chain.
- Role checks now read the newest block on every request. Block pinning is decided per caller (`MultiRpcProvider.send`); ethers' 250 ms call sharing is off there, because both could hand one request's block to another.
- Not measured live (local chains use 0 confirmations).
