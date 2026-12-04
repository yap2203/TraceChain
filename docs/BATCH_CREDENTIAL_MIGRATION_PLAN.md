# Reusable batch credentials: implemented runtime and upgrade boundaries

New issuance is enabled in the application. This is not a migration of existing records or a deployed-system verification.

## Creation and authoritative references

- Supplier issuance uses Ingredient Batch SD-JWT v2 (urn:tracechain:credential:ingredient-batch:sd-jwt:v2). It preserves the existing ingredient claim/disclosure structure and signs ecosystem, chain, both registries and issuer-custodied batch binding. The existing credential-registration then ingredient-registration transactions remain explicit.
- Manufacturer product creation prepares one Product Batch SD-JWT v1 (urn:tracechain:credential:product-batch:sd-jwt:v1). Its ID/hash/encrypted CID/credential-registry reference is inside canonical encrypted product metadata anchored by ProductRegistry metadataHash/publicCid. Total batch quantity and ingredient links are signed; buyer/order quantity is not.
- Product creation and register Batch VC are separate transactions. The second action reuses the prepared ID, signature and original expiry. Batch details provide recovery; confirmed records are resolved from chain/content references without a copied creation journal. Unsubmitted drafts still require their original managed issuer identity and existing recovery journal.
- Protected read-only status and unsigned registration preparation use /api/product-batch-credentials/:batchId and /:batchId/prepare. Only the owning active Manufacturer may use them. The backend never signs Ethereum transactions.

## Orders, lifecycle and dispatch

Approval validates the current registered batch evidence. A confirmed RequestDecided approval event, exact requested batch, order parties and deployment establish the attachment. Two approved orders reference the same ID; approval does not register another credential or release delivery. Until the approval event is confirmed/indexed, the attachment is updating, not ready for delivery.

Cancellation closes the order and its access; it never revokes the shared batch credential. Expiry, suspension, revocation, issuer authorization and ingredient/product state remain live checks. Recorded dispatch/receipt is not undone when evidence expires. Product delivery stage is considered when evaluating an expired request, so historical received orders do not become undispatched orders.

New order creation, approval, delivery arrangement and dispatch/transfer preparation use model-aware evidence checks. Retrieval, decryption, integrity or RPC errors fail closed. Direct contract callers remain outside API-only SD-JWT gates: contracts enforce their own roles, quantities, lifecycle and transitions but do not verify the SD-JWT or require the new Product Batch VC at every dispatch entry point. Changing that requires separate contract approval and deployment.

## Sharing and selective evidence

Manufacturer grants remain order-scoped: chain, Orders contract, credential ID/hash, current carrier, confirmed assignment marker, fields, revocation and access window. A grant for order A never authorizes order B. Distributor responses contain selected fields only; signed total batch quantity is labelled separately from ordered quantity. They contain no reusable credential/disclosure bundle or private documents. Grants still use the existing API JSON repository; they are not automatically replicated across independent API directories.

Retailer presentations use a distinct tracechain:order-authorized-batch-evidence:v1 envelope. A request-limited issuer-signed batch disclosure is combined with the Retailer's wallet proof and authoritative order authorization. The Retailer is not falsely treated as the issuer-bound credential holder. Challenge includes the order ID; audience, request, purpose, expiry, deployment, presenter, batch, signature, current registry validity and selected fields are checked. Unrequested disclosures are rejected. Supplier ingredient evidence retains its source-owner selective disclosure flow with the new signed deployment bindings. Legacy buyer-bound verifiers are unchanged.

## Historical records and explicit limits

Existing saved per-order credentials remain read-only under their original verifier and access rules. The new anchor takes precedence over a stale local legacy journal. New-model issuance does not fall back to per-order credentials. Old Ingredient credentials without signed ecosystem/deployment binding and products without a Batch VC require a separately approved upgrade policy. IngredientRegistry has no credential-ID replacement method; no records are migrated or relabelled here.

Existing same-Distributor decline/reassignment timing remains limited by confirmed assignment events. Revoke the old grant first if immediate withdrawal matters. Per-process serialization is not a multi-instance database lock. API authorization and encrypted content access still require matching deployment, encryption configuration and reachable issuer public DID resolution. Verification can work without issuer private keys; new issuance cannot.

## Verification and operator demonstration

Automated runtime tests use real SSI cryptography with mocked chain/content reads and temporary isolated repositories. They cover one batch/one signed VC/two approvals, cancellation isolation, registration retry/recovery, current lifecycle checks, confirmed attachment indexing, scoped grants and request-limited presentations. An isolated-API recovery test supplies public DID resolution through a test fixture; it is not a live cross-device or deployed-contract test.

After normal operator-controlled deployment of this application build, create a new batch, complete its required registration, and record the credential ID. Create two orders for that exact batch. Approve each using Approve and attach VC; each order must show that same ID and no credential-registration wallet request. Delivery remains a separate action. Cancel one eligible order through its normal action and verify the other still shows current valid batch evidence. No live transactions were submitted during implementation.
