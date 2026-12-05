# Product Batch VC workflow

A Product Batch VC is Manufacturer-signed evidence issued once for a product batch. It is reused by approved Retailer orders. It is not stock transfer, physical receipt or independent quality certification. Manufacturer-provided quality claims retain that meaning.

## Create, register, attach

1. Create the product using received ingredients. The encrypted product metadata anchors the prepared Batch VC ID, hash, CID and registry.
2. Product creation confirms first. Explicitly choose Continue to register Batch VC for the separate MetaMask registration. Rejection retries only registration, using its original ID and expiry. Existing batch details expose the recovery control. A known submitted transaction offers Retry loading, not another issuance.
3. For each order choose Approve and attach VC. A confirmed approval event and exact order/batch/party bindings attach the existing credential. No credential transaction follows automatically. When the request already names a Distributor warehouse source, the same Approve action then asks for the release signature; if that fails, the approval stands and **Release delivery to Distributor** retries it.
4. Arrange/dispatch delivery separately. Live registry, signature, expiry, issuer, batch/product state, permissions, stock and order checks remain required. Cancellation of one order never revokes the shared VC.

## Two different access paths

- Manufacturer to assigned Distributor: Manage shared fields grants this order's current carrier selected claims. Mandatory quantity/unit remain selected; signed total batch quantity and ordered quantity are shown separately. A grant includes deployment, order, credential ID/hash and confirmed carrier assignment. Carrier replacement, revocation, expiry and the 30-day post-delivery window are rechecked. Only selected fields are returned; no full SD-JWT/private documents.
- Retailer to requester: Evidence Exchange requests named fields for a purpose/audience/deadline. The Retailer signs a distinct order-authorized batch presentation, not a false issuer-holder presentation. It contains request-limited disclosures and mandatory proof bindings. Order-specific challenge, current approved attachment, wallet, deployment, signature and lifecycle are revalidated. Preview/technical verification do not accept evidence or confirm receipt.

Full disclosure bundles remain encrypted on the backend. A normal order detail returns a permitted business summary. Request signing material includes only requested disclosures. Revoking access cannot erase content already downloaded.

## Company Role VC attachment and VP requests (Ingredient and Product)

Attaching is optional, stores only a reference and discloses nothing. A VP can be requested only for a credential attached (or, for batch credentials, associated) in that context, by another company taking part in it.

- Order: buyer and seller attach on the order. The order contract rejects other wallets, so a Distributor attaches on the custody position it delivers from and that reference shows on the order.
- Shipment: order, position and custody-offer references carry in; nothing is copied or attached again.
- Limits: without a custody position (product orders, or direct Distributor assignment) the Distributor can attach only through a custody offer or, as sender or recipient, on the shipment. A Manufacturer follows the shipment of its own order sent from Distributor stock (read and VP requests only; no dispatch or receipt actions). Later resales of the batch stay hidden from it.

## Enforcement and limitations

CredentialRegistry enforces its own registration permissions and lifecycle. Order/delivery contracts enforce their own stage, role, inventory and location rules. SD-JWT validity and required Product Batch VC checks are application gates; direct contract callers can bypass those API-only evidence requirements. No contract modification is included.

Old saved buyer-bound per-order credentials are historical read-only evidence with the original verifier. Older batches without the new anchored signed bindings require an approved upgrade; no per-order issuance fallback is used for new orders. No historical records are changed.

Confirmed batch anchors and shared encrypted content permit recovery without a copied product creation journal. Original issuer material remains necessary to issue new evidence or recover an unsubmitted draft. Distributor grants still use existing API-local JSON storage and are not automatically shared by independent API directories. Same-Distributor reassignment before confirmed assignment events advance retains the documented timing limitation; explicitly revoke access first when necessary. RPC, issuer-resolution or content outages remain errors rather than empty success.

See [runtime and migration boundaries](BATCH_CREDENTIAL_MIGRATION_PLAN.md) for the implemented two-order demonstration and testing limits. Use one shared deployed backend for the grant demonstration. Physical device/browser tests and live writes were not performed during implementation.
