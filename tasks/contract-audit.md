# TraceChain Independent Smart Contract Audit

**Audit timestamp:** 2026-12-07T18:06:49+08:00  
**Git revision:** `23641066e2a1587655f11f85bd5d54713a7326da` (dirty working tree)  
**Compiler:** `solc 0.8.34` (`viaIR: true`, `runs: 200` default; `runs: 1` for `SupplyChainOrders.sol` and `IngredientDelivery.sol`)  
**Raw evidence:** `tasks/audit-evidence/build-contracts.log`, `tasks/audit-evidence/tests-contracts.log`, `tasks/audit-evidence/contract-deploy-gas.log`

---

## 1. Deployed Contract Inventory, Bytecode Sizes & Deployment Gas

Measured via isolated Hardhat EDR deployment (`tasks/audit-evidence/measure-contracts.mts`, `tasks/audit-evidence/contract-deploy-gas.log`, ExitCode `0`):

| Contract | Responsibility | Runtime bytecode (EIP-170 max 24,576 B) | Initcode (EIP-3860 max 49,152 B) | Deployment gas | Remaining legacy functions / notes |
| --- | --- | --- | --- | --- | --- |
| `StakeholderRegistry` | Stakeholder roles, applications, role changes, admin transfer, permissions, branding CAS | 14,187 B (margin 10,389 B) | 15,458 B (margin 33,694 B) | 3,436,709 | `companyBrandingPolicy() -> 2` |
| `CredentialRegistry` | Anchors `CompanyRole`, `Ingredient`, `EvidencePresentation`, `Product` VCs & status | 6,061 B (margin 18,515 B) | 6,278 B (margin 42,874 B) | 1,363,871 | `productCredentialPolicy() -> 1`; `CredentialType.EvidencePresentation` retained for history |
| `CompanyProofRegistry` | Wallet-bound company identity proof requests, responses, reviews, rejections | 4,321 B (margin 20,255 B) | 4,487 B (margin 44,665 B) | 991,632 | None |
| `EvidenceRegistry` | Ingredient evidence requests, supplier responses, buyer acceptance/closure | 5,840 B (margin 18,736 B) | 6,112 B (margin 43,040 B) | 1,318,199 | None |
| `IngredientRegistry` | Ingredient batch registration, listings, media, supply reservation & consumed stock | 8,061 B (margin 16,515 B) | 8,323 B (margin 40,829 B) | 1,796,183 | `consumeIngredient` (reverts when `supplyOrders != 0`) |
| `ProductRegistry` | Product batch creation, ingredient consumption links, Product Batch VC link (`registerProductCredential`), status, media | **8,559 B** (margin 16,017 B) | 8,906 B (margin 40,246 B) | 1,902,467 | `createProduct` (`public`, reverts without valid `productionLocation` when `supplyOrders != 0`) |
| `CustodyTransfer` | Product custody inventory, road transfers, `ProductDelivery` child, receipts, discrepancies | **20,021 B** (margin **4,555 B**) | 28,836 B (margin 20,316 B) | 6,169,603 | `createTransfer` (reverts with `InvalidState` when `supplyOrders != 0`); `confirmReceipt` (reachable only for standalone transfers) |
| `ProductDelivery` _(child of CustodyTransfer)_ | Per-order Product custody reservation, dispatch, completion, cancellation | 8,114 B (margin 16,462 B) | 8,397 B (margin 40,755 B) | Included in `CustodyTransfer` | None (`mode = 1` removed) |
| `SupplyChainOrders` | Locations, items, order requests, atomic seller approval, evidence linking, corrections | **18,210 B** (margin 6,366 B) | **38,562 B** (margin **10,590 B**) | 8,206,179 | `requestBatch`/`requestOrder` revert with `InvalidState` for `kind == 1` (`kind == 2` creates un-approvable `requestOnly == false`); `requestIdentity`, `attestIdentity`; dead struct/event slots (`proposedBatch`, `allocated`, `shipments`) |
| `IngredientDelivery` _(child of SupplyChainOrders)_ | Warehouse registration, leg-1 dispatch, custody positions, leg-2 custody orders & receipt | 19,344 B (margin 5,232 B) | 19,805 B (margin 29,347 B) | Included in `SupplyChainOrders` | None (`receiveRoadShipment`, `arrangeDelivery`, `arrangeFromCustody` removed) |
| `CustodyOfferRegistry` _(companion)_ | Pre-shipment custody offer lifecycle & `shipmentToOffer` mapping | 10,524 B (margin 14,052 B) | 11,043 B (margin 38,109 B) | 2,333,523 | None (`createOffer` enforces `isValidTraceabilitySource` / `isTransferable`) |

- **Total isolated deployment + wiring gas:** **27,789,165 gas** (25,455,642 gas for `TraceChain.ts` + 2,333,523 gas for `CustodyOfferRegistry.ts`; wiring calls: `configureCredentialRegistry` 49,890, `configureIngredientRegistry` 55,113, `configureProductRegistry` 55,470, `configureSupplyOrders` on IngredientRegistry 55,184 and CustodyTransfer 55,142).
- **EIP-170 & EIP-3860 compliance:** **PASS** — every contract deploys within the 24,576 B runtime and 49,152 B initcode limits without raising or bypassing limits. `CustodyTransfer` has **4,555 B** runtime headroom.

---

## 2. Contract Consolidation Evaluation (One Main Contract)

