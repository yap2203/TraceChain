# Product Batch VC workflow

A Product Batch VC is Manufacturer-signed evidence issued once for a product batch. It is reused by approved Retailer orders. It is not stock transfer, physical receipt or independent quality certification. Manufacturer-provided quality claims retain that meaning.

## Create, register, attach

1. Create the product using received ingredients. The encrypted product metadata anchors the prepared Batch VC ID, hash, CID and registry.
2. Product creation confirms first. Explicitly choose Continue to register Batch VC for the separate MetaMask registration. Rejection retries only registration, using its original ID and expiry. Existing batch details expose the recovery control. A known submitted transaction offers Retry loading, not another issuance.
3. For each order choose Approve and attach VC. A confirmed approval event and exact order/batch/party bindings attach the existing credential. No credential transaction follows automatically. Approval also authorizes delivery and reserves the requested Distributor custody stock in the same transaction. A failed reservation reverts approval; there is no follow-up release signature.
4. Distributor records physical dispatch separately; the Retailer confirms physical receipt. Live registry, signature, expiry, issuer, batch/product state, permissions, stock and order checks remain required. Cancellation of one order never revokes the shared VC.

## Holder-controlled evidence access

- Access Grants, their local repository and the carrier shared-credential endpoint are removed. Distributor business delivery views remain participant-scoped. Additional credential claims require a permitted VP request to the actual holder; attachment does not disclose all claims.
- Process participant to Manufacturer: request named fields for a purpose, verifier and deadline. The original Manufacturer holder selects disclosures and signs the VP with its bound wallet. A Retailer or Distributor cannot present the Manufacturer-held credential as its own. Live participant membership, issuer signature, holder wallet, deployment, challenge, expiry and credential lifecycle are rechecked. Preview and verification remain separate from acceptance and physical receipt.

Full disclosure bundles remain encrypted on the backend. A normal order detail returns a permitted business summary. Request signing material includes only requested disclosures. Revoking access cannot erase content already downloaded.

## Company Role VC attachment and VP requests (Ingredient and Product)

Attaching is optional, stores only a reference and discloses nothing. A VP can be requested only for a credential attached (or, for batch credentials, associated) in that context, by another company taking part in it.

- Order: buyer and seller attach on the order. The order contract rejects other wallets, so a Distributor attaches on the custody position it delivers from and that reference shows on the order.
- Shipment: order, position and custody-offer references carry in; nothing is copied or attached again.
- A product order has no custody position, so its Distributor attaches on the received custody-offer transfer that stocked the warehouse (or on the offer, or later on the shipment). A Manufacturer follows the shipment of its own order sent from Distributor stock (read and VP requests only; no dispatch or receipt actions). Later resales of the batch stay hidden from it.

## Enforcement and limitations

CredentialRegistry enforces its own registration permissions and lifecycle. Order/delivery contracts enforce their own stage, role, inventory and location rules. SD-JWT validity and required Product Batch VC checks are application gates; direct contract callers can bypass those API-only evidence requirements. Product approval is atomic in the refactor source; standalone Product selection and direct-carrier response methods are removed. The cryptographic VP checks remain off-chain.

The per-order Product issuer, issuance repository and buyer-bound presentation fallback are removed. This source requires batch anchors and a clean matching development deployment; retired business formats are unsupported. Existing user files are preserved.

Confirmed batch anchors and shared encrypted content permit recovery without a copied product creation journal. Original issuer material remains necessary to issue new evidence or recover an unsubmitted draft. No Access Grant JSON is read or written. The user confirmed original-holder process attachment on 2026-12-06. No separate Retailer-bound VC is required. Remaining business-journal and delivery cleanup is tracked in tasks/plan.md. RPC, issuer-resolution or content outages remain errors rather than empty success.

See [runtime and migration boundaries](BATCH_CREDENTIAL_MIGRATION_PLAN.md) for the implemented two-order demonstration and testing limits. The atomic approval source requires supplierManagementPolicy version 2 and a fresh complete deployment. No live deployment was performed. Physical device/browser tests and live writes were not performed during implementation.
