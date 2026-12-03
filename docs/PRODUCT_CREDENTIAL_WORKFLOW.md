# Product evidence for Retailer orders

A Product VC is Manufacturer-signed evidence about a product for one approved Retailer order.
It binds the issuer, holder wallet, order, product batch and ecosystem to signed product details,
quantity/unit, production/expiry dates and any recorded optional quality claims. The existing Veramo
service signs with the Manufacturer's managed issuer DID; the Manufacturer's MetaMask transaction
registers the credential hash and reference. This is separate from company identity evidence.

Registration is not verification, stock transfer or physical receipt. Quality/test information is
Manufacturer-provided; a valid signature does not establish independent laboratory certification.

## Enforcement

| Check                                                                                          | API                                                                                             | Contracts                                                                                                      |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Active session, issuer/holder ownership and role permissions                                   | Verified on protected operations                                                                | Transaction sender/role and registration permissions checked independently                                     |
| Approval, stock, locations, product transferability and delivery stage                         | Validated before preparing unsigned calldata                                                    | Existing order, ProductDelivery, inventory and product rules enforce their respective state transitions        |
| VC registration, lifecycle and issuer/subject/type/hash                                        | Live registry reads, matched to the saved credential and current order                          | CredentialRegistry enforces its registration and lifecycle rules                                               |
| SD-JWT signature, issuer DID, holder, ecosystem, order/batch, expiry and stored-copy integrity | Checked on evidence reads and Product VC dispatch gate                                          | Solidity does not verify the SD-JWT                                                                            |
| Required Product VC before ProductDelivery dispatch                                            | API gate, on supported deployments; failure refuses preparation                                 | ProductDelivery has no per-order Product VC requirement: direct-contract callers can bypass this API-only gate |
| Retailer disclosure challenge, audience, purpose, deadline and requested fields                | Verified before publishing/accepting evidence                                                   | CompanyProofRegistry records its request/response/decision bindings; it does not verify SD-JWT cryptography    |
| Manufacturer grant to current assigned Distributor                                             | Checked on each protected read, including assignment marker, role, revocation and access window | Off-chain grant is not enforced by Solidity                                                                    |

The existing capability probe checks `CredentialRegistry.productCredentialPolicy`. Verified older
registries retain their compatibility behavior; unsupported deployments do not acquire this API gate
by changing UI labels. RPC/configuration failures throw rather than silently selecting the old policy.
No deployed RPC/bytecode audit was performed for this change: source ABI, capability code and local
fixtures were inspected. Confirm the selected deployment before claiming live enforcement.

## Two separate sharing paths

- **Manufacturer → assigned Distributor:** the Manufacturer chooses delivery evidence fields in
  Carrier access. Order/product/issuer/holder bindings and quantity/unit identify the evidence and
  cannot be removed. Only granted fields are returned; the carrier does not receive an SD-JWT.
  Access requires the current confirmed carrier assignment and lasts at most 30 days after delivery.
  Credential expiry/invalidity is shown separately from permission to view the access summary.
- **Retailer → requester:** a request names required/optional fields, purpose, audience and expiry.
  The Retailer chooses optional disclosures and explicitly signs the request-bound presentation.
  The signing material contains the request's fields only, plus mandatory cryptographic bindings;
  unrequested disclosures stay off the browser. A request for every field deliberately requests
  every optional disclosure; it does not authorize sending unrelated credentials or documents.
  The requester sees only actually disclosed fields. Verification and evidence acceptance remain
  separate from order approval and delivery receipt.

Normal Product VC detail responses contain decoded permitted claims, never reusable full credentials.
Both the Manufacturer and Retailer may inspect their order's signed evidence. Distributor responses
contain only the Manufacturer-granted claims. Raw signed credentials stay in encrypted backend storage;
request-scoped partial signing material is used only for the holder's existing presentation flow.
No new credential download/export is added. Access expiry/revocation cannot erase downloaded information.

## Registration and recovery

After approval confirms, use **Register Product Credential** as an explicit next action. It requires
a separate MetaMask registration transaction; approval is not repeated. Preparation reuses the saved
credential ID and original expiry. A replacement is a distinct, existing revocation workflow, subject
to administrator restrictions; it is not a routine retry.

A mined registration awaiting API visibility shows an updating message and blocks another signature.
Bounded, deduplicated read-only retries reuse the location/order reconciliation helper (eight attempts,
90-second overall deadline, 10-second read deadline). A timeout offers Refresh status, never an automatic
new registration. Reload recovery relies on the existing saved issuance record and fresh registry reads.
Wallet/session scope separates in-memory confirmation markers; no new business source of truth is added.

## Remaining limits

- Issuance and access-grant journals use the existing API data directory. Preserve it across API
  restarts. Independent empty API directories do not automatically recover these journals/grants.
  Per-process JSON serialization is not a multi-instance transaction lock.
- Declining and reselecting the **same** Distributor before confirmed events update the assignment
  marker can temporarily retain its previous access. Explicitly revoke the old grant first when
  immediate withdrawal matters, then wait for assignment confirmation before sharing again.
- Product lifecycle and credential verification remain separate: a recalled product can have a
  cryptographically valid credential, but dispatch is refused. Expired/revoked evidence must not be
  presented as currently verified. RPC/issuer/storage outages are unavailable, not invalid evidence.

## Deployed demonstration (operator actions)

1. Use the same deployment and persistent API with Manufacturer, assigned Distributor and Retailer
   sessions. Open an approved product order; check issuer/holder names and registration state.
2. Manufacturer: approve if required, then separately choose Register Product Credential and confirm
   MetaMask. Check that the ID/expiry stay unchanged when resuming an interrupted registration.
3. Retailer: open the order and inspect signed details, validity and verification checks. Do not mark
   receipt merely because this evidence is registered or verified.
4. Manufacturer: after the existing carrier assignment, share quantity/unit and one optional field.
   Distributor: check that only these fields appear. Revoke access and refresh the carrier view to
   observe refusal; prior downloads remain outside revocation's control.
5. Requester: request selected Product VC fields through Evidence Exchange. Retailer: inspect recipient,
   purpose, expiry and selected fields, then sign/share explicitly. Requester: preview verification and
   disclosures before accepting or rejecting. Unselected fields must remain absent.
6. Use a permitted test order to observe rejection of missing/expired/revoked evidence at API dispatch
   preparation. Do not change real lifecycle records just for this demonstration without approval.

No live transaction or deployed-system demonstration was executed by this implementation.