- **Outcome:** **Evaluated and rejected with concrete bytecode-size evidence** (not left unfinished).
- **Evidence:** Combining the four core traceability contracts (`SupplyChainOrders` 18,210 B + `IngredientDelivery` 19,344 B + `CustodyTransfer` 20,021 B + `ProductDelivery` 8,114 B) totals **65,689 B** of runtime bytecode (~2.67× the 24,576 B EIP-170 limit). Even merging just `SupplyChainOrders` + `IngredientDelivery` yields **37,554 B**, exceeding EIP-170 by 12,978 B. Because proxy/diamond patterns were excluded by `tasks/plan.md:180`, the modular custody-only suite was retained.

---

## 3. Workflow, Authorization & Security Invariant Verification

| Check | Status | Source Code & Test Evidence |
| --- | --- | --- |
| Seller approval & delivery authorization in 1 tx (no separate release tx) | **VERIFIED** | Ingredient: `SupplyChainOrders.decideRequest` (`L39-50`) calls `_startIngredientDelivery` (`L47`) -> `IngredientDelivery.start` (`L225-236`). Product: `SupplyChainOrders.approveProductDelivery` (`L21-26`) calls `_decideRequest` + `ProductDelivery.selectApproved` (`ProductDelivery.sol:55-74`). Tested in `SupplyChainOrders.ts:94,429,461,777`. |
| Stock reservation & quantity accounting | **VERIFIED** | Ingredient: `IngredientRegistry.reserveSupply` / `receiveSupply` / `consumeReceived` (`L72-99`); `IngredientDelivery.getPosition` (`L117-124`) & `dispatchCustodyOrder` (`L147-164`). Product: `CustodyTransfer.reserveProductDelivery` / `dispatchProductDelivery` / `releaseProductDelivery` / `_confirmReceipt` (`L14-39,383-403`). |
| Failed approval atomic rollback | **VERIFIED** | Reverts in `IngredientDelivery.start` or `ProductDelivery.selectApproved` / `CustodyTransfer.reserveProductDelivery` revert the entire tx, rolling back `requestDecision` and `order.status`. Tested in `SupplyChainOrders.ts` (insufficient-stock & wrong-route rollback). |
| Unauthorized dispatch / receipt denial | **VERIFIED** | Role, permission, `locationOwner`, and `recipient == msg.sender` checks in `IngredientDelivery.sol:100-103,150-152,167-169`, `ProductDelivery.sol:77-78`, `CustodyTransfer.sol:47,208-214,376-380`. |
| Duplicate receipt protection | **VERIFIED** | `IngredientDelivery.receiveRoadShipmentWithVehicle` (`L167,174`) checks `receiptUsed[receiptId]` and `status < 3`; `CustodyTransfer._confirmReceipt` (`L382,401`) requires `Status.AwaitingReceipt`. |
| Retired direct-delivery paths unreachable | **VERIFIED** | `ProductDelivery._select` (`L70`) hardcodes `mode = 2`; `SupplyChainOrders` removed `propose`, `allocate`, `dispatch`, `receiveIngredient`, `getShipment`, `getOrderShipments`; `IngredientDelivery` removed `arrangeDelivery`, `arrangeFromCustody`, 4-arg `receiveRoadShipment`. |
| Legacy functions cannot bypass new workflow | **VERIFIED** | `IngredientRegistry.consumeIngredient` (`L190`), `ProductRegistry.createProduct` (`L87-88`), `CustodyTransfer.createTransfer` (`L201`, reverts when `supplyOrders != 0`), and `SupplyChainOrders.requestOrder`/`requestBatch` for `kind == 1` (`L134,175`, revert with `InvalidState`) are blocked; `kind == 2` `requestOrder`/`requestBatch` cannot be approved (`_decideRequest` reverts at `L45`). |
| Credential & evidence bindings enforced | **VERIFIED** | `CompanyRole`, `Ingredient`, `CustodyOfferRegistry.createOffer` (`L161,171`), and `Product` (`ProductRegistry.registerProductCredential` `L134-150` + `isTransferable` `L151-170`, requiring valid `CredentialType.Product = 4`) are all enforced on-chain. |
| Contract wiring & generated ABIs match | **VERIFIED** | `TraceChain.ts`, `configure-sepolia.ts` (verifying `CustodyOfferRegistry` at `L140-169`), `EthersOrdersGateway`, `blockchain-gateway.service.ts:48`, `production-flow.gateway.ts:60`, and `seed-custody-transfer.ts:40` all match the 14-field `getTransfer` tuple and current `SupplyChainOrders` ABI. |

---

## 4. Gas Measurements (Local Hardhat Suite)

Measured by running `npm.cmd run test:contracts` (`tasks/audit-evidence/tests-contracts.log`, **79/79 passing**):

| Operation / Workflow | Measured Gas | Transactions | Notes |
| --- | --- | --- | --- |
| Product approval (atomic `approveProductDelivery`) | 715,918 gas | 1 tx | Historical separate baseline on same snapshot: 746,967 gas (2 txs); saves 31,049 gas (~4.2%) and 1 wallet tx |
| Ingredient approval (`decideRequest` with atomic delivery auth) | 304,485 gas | 1 tx | No separate release tx |
| Ingredient custody-order legs (intake -> order -> approval -> dispatch -> receipt) | 2,366,160 gas | 6 txs | Excludes registration, offer creation, and VP steps |
| Product custody-order legs (intake -> order -> approval -> dispatch -> receipt) | 2,661,088 gas | 5 txs | Excludes production, batch VC, offer creation, and VP steps |
