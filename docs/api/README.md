# TraceChain API

## Request reconciliation

`GET /api/orders/confirmed/:orderId?transactionHash=<txHash>` is an authenticated, read-only exact
request lookup. It uses the existing confirmed `OrderRequested` index with the indexed request ID,
optionally matches its transaction hash, and reads the authoritative order and participant state.
It returns `{ actor, chainId, ordersAddress, order }` with the existing permitted summary fields only.
It does not create, approve, reserve or dispatch anything. Missing/not-yet-confirmed/inaccessible
records return `409 ORDER_INDEX_PENDING` without disclosing another company's record. Existing
authorization failures remain denied and RPC failures remain `503`, never successful empty results.

The shared Orders UI uses deduplicated post-write retries (eight attempts, up to 90 seconds overall,
10 seconds per HTTP attempt), then one refresh of the selected list/detail view. Cache invalidation
also refreshes operational and navigation summaries without using display caches for authorization.
Order and location reconciliation share this bounded retry helper; confirmation depth is unchanged.

## Company location reconciliation

`GET /api/orders/profile/locations/:location?transactionHash=<locationTx>&warehouseTransaction=<warehouseTx>`
is a read-only post-registration lookup. Provide the applicable transaction hash(es); at least one
is required. It returns `{ wallet, chainId, contractAddress, location }` only after the exact owned
location's confirmed event and metadata checks succeed. When a warehouse transaction is supplied,
its confirmed event and live warehouse ownership must match too. It never registers or modifies anything.

`409 LOCATION_INDEX_PENDING` means the existing confirmation/index policy has not exposed that record
yet. RPC/decryption/integrity errors remain errors. The shared profile uses bounded retries after this
specific write and merges the verified location without waiting for unrelated profile data. A timeout
offers Retry loading, never an automatic registration retry. Confirmation depth is unchanged.

Profile responses also include public `chainId` and `contractAddress` for deployment-bound recovery.

## Administrator application status and organisation profile

- `GET /api/ssi/company-role/applications/:applicationId/status`: current System Admin only.
  Returns `{ state, expirationDate? }`. States are `NOT_APPROVED`, `REGISTRATION_PENDING`,
  `ACTIVE` and `INACTIVE`. Registration pending requires an approved application, an absent registry
  entry and the original bound issuance record. Registry/content failures return a safe 503, never
  an incomplete status. The exact saved expiry is returned for retries. Completed issuance can be
  recognised without a local journal by verifying its encrypted credential and application binding.
- `GET /api/orders/organisation`: returns `{ actorWallet, branding: { companyName, logoPath?, role } }`.
- `PUT /api/orders/organisation`: accepts `{ displayName, logo? }`; logo uses the existing catalogue
  image fields `{ fileName, mimeType, data }` (PNG/JPEG/WebP, up to 2 MB, validated bytes).
  Omit `logo` to preserve it, or send `null` to remove it. Unknown identity/permission fields are rejected.
- `GET /api/orders/organisation/logo`: authenticated administrator-only image, with no-store headers.

Organisation reads/writes verify the active authorized session and deployed administrator wallet.
The profile is encrypted using the existing workflow repository and bound to owner/deployment.
It needs persistent API data/backups; no new on-chain pointer or cross-device recovery is claimed.
Display-name/logo changes do not change credentials, authority DID, ecosystem ID or permissions.
No wallet transaction is needed for this presentation profile.

## Product Credentials

`orderId` is a 32-byte hex product order. POST requests take no body. Callers other than the order's
buyer and seller receive 404. Errors use `{ "error": { "code", "message" } }`.

`POST /api/product-credentials/:orderId/prepare` (Manufacturer) is safe to retry. It returns
`{ state: "REGISTRATION_REQUIRED", credentialId, transaction: { chainId, to, data, value } }`, or
`{ state: "REGISTERED" | "SUSPENDED" | "REVOKED", credentialId }`. After the wallet transaction is mined, call this
or the GET to confirm.

`GET /api/product-credentials/:orderId` returns
`{ orderId, supported, status, credentialId?, orderDead, revocationRequired, verification, credential? }`.
`status` is `NOT_ISSUED`, `PENDING`, `REGISTERED`, `SUSPENDED` or `REVOKED`. `verification` is `null` until
registered, otherwise `{ verified, checks: { hashMatches, credentialValid, signedClaimsValid,
orderActive } }`. `credential: { claims }` is returned to the order's Manufacturer and Retailer;
the display response never includes an SD-JWT. `validUntil` and `expired` describe validity separately
from registration. See [Product evidence workflow](../PRODUCT_CREDENTIAL_WORKFLOW.md) for API versus
contract enforcement, access grants and compatibility limits.

`POST /api/product-credentials/:orderId/revoke/prepare` (Manufacturer) returns
`{ state: "REVOCATION_REQUIRED", credentialId, transaction }` or `{ state: "REVOKED", credentialId }`.

| Status  | Codes                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400     | `INVALID_REQUEST`                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 401/403 | `AUTHORIZATION_REQUIRED`, `MANUFACTURER_REQUIRED`, `PRODUCT_CREDENTIAL_PERMISSION_REQUIRED` and session errors                                                                                                                                                                                                                                                                                                                          |
| 404     | `PRODUCT_CREDENTIAL_NOT_FOUND`                                                                                                                                                                                                                                                                                                                                                                                                          |
| 409     | `PRODUCT_CREDENTIAL_UPGRADE_REQUIRED`, `ORDER_NOT_APPROVED`, `ORDER_DEAD`, `BUYER_NOT_ACTIVE`, `PRODUCT_EXPIRED`, `PRODUCT_CREDENTIAL_CONFLICT`, `CREDENTIAL_ID_CONFLICT`, `PRODUCT_CREDENTIAL_TRANSACTION_REJECTED`, `PRODUCT_METADATA_INCOMPLETE`, `PRODUCT_NOT_TRANSFERABLE`, `ORDER_STILL_ACTIVE`, `PRODUCT_CREDENTIAL_NOT_REGISTERED`, `PRODUCT_CREDENTIAL_REVOKED_BY_ADMINISTRATOR`, `PRODUCT_CREDENTIAL_ADMINISTRATOR_SUSPENDED` |
| 503     | `ECOSYSTEM_NOT_CONFIGURED`, `PRODUCT_METADATA_UNAVAILABLE`, `ENCRYPTED_STORAGE_UNAVAILABLE`, `ISSUER_SERVICE_UNAVAILABLE`, `PRODUCT_CREDENTIAL_UNREADABLE`, `PRODUCT_CREDENTIAL_UNAVAILABLE`                                                                                                                                                                                                                                            |

`GET /api/orders` rows (list, detail and workspace) carry `productCredential: { status }` for the
buyer and seller once a local record exists. It is the last observed state, not a verification.
`product-order-dispatch` returns 409 `PRODUCT_CREDENTIAL_REQUIRED` until registration and while the
credential is suspended or invalid. On suites with Product Credentials, `POST /api/orders/prepare`
also refuses a product `request` without `requestOnly` (409 `PRODUCT_REQUEST_ONLY_REQUIRED`) and the
older product-order `dispatch` (409 `PRODUCT_ORDER_DISPATCH_UNSUPPORTED`).

The detail response also has `productStatus` (`ACTIVE`, `SUSPENDED`, `RECALLED`, `NONE`) and
`productTransferable`, which are not part of `verification.verified`. Credential `status` may also be
`SUSPENDED`; a suspended credential is not reissued.

If the registered credential is `REVOKED` and the order is not dead, `prepare` signs a replacement with
a new `credentialId` (response `REGISTRATION_REQUIRED`); dispatch stays blocked until it registers. The
detail response then has `replacementAvailable: true` (offer "Issue replacement"; `prepare` still
enforces every precondition). A dead order stays `REVOKED`.

A credential the administrator revoked is never replaced: `prepare` returns 409
`PRODUCT_CREDENTIAL_REVOKED_BY_ADMINISTRATOR` and `replacementAvailable` is false. A credential the
administrator suspended can only be revoked by the administrator: `revoke/prepare` returns 409
`PRODUCT_CREDENTIAL_ADMINISTRATOR_SUSPENDED` and `revocationRequired` is false.

### Presenting Product Credential fields

Uses the unchanged `CompanyProofRegistry`. Base path `/api/product-credentials/presentation-requests`;
session and origin rules as above. Any active company may ask an active Retailer.

| Method and path            | Caller    | Body and result                                                                                                                                                                                         |
| -------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /`                   | Requester | `{ retailerWallet, productBatchId, requiredClaims, optionalClaims, purpose?, expiresAt? }` returns `{ requestId, expiresAt, transaction }`. Deadline in Unix seconds, default 24 hours, at most 7 days. |
| `GET /:requestId`          | Both      | `{ requestId, status, productBatchId, retailerWallet, requesterWallet, purpose, requiredClaims, optionalClaims, expiresAt }`                                                                            |
| `GET /:requestId/material` | Retailer  | The same plus `credentials: [{ orderId, credentialId, sdJwt, claims, walletContext }]`                                                                                                                  |
| `POST /:requestId/present` | Retailer  | `{ presentation }` (EIP-712 wallet presentation, 64 KB limit) returns `{ state: "TRANSACTION_REQUIRED", transaction }` or `{ state: "COMPLETE" }`                                                       |
| `POST /:requestId/verify`  | Requester | Status fields, `verified`, `checks`, `productStatus`, `productTransferable`, and `claims` and the accept `transaction` only when verified                                                               |
| `POST /:requestId/decline` | Retailer  | `{ transaction }`                                                                                                                                                                                       |
| `POST /:requestId/reject`  | Requester | `{ reason }` returns `{ transaction }`                                                                                                                                                                  |

`status` is `REQUESTED`, `PRESENTED`, `VERIFIED` (accepted), `DECLINED`, `REJECTED` or `EXPIRED`.
`checks` has `signedClaimsValid`, `credentialCurrent`, `matchesRegisteredCopy`, `credentialValid` and
`orderActive` and `disclosureMatchesRequest`. The create body limit is 4 KB. Selectable fields are the Product Credential's selectively disclosed claims.

Errors: 400 `INVALID_REQUEST`, `PRESENTATION_DEADLINE_INVALID`; 403 `AUTHORIZATION_REQUIRED`; 404
`PRESENTATION_REQUEST_NOT_FOUND`; 409 `PRODUCT_CREDENTIAL_UPGRADE_REQUIRED`, `PRESENTER_NOT_RETAILER`,
`PRESENTATION_REQUEST_ANSWERED`, `PRESENTATION_REQUEST_EXPIRED`, `PRESENTATION_NOT_RECEIVED`,
`PRODUCT_PRESENTATION_INVALID`, `PRODUCT_CREDENTIAL_SUPERSEDED`, `PRODUCT_CREDENTIAL_NOT_VALID`,
`REQUIRED_CLAIM_MISSING`, `UNREQUESTED_CLAIM_DISCLOSED`; 413 for an oversized body; 503
`COMPANY_PROOF_REGISTRY_REQUIRED`, `PRESENTATION_CONTENT_UNAVAILABLE`, `PRODUCT_CREDENTIAL_UNAVAILABLE`.

`GET /api/orders/information-requests` also returns rows with `context: "product"` (with
`productBatchId`) and `context: "unavailable"` (status `UNAVAILABLE`) for shared requests that could not
be read, plus `unavailableCount`. A request whose content
could not be fetched yet (storage busy, limited, unreachable or timed out) is instead
`context: "retry"`, `status: "RETRYABLE"`, counted in `retryableCount`. Loading shared requests has a 15-second
overall limit; anything not fetched by then is also returned as `retry`.

The credential detail response has `replacementBlockedReason`: `null`, `ADMINISTRATOR_REVOKED`,
`ORDER_DEAD`, `ORDER_NOT_APPROVED`, `PRODUCT_NOT_TRANSFERABLE` or `UNAVAILABLE`. A revoked credential's
claims are not returned to anyone. `verify` returns no claims after a rejection or after the
request's `expiresAt`, even for an accepted request; it still returns the status, `verified` and
`checks`.
`material` lists records it could not read or check in `skippedCredentials: [{ orderId, credentialId }]`.
Its `sdJwt` and decoded claims contain only the request's required/optional disclosures and mandatory
bindings, after stored-hash and issuer validation. The requester never receives this holder signing
material. Distributor `/shared` responses contain `{ credential: { claims } }` without an SD-JWT,
with `validUntil`, `expired`, `productStatus` and `productTransferable` reported separately.
Presentation endpoints can also return 503 `ECOSYSTEM_NOT_CONFIGURED`.

Product creation accepts an optional `quality: { status, tests }` (at most 10 tests, each with `id`
UUID, `laboratoryName`, `reportNumber`, `testDate`, `sampleReference`, `testedBatchReference`,
`results`; no documents; the serialized object at most 24,000 UTF-8 bytes). It leaves the API only inside the Product Credential.

## Per-order Ingredient Credentials

The Supplier (order seller) issues one SD-JWT (`urn:tracechain:credential:ingredient-order:sd-jwt:v1`)
to the Manufacturer (order buyer) for each approved ingredient order. The batch Ingredient Credential
is unchanged. There is no presentation to third parties. Requests take no body (any field is 400).

`POST /api/ingredient-credentials/:orderId/prepare` (Supplier) is retry-safe. Call it only after the
approval transaction is confirmed. It returns `{ state: "REGISTRATION_REQUIRED", credentialId,
transaction: { chainId, to, data, value } }`, or `{ state: "REGISTERED" | "SUSPENDED" | "REVOKED",
credentialId }`.

On suites without Product Credentials the detail response has `supported: false` and omits the batch fields (`productStatus`, `productTransferable`, `ingredientSourceValid`).

`GET /api/ingredient-credentials/:orderId` (seller or buyer) returns `{ orderId, supported, status,
credentialId?, orderDead, revocationRequired, ingredientSourceValid, replacementAvailable,
replacementBlockedReason, verification, credential? }`. `status` is `NOT_ISSUED`, `PENDING`,
`REGISTERED`, `SUSPENDED` or `REVOKED`. `verification` is `null` or `{ verified, checks: {
hashMatches, credentialValid, signedClaimsValid, orderActive } }`. `credential` is `{ sdJwt, claims }`
and goes to the Manufacturer only, never when revoked. `replacementBlockedReason` is `null`,
`ADMINISTRATOR_REVOKED`, `ORDER_DEAD`, `ORDER_NOT_APPROVED`, `INGREDIENT_NOT_USABLE` or `UNAVAILABLE`.

`POST /api/ingredient-credentials/:orderId/revoke/prepare` (Supplier) returns
`{ state: "REVOCATION_REQUIRED", credentialId, transaction }` or `{ state: "REVOKED", credentialId }`.

Claims: only `credentialId` and `ecosystemId` are always visible, with `iss`, `vct`, `cnf`, `iat`,
`exp`. Selectively disclosable: `orderId`, `batchId`, `supplierWallet` (full verification here still
requires all three and matches them to the chain), `batchCredentialId`, `batchReference`,
`ingredientName`, `category?`, `manufacturerWallet`, `allocatedQuantity`, `unit`, `origin`,
`productionDate`, `expiryDate`, `certificationEntries?` (without documents),
`certificationDetails?`, `quality?`.

Errors use `{ error: { code, message } }`: 403 `AUTHORIZATION_REQUIRED`, `SUPPLIER_REQUIRED`,
`INGREDIENT_CREDENTIAL_PERMISSION_REQUIRED`; 404 `INGREDIENT_CREDENTIAL_NOT_FOUND`; 409
`INGREDIENT_CREDENTIAL_UPGRADE_REQUIRED`, `ORDER_NOT_APPROVED`, `ORDER_DEAD`, `BUYER_NOT_ACTIVE`,
`INGREDIENT_NOT_USABLE`, `INGREDIENT_EXPIRED`, `INGREDIENT_METADATA_INCOMPLETE`,
`INGREDIENT_CREDENTIAL_CONFLICT`, `CREDENTIAL_ID_CONFLICT`, `ORDER_STILL_ACTIVE`,
`INGREDIENT_CREDENTIAL_NOT_REGISTERED`, `INGREDIENT_CREDENTIAL_REVOKED_BY_ADMINISTRATOR`,
`INGREDIENT_CREDENTIAL_ADMINISTRATOR_SUSPENDED`, `INGREDIENT_CREDENTIAL_TRANSACTION_REJECTED`; 503
`INGREDIENT_METADATA_UNAVAILABLE` (retry), `ECOSYSTEM_NOT_CONFIGURED`,
`ENCRYPTED_STORAGE_UNAVAILABLE`, `ISSUER_SERVICE_UNAVAILABLE`, `INGREDIENT_CREDENTIAL_UNREADABLE`,
`INGREDIENT_CREDENTIAL_UNAVAILABLE`.

Only on suites reporting `productCredentialPolicy()`: `delivery-pickup`,
`approved-receipt` without delivery (`POST /api/orders/prepare`) and `order-dispatch`
(`POST /api/orders/logistics/prepare`) return 409 `INGREDIENT_CREDENTIAL_REQUIRED` until a valid
credential is registered, and an ingredient `request` that is neither request-only nor a custody
stock order returns 409 `INGREDIENT_REQUEST_ONLY_REQUIRED`. Older suites are unchanged. Order lists
add `ingredientCredential: { status }` for the buyer and seller once a record exists.

## Retailer product-order delivery

`GET /api/orders` reports `productDeliverySupported`, participant-scoped `productDelivery` and
`productDeliveryQr` records. The gateway discovers the ProductDelivery child from CustodyTransfer.
Assigned direct carriers are included in the operational shipment projection. Buyer/seller private
notes are not exposed to carriers. Manufacturer custody projections contain only its own products.

`POST /api/orders/logistics/prepare` accepts these unsigned-transaction actions:

| Action                   | Fields besides operationId/orderId                                     | Authorized actor                                                      |
| ------------------------ | ---------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `product-order-select`   | mode 1/2, distributor, fromLocation, toLocation                        | Original Manufacturer                                                 |
| `product-order-respond`  | accept                                                                 | Assigned direct Distributor                                           |
| `product-order-dispatch` | vehicle, occurredAt, expectedAt; qrPayload mandatory for direct pickup | Assigned Distributor                                                  |
| `product-order-close`    | none                                                                   | Manufacturer before dispatch; actual participants for expired cleanup |

Existing product shipment receipt preparation remains recipient-only, uses the final shipment QR
and completes the coordinator through CustodyTransfer. Existing delivery company-proof endpoints
resolve either ingredient or product coordinators from the exact context; they do not assume that
all seller credentials are Supplier credentials. Requested Manufacturer proof is verified separately
and its on-chain attestation gates pickup/dispatch. No new login prerequisite is added.

## Supplier-selected ingredient fulfilment

Normal ingredient `request` preparation no longer requires `positionId`. The Manufacturer supplies
its own receiving `location`; the Supplier approves/rejects and then chooses delivery. Explicit old
`positionId` requests still prepare `placeCustodyOrder`. Supported ingredient delivery preparation
uses `requestIngredientDelivery` even with `requestOnly: true`, preserving the delivery-required flag.

`GET /api/orders` includes `fulfilmentSupported`, true only for child policy 2. Supplier selects
custody through `POST /api/orders/logistics/prepare` with `action: "arrange-from-custody"`,
`operationId`, `orderId`, `positionId` and `receivingLocation`. Preflight verifies ownership,
approval/selection state, exact batch, sufficient live availability and the buyer's location. It
returns unsigned `arrangeFromCustody` calldata; MetaMask confirmation is required. Existing
`delivery-assign` / `delivery-respond` / `delivery-pickup` actions remain the direct path.

Actual direct carrier participants receive `deliveryReceivingLocation`, validated against the
buyer's registered locations and sourced from the hashed encrypted request metadata. They do not
receive buyer/seller private notes. Direct receiving location is recorded by the existing on-chain
receipt action; this metadata projection is not described as an earlier on-chain location field.

## Custody ownership and company proof inbox

`GET /api/orders` now scopes `logistics.positions` to the authenticated Distributor's inventory,
or the authenticated Supplier's own supplied batches (existing authorized Admin reads are preserved).
Unrelated Distributor positions are removed from catalogue/storage projections as well. Manufacturer
ordering gets only necessary public availability fields, not total/reserved warehouse inventory.
`logistics.productStock` remains scoped to the authenticated wallet; its available physical quantity
excludes the separately reported reserved/in-transit ledger balance.

`GET /api/orders/information-requests` lists Company Role proof workflows only for their exact
presenter/verifier participants, after current session/deployment authorization. It returns context,
reference, direction, company, purpose, deadline and status; no credential/presentation payload,
decryption key or challenge secret is returned. Existing proof services validate current bindings;
historical unavailable requests cannot be used to grant access. No additional database is introduced.

## Warehouse-first shipments

`IngredientDelivery.reviewPolicy() = 1` adds `arrange-delivery` (Supplier, approved order),
`warehouse-decision` (intended Distributor, accept/reject) and `shipment-return` (original Supplier,
exact label and physical return) actions to `/api/orders/logistics/prepare`. State includes
`shipmentReviewSupported`, custody decisions, shipment-bound Supplier proof records and the Supplier's
arranged-order flag. Existing delivery identity endpoints now also resolve first-leg custody shipment
references; identity binding checks use the actual sender and recipient. No plaintext credentials or
private keys are added to shipment responses. On-chain guards remain authoritative for all writes.

`POST /api/orders/logistics/prepare` prepares explicit MetaMask transactions for warehouse publication,
Supplier stock dispatch, approved-order Distributor dispatch, product road dispatch and exact-QR receipt.
`GET /api/orders` exposes received custody positions, immediate reservations, registered warehouses,
participant-scoped shipment records and product balances per location. Modern ingredient requests
require `positionId`, the original `batchId`, canonical unit and the buyer's registered receiving location;
the contract reserves stock atomically at placement. Pending custodians cannot read private order notes.

The old assignment endpoints below remain for legacy compatibility; new custody orders use Shipments.

## Ingredient delivery

`GET /api/orders` includes current ingredient delivery stages, deadlines, quantities, participant names,
an order-bound printable QR locator and public configured chain/Orders address. Only the Supplier,
Manufacturer, assigned Distributor and Admin can read an order; Distributor responses omit private
order notes and decision reasons. Supplier responses include active Distributor choices. Missing QR
configuration does not hide other order details.

`POST /api/orders/prepare` adds `delivery-assign` (Distributor wallet), `delivery-respond` (accept
boolean), `delivery-pickup` (actual time and scanned `qrPayload`) and `delivery-expire` (expired order).
Each action includes `orderId` and UUID `operationId`. Delivery-backed `approved-receipt` also requires
the matching `qrPayload` plus quantity, owned location and actual time. Preparation validates current
session/participant/state, configured origin/network/registry and pending-state contract simulation;
it returns unsigned calldata for explicit MetaMask confirmation. It never sends transactions itself.

`POST /api/orders/custody-offers/:offerId/prepare` still accepts an empty body. The first attempt
persists the physical handoff timestamp once in the encrypted offer; retries reuse it and the
existing operation/record. Product handoffs poll `latest` mined headers every three seconds, with a
30-second deadline and cancellation on client disconnect, then simulate `createRoadTransfer` with
the actual sender and an eligible mined block number. Session, offer/arrangement and evidence are
rechecked after waiting. Unsigned transactions carry `notBeforeTimestamp` and public ABI error
fragments (`simulationErrors`) so the wallet provider can repeat the time check and mined-state
simulation before signing. Other preparation paths retain their existing simulation behavior.
`BLOCKCHAIN_TIME_TIMEOUT` and `HANDOFF_CANCELLED` are controlled 409 responses where a response is
still possible; `HANDOFF_TIME_RECOVERY_REQUIRED` blocks legacy prepared offers whose original time
was never persisted. Restore that time from verified original calldata through an authorized operator
process, without substituting “now”. Other RPC and contract validation failures remain errors.

`POST /api/orders/:orderId/delivery/identity` reuses Company Role proof actions `request`, `material`,
`present`, `verify`, `decline`, `status`. Only the assigned Distributor can request/verify Supplier
proof; only that Supplier can retrieve/present its credential. Synthetic delivery-proof references
bind to the actual order and current assigned carrier, with independent challenge, purpose, claims,
expiry and encrypted on-chain response reference. Signature/source hash/holder/wallet/role/lifecycle checks
precede an unsigned verification attestation. Proof verification never confirms physical custody.

## DIDComm historical records

Authenticated, currently authorized companies can read historical records under `/api/didcomm`:

- `GET /directory` returns known messaging identities of currently authorized participants.
- `GET /mailbox` returns only envelopes involving the authenticated company's DID.

Nothing creates new messaging keys or messages. Stored envelopes remain encrypted.

The integrated production evidence flow also provides participant-scoped retrieval and separate
verification/decision operations:

- `GET /api/production-flow/evidence-requests/:requestId`
- `GET /api/production-flow/evidence-requests/:requestId/review`
- `POST /api/production-flow/evidence-requests/:requestId/verify`
- `POST /api/production-flow/evidence-requests/:requestId/accept/prepare`
- `POST /api/production-flow/evidence-requests/:requestId/close/prepare`

Private details are restricted to the exact Supplier and requesting Manufacturer or Retailer wallets
recorded for the request. Unrelated callers receive not found so the endpoint does not disclose that
a private record exists. New responses are signed by the Supplier in the browser; historical
backend-signed presentations remain verifiable.

The Express API defaults to `http://localhost:3000`. It accepts credentialed browser requests only from the configured `FRONTEND_URL` origin. All authentication responses set `Cache-Control: no-store`, and authentication request bodies are limited to 10 KB.

## Verified stakeholder directory

`GET /api/stakeholders` requires an authorized HttpOnly-cookie session and returns only active, currently registry-validated stakeholder display records:

```json
{
  "stakeholders": [
    {
      "companyName": "Swift Distribution Sdn. Bhd.",
      "role": "DISTRIBUTOR",
      "walletAddress": "0x...",
      "active": true
    }
  ]
}
```

Company registration numbers, raw credentials, encrypted payloads, private profile data, and keys are never returned by this endpoint. Wallet addresses remain the authoritative identifiers for authorization and transactions; company names are verified presentation data.

## Environment

Copy the repository-root `.env.example` to the repository-root `.env`. The API loads this file using a repository-relative absolute path, independent of the terminal working directory. Available API values are:

| Variable                         | Default example          | Purpose                                           |
| -------------------------------- | ------------------------ | ------------------------------------------------- |
| `PORT`                           | `3000`                   | HTTP port                                         |
| `FRONTEND_URL`                   | `http://localhost:5173`  | Exact CORS origin                                 |
| `NODE_ENV`                       | `development`            | Controls production cookie security               |
| `SIWE_DOMAIN`                    | `localhost:5173`         | Expected ERC-4361 domain                          |
| `SIWE_URI`                       | `http://localhost:5173`  | Expected ERC-4361 URI                             |
| `CHAIN_ID`                       | `31337`                  | Active contract and SIWE chain ID                 |
| `CHAIN_NAME`                     | `TraceChain Local`       | Browser-visible network name                      |
| `CHAIN_RPC_URL`                  | Placeholder URL          | Legacy/single-provider and browser chain URL      |
| `CHAIN_RPC_PRIMARY_URL`          | Optional backend URL     | Preferred ordinary-read endpoint                  |
| `CHAIN_RPC_SECONDARY_URL`        | Optional backend URL     | Ordinary-read failover                            |
| `CHAIN_RPC_EMERGENCY_URL`        | Optional backend URL     | Last ordinary-read failover                       |
| `CHAIN_LOG_RPC_URL`              | Optional backend URL     | Dedicated `eth_getLogs` endpoint                  |
| `CHAIN_LOG_FALLBACK_URL`         | Optional backend URL     | Explicit log failover                             |
| `CHAIN_EVENT_START_BLOCK`        | Empty                    | Suite deployment lower bound or auto-discovery    |
| `CHAIN_EVENT_CONFIRMATIONS`      | `2`                      | Confirmations before events enter the index       |
| `CHAIN_EVENT_PAGE_SIZE`          | `5000`                   | Blocks per incremental event query                |
| `CHAIN_EVENT_FALLBACK_PAGE_SIZE` | `10`                     | Blocks per fallback log query                     |
| `RPC_READ_CONCURRENCY`           | `8`                      | Concurrent RPC transport ceiling                  |
| `RPC_BULK_READ_CONCURRENCY`      | `6`                      | Bulk-log ceiling reserving normal capacity        |
| `RPC_BATCH_MAX_COUNT`            | `20`                     | Safe JSON-RPC read batch size                     |
| `RPC_BATCH_STALL_TIME_MS`        | `10`                     | Read-batch collection window                      |
| `RPC_MIN_REQUEST_INTERVAL_MS`    | `10`                     | Delay between transport starts                    |
| `RPC_READ_MAX_RETRIES`           | `2`                      | Idempotent read retry count                       |
| `RPC_RETRY_BASE_DELAY_MS`        | `1000`                   | Initial rate-limit backoff                        |
| `RPC_ENDPOINT_COOLDOWN_MS`       | `30000`                  | Open-circuit cooldown before one recovery probe   |
| `RPC_REQUEST_TIMEOUT_MS`         | `15000`                  | Per-transport request timeout                     |
| `OPERATIONAL_READ_CONCURRENCY`   | `8`                      | Dashboard record worker count                     |
| `CHAIN_CURRENCY_SYMBOL`          | `ETH`                    | Browser-visible native token symbol               |
| `STAKEHOLDER_REGISTRY_ADDRESS`   | Zero-address placeholder | Deployed stakeholder registry                     |
| `CREDENTIAL_REGISTRY_ADDRESS`    | Zero-address placeholder | Deployed credential registry                      |
| `INGREDIENT_REGISTRY_ADDRESS`    | Address placeholder      | Deployed ingredient registry                      |
| `EVIDENCE_REGISTRY_ADDRESS`      | Address placeholder      | Deployed evidence registry                        |
| `PRODUCT_REGISTRY_ADDRESS`       | Address placeholder      | Deployed product registry                         |
| `CUSTODY_TRANSFER_ADDRESS`       | Address placeholder      | Deployed custody-transfer contract                |
| `VITE_PUBLIC_APP_URL`            | `http://localhost:5173`  | Canonical public product and receipt-QR origin    |
| `AUTH_COOKIE_NAME`               | `tracechain_session`     | Session-cookie name                               |
| `AUTH_SESSION_TTL_SECONDS`       | `28800`                  | Session lifetime in seconds                       |
| `SEPOLIA_RPC_URL`                | Placeholder URL          | did:ethr Sepolia resolver/provider                |
| `VERAMO_KMS_SECRET_KEY`          | Migration only           | Legacy 32-byte key imported by `keystore:migrate` |
| `TRACECHAIN_AUTHORITY_DID_ALIAS` | `tracechain-authority`   | Authority DID lookup alias                        |
| `BOOTSTRAP_ADMIN_WALLET`         | Zero-address placeholder | Public Admin wallet address                       |
| `IPFS_PINNING_API_URL`           | Placeholder URL          | Encrypted credential pinning endpoint             |
| `IPFS_PINNING_TOKEN`             | Placeholder only         | Scoped server-side pinning token                  |
| `IPFS_ENCRYPTION_KEY`            | Migration only           | Legacy 32-byte key imported by `keystore:migrate` |

`FRONTEND_URL`, `SIWE_DOMAIN`, and `SIWE_URI` must match the frontend origin used in the browser.

The root template also contains `DEV_DISTRIBUTOR_WALLET` for the chain-31337 seed command. It is a
public unlocked Hardhat address consumed by the CLI, not an API runtime secret.

For deployed product and receipt labels, `VITE_PUBLIC_APP_URL` must be the externally reachable HTTPS
application origin. Its URL parameters never choose the API's RPC endpoint.

Normal API runtime obtains the IPFS and Veramo secrets from the uploaded administrator keystore, not
these two legacy environment variables. They remain documented only for the one-time existing-installation
migration. Blockchain RPC and registry configuration are required for direct login authorization,
although injected SIWE unit tests do not require a live chain. The API and frontend both use
`CHAIN_ID`; replace the RPC and registry placeholders with values from that same network. Never
provide or store the Admin wallet private key.

## Endpoints

### `GET /api/health`

Returns API availability:

```json
{ "status": "ok", "service": "tracechain-api" }
```

### Administrator keystore

All keystore responses use `Cache-Control: no-store`. Every route requires an authorized SIWE
session whose wallet equals the current administrator returned by the stakeholder registry.

- `GET /api/admin/keystore/status` returns `Locked`/`Unlocked`, `initializationAllowed` and the
  boolean `backupRequired`. It never returns key metadata.
- `POST /api/admin/keystore/unlock` accepts the encrypted JSON as a string plus its password.
- `POST /api/admin/keystore/initialize` creates an initial bundle only when no legacy key/workflow
  material or initialization marker exists. Its body requires matching `password` and
  `confirmPassword` fields.
- `POST /api/admin/keystore/export` re-encrypts the current in-memory bundle using the supplied new
  download password and confirmation, then returns `tracechain-admin-keystore.json` as an attachment.
- `POST /api/admin/keystore/lock` removes the current in-memory bundle. It returns
  `KEYSTORE_BACKUP_REQUIRED` when issuer key changes have not yet been exported.

Wrong passwords, invalid files and authenticated metadata/ciphertext changes all return the same
safe `INVALID_KEYSTORE` response. Five failed unlocks per Admin wallet in fifteen minutes are
rate-limited. Protected content/signing operations return HTTP 423 with `KEYSTORE_LOCKED` while the
API remains otherwise available.

### `POST /api/auth/nonce`

Accepts a valid Ethereum address:

```json
{ "address": "0x..." }
```

Returns a cryptographically random, address-bound nonce with a five-minute expiry:

```json
{ "nonce": "...", "expiresAt": "2026-10-29T08:05:00.000Z" }
```

### `POST /api/auth/verify`

Accepts a complete ERC-4361 message and wallet signature:

```json
{ "message": "...", "signature": "0x..." }
```

The API verifies the signature, recovered address, configured domain, URI and chain ID, nonce, issue time, and expiration. A successful request consumes the nonce, creates a server-side session, sets an HttpOnly cookie, and returns. With `NODE_ENV=production`, the cookie is Secure and SameSite=None to support cross-site frontend/API origins; local and test environments use SameSite=Lax.

EOA wallets are supported. ERC-1271 contract-wallet verification is not configured or claimed.

```json
{
  "authenticated": true,
  "address": "0x...",
  "credentialVerified": false,
  "authorizationStatus": "AUTHORIZED",
  "authorizationReady": true,
  "role": "SUPPLIER",
  "expiresAt": "...",
  "message": "Wallet verified and currently authorized by the configured registries."
}
```

The response may instead report `UNREGISTERED`, `APPLICATION_PENDING`, `ADDITIONAL_EVIDENCE_REQUIRED`, `APPLICATION_REJECTED`, `ACTIVATION_PENDING`, `SUSPENDED`, `REVOKED`, `EXPIRED`, `UNAUTHORIZED`, or `UNAVAILABLE`. `credentialVerified` and `locallyVerified` remain false because login does not verify an off-chain VC.

### `GET /api/auth/session`

Returns the authenticated response above for a valid cookie, or:

```json
{ "authenticated": false }
```

### `POST /api/auth/logout`

Deletes the server-side session, clears the cookie, and returns `204 No Content`.

### `POST /api/ssi/company-role/verify` (separate diagnostic capability)

Requires the HttpOnly SIWE session cookie and accepts a JSON credential only:

```json
{ "credential": { "...": "W3C Company Role Credential" } }
```

The request is limited to 256 KB and rejects extra fields such as a submitted wallet address. The wallet comes exclusively from the verified SIWE session. The service resolves the configured authority DID by alias and checks the JWT signature, trusted issuer, subject DID, wallet binding, shared role, issuance and expiration dates, and local status. It then checks the wallet, role, credential hash, stakeholder lifecycle, and effective credential status through the configured `StakeholderRegistry`.

A successful response contains safe metadata only: `verified`, `credentialId`, `role`, `expirationStatus`, `locallyVerified`, `onChainStatusChecked`, `authorizationReady`, `reasons`, and a safe session summary. It never returns the credential, JWT, credential hash, issuer DID, or subject DID. `authorizationReady` becomes true only when both cryptographic and blockchain checks succeed. An unavailable RPC or missing contract returns `BLOCKCHAIN_AUTHORIZATION_UNAVAILABLE` with HTTP 503.

### `POST /api/ssi/company-role/issue`

Requires a blockchain-authorized System Admin session whose wallet is also the deployed contract administrator. The request contains an application ID, the confirmed on-chain role, independently verified company registration number, company name, and expiration date. The backend issues and cryptographically verifies the VC, encrypts and pins its deterministic serialization, and persists a restart-safe workflow record before returning unsigned transactions. Stakeholder approval is confirmed first, followed by credential registration. A retry reuses the same credential and CID and returns only unfinished transactions. The plaintext credential is returned for holder delivery but is never written to Ethereum.

### `POST /api/ingredient-batches/prepare`

Requires an authenticated session with a cryptographically verified Supplier Company Role Credential, active matching on-chain Supplier status, and both `ISSUE_INGREDIENT_CREDENTIAL` and `REGISTER_INGREDIENT` permissions. The wallet and Supplier issuer DID are derived server-side; the client cannot select either.

The request contains the batch reference, ingredient name, category, origin, production/expiry dates, positive integer quantity, unit, allergen information, and certification names. The service issues a typed JWT `IngredientCredential`, verifies its signature and wallet/issuer binding, deterministically hashes the canonical credential, encrypts the complete VC plus private metadata with AES-256-GCM, and pins only the encrypted envelope to IPFS. It then returns one of:

- `CREDENTIAL_REGISTRATION_REQUIRED` with unsigned `CredentialRegistry.registerCredential` calldata;
- `BATCH_REGISTRATION_REQUIRED` with unsigned `IngredientRegistry.registerBatch` calldata, only after the credential record is re-read and matched;
- `COMPLETE`, only after the batch record is re-read and matched.

The request also accepts an optional `quality: { status, tests }`, with the same shape and limits as
product quality (at most 10 tests, no documents, 24,000 UTF-8 bytes). It is kept in the encrypted
batch metadata covered by the on-chain metadata hash, is not part of the batch credential, and is
signed only into per-order Ingredient Credentials. A retry must send the same value; draft recovery
returns it.

Retries reuse the persisted workflow under `.tracechain/issuance/ingredient-batches.json` and resume from the first incomplete on-chain stage. The API never signs or broadcasts either transaction and never returns the full credential, encryption key, or plaintext private metadata.

### `POST /api/ingredients/extract-document`

Requires the same current SIWE-authenticated Supplier role, Company Role credential and ingredient
issuance/registration permissions as batch preparation. Send one multipart field named `document`.
Supported files are PDF, DOCX, PNG and JPG/JPEG up to 10 MB. The API checks the extension, declared
MIME type and detected file signature before processing; legacy DOC, DOCM/macro-enabled,
password-protected, executable and mismatched files are rejected.

Text PDFs and DOCX documents are read locally. PNG/JPEG images use bundled local English OCR. PDFs
are limited to 50 pages, images to 12,000 pixels per side and 40 million pixels total. Scanned PDFs
without usable embedded text are not OCR-rendered in this phase; upload their pages as PNG/JPG or use
manual entry.

The response contains safe document metadata, mapped ingredient fields with `High`, `Review
required` or `Missing` confidence, and warnings. Missing or unsafe values remain empty. Extraction is
assistive only: the upload stays in memory, is discarded after the response and is never stored,
sent to an external AI service, uploaded to IPFS, placed on-chain, used to issue a credential or used
to prepare a transaction. TraceChain does not certify that the Supplier document's claims are true.

### `GET /api/ingredient-batches`

Requires the same Supplier authorization. The API obtains batch IDs from `IngredientBatchRegistered` events, re-reads each batch with `getBatch`, filters by the authenticated Supplier wallet, and merges authorized private metadata from the encrypted local workflow envelope. It does not accept a Supplier wallet query parameter.

### Production flow endpoints

The following endpoints require a SIWE session and a fresh matching on-chain role, Company Role credential-record, and permission check. They use the session wallet as the actor and never accept a caller-selected sender wallet:

- `GET /api/production-flow/ingredients` lists active Supplier ingredient batches for a Manufacturer and marks batches already accepted for that Manufacturer.
- `POST /api/production-flow/evidence-requests/prepare` creates or resumes an encrypted, random-challenge evidence request and returns unsigned `EvidenceRegistry.requestEvidence` calldata until the exact contract record exists.
- `GET /api/production-flow/evidence-requests` returns authoritative request state scoped to the authenticated Manufacturer or intended Supplier.
- `POST /api/production-flow/evidence-requests/:requestId/respond/prepare` retrieves the intended Supplier's server-authorized issued Ingredient Credential, creates and verifies a request-bound VP containing the complete credential, encrypts it, and returns unsigned `respond` calldata.
- `POST /api/production-flow/evidence-requests/:requestId/accept/prepare` decrypts and cryptographically verifies the stored VP, signed request/party/purpose/challenge/date context, Supplier issuer, exact registered batch credential ID/hash, current credential state, and Supplier role before returning unsigned `accept` calldata. A completed Retailer acceptance is idempotently detected through the request's `Accepted` status and never relies on or sets the Manufacturer-only product-creation flag.
- `POST /api/production-flow/products/prepare` requires accepted evidence and sufficient available quantity for every ingredient, encrypts private product metadata, and returns unsigned `ProductRegistry.createProduct` calldata.
- `GET /api/production-flow/distributors` lists currently authorized Distributor wallets discovered from registry events and refreshed through `roleOf`.
- `POST /api/production-flow/transfers/prepare` validates the Manufacturer, product transferability, inventory, intended Distributor, quantity, and arrival date before returning unsigned `CustodyTransfer.createTransfer` calldata. Completion is reported only after `getTransfer` matches and reports `AwaitingReceipt`.
- `GET /api/production-flow/distributor/inventory` returns only positive available product inventory previously received by the authenticated, authorized Distributor.
- `GET /api/production-flow/retailers` returns active verified Retailer identities as company name, role, and wallet address; the wallet remains the transaction recipient.
- `POST /api/production-flow/distributor/transfers/prepare` rechecks Distributor authorization, product transferability, inventory, Retailer role and permission, encrypts shipment details, and returns idempotent unsigned `CustodyTransfer.createTransfer` calldata. A retry reports completion only after the on-chain record matches and is `AwaitingReceipt`.

Workflow retries reuse ignored metadata under `.tracechain/issuance/production-flow.json` and reject changed inputs. The repository uses atomic replacement, preserves records across API restarts, and fails closed without overwriting a malformed file. Complete credentials, VPs, private metadata, encryption keys, and pinning credentials are never returned to the browser. Historical full-JWT presentations contain the complete Ingredient Credential; current SD-JWT credentials disclose selected claims.

### `POST /api/custody-transfers/resolve-qr`

Requires a SIWE session currently authorized against the blockchain registries. The request contains only the Stage 1 locator:

```json
{
  "qrPayload": "https://tracechain.example/receive/transfer?v=1&chainId=11155111&contract=0x...&transferId=0x..."
}
```

The API verifies the exact configured application origin, chain and `CUSTODY_TRANSFER_ADDRESS`,
reads `getTransfer(transferId)`, requires status `1` (`AwaitingReceipt`), requires the SIWE wallet
to equal the on-chain recipient, and rechecks the active Distributor/Retailer credential and
effective `RECEIVE_TRANSFER` permission. A successful response contains safe fields plus readable
product/company presentation and current usable, damaged, and rejected totals. Technical IDs and
wallets are kept in the frontend's collapsed Technical details.

Resolution is read-only. It does not call `confirmReceipt`, prepare a transaction, or change
custody. The frontend supports canonical QR generation plus camera, image-file, and manual-paste
scanning.

### `GET /api/product-traceability/configuration`

Public, read-only, `no-store` configuration for product QR generation. Returns only `chainId`,
`productRegistryAddress` and `publicAppUrl` from the same API configuration used by product
operations and the resolver (`CHAIN_ID`, `PRODUCT_REGISTRY_ADDRESS`, `VITE_PUBLIC_APP_URL`).
No blockchain request, session change, RPC URL or secret is included. Invalid deployment
configuration returns a safe `503 PRODUCT_QR_CONFIGURATION_UNAVAILABLE`. Frontend QR creation
deduplicates concurrent configuration reads and rejects malformed responses without falling back
to a different browser deployment.

### `POST /api/product-traceability/resolve`

Accepts a canonical product link in `{ "qrPayload": "https://.../trace/product?..." }`. It is a
safely public, read-only endpoint and always resolves through the server-configured chain,
ProductRegistry, IngredientRegistry, CredentialRegistry, and CustodyTransfer gateways. It rejects
malformed or non-canonical parameters, a different application origin, chain, or ProductRegistry,
and unknown products.

The public response contains readable product and ingredient references, lifecycle and credential
verification summaries, verified stakeholder company names, current custody organisation, and a
chronological custody timeline. It excludes quantities, credential IDs, wallets, transaction hashes,
complete credentials, private claims, CIDs, encrypted content, keys, and private documents. If the
request includes an existing fully authorized session cookie, the response may add those permitted
technical IDs, wallets, quantities, and transaction hashes under a separate `technical` object.
Resolution never prepares or submits a transaction and never confirms receipt.

### `POST /api/custody-transfers/transactions/confirm-receipt`

Requires the fully authorized intended-recipient SIWE session. The request includes `transferId`,
`actualQuantity`, `damagedQuantity`, `rejectedQuantity`, optional ISO `actualArrivalAt`, receipt
`notes`, and up to three optional PNG/JPEG/WebP/PDF evidence envelopes. Quantities are non-negative
safe-integer strings and damaged plus rejected cannot exceed actual.

The service re-reads the transfer, rechecks current authorization and `AwaitingReceipt`, calculates
usable quantity, deterministically serializes the private metadata, encrypts it through the
injectable content store, and persists only its encrypted envelope and CID in ignored workflow
metadata. Drafts are keyed by transfer, action kind, and deterministic content hash; exact retries
reuse a draft and corrected input creates a new schema-version-2 draft without overwriting earlier
content. Storage must succeed before a transaction is prepared. If actual equals expected, the
response contains action `CONFIRM_RECEIPT`, usable quantity, and unsigned `confirmReceipt` calldata.
If actual differs, notes are required and the response contains action `REPORT_DISCREPANCY`,
`SHORTAGE` or `EXCESS`, usable quantity, and unsigned `reportDiscrepancy` calldata. The API never
signs or broadcasts.

### `POST /api/custody-transfers/transactions/reject`

Requires the authorized intended recipient and an `AwaitingReceipt` transfer. It encrypts the
rejection reason/type and optional evidence before returning unsigned `reject` calldata. The
current contract accepts a reason hash but not an evidence CID, so encrypted rejection evidence is
resolved through the authorized off-chain repository and is not placed on-chain.

### `GET /api/custody-transfers/discrepancies`

Requires current System Admin authorization. It combines real `DiscrepancyReported` events,
`getDiscrepancy`, `getTransfer`, product metadata, stakeholder display names, and decrypted private
details available to that Admin. Wallets, hashes, CIDs, and transfer IDs are returned in a separate
`technical` object for collapsed presentation.

### `POST /api/custody-transfers/transactions/resolve-discrepancy`

Requires current System Admin authorization, an unresolved discrepancy, a decision, and a reason.
It returns unsigned `resolveDiscrepancy` calldata. Accepting the actual quantity returns the contract
to `AwaitingReceipt`; it does not confirm receipt. Rejecting the discrepancy cancels the transfer
and releases reserved sender inventory according to the contract.

### `GET /api/custody-transfers/:transferId/evidence`

Requires current authorization and restricts access to the transfer sender, recipient, or System
Admin. Unrelated callers receive not found. It decrypts only the workflow record matching the authoritative on-chain receipt hash/CID,
discrepancy hash/CID, or rejection reason hash. It never returns a superseded draft, an encryption
key, or plaintext content to public product traceability.

### `GET /api/custody-transfers/:transferId`

Requires the authorized intended-recipient session and returns the same minimal safe transfer
summary. The frontend uses this endpoint after MetaMask mining to confirm `Received`, `Rejected`,
or `DiscrepancyReported`, and reloads operational inventory. After an Admin accepts a discrepancy,
the recipient uses the same endpoint and performs a separate final confirmation. For a confirmed
transfer, a currently authorized sender, recipient, or System Admin also receives the actual-arrival
time from the private record matching `ReceiptConfirmed`; a missing value is returned as `null`.

## Catalogue presentation media

All routes require the existing fully authorized SIWE session. Presentation media never changes
credential, stakeholder, batch or inventory state.

- `GET /api/orders/branding/me` returns the verified session company's safe name/role and optional
  authenticated logo route.
- `POST /api/orders/branding/:wallet/logo` accepts a PNG/JPEG/WebP data envelope up to 2 MB. The
  path wallet must equal the SIWE wallet and the stakeholder directory must verify the company.
- `GET /api/orders/branding/:wallet/logo` rechecks the verified company and returns the decrypted,
  revalidated image with private caching, content sniffing disabled and a safe filename.
- `POST /api/orders/catalogue/ingredients/:batchId/image` accepts the same image envelope only when
  the authenticated Supplier is the authoritative on-chain batch owner.
- `GET /api/orders/catalogue/ingredients/:batchId/image` rechecks that batch ownership before
  returning the safe image bytes.
- `POST /api/orders/catalogue/products/:batchId/image` accepts the same image envelope only when
  the authenticated Manufacturer is the authoritative on-chain product owner.
- `GET /api/orders/catalogue/products/:batchId/image` rechecks product ownership before returning
  the safe image bytes. Catalogue responses expose only this authenticated route, never encrypted
  storage identifiers.

For an active company or catalogue owner, a media `POST` stores the encrypted immutable object and
returns `state: TRANSACTION_REQUIRED` plus unsigned reference-update calldata until its exact hash/CID
is confirmed on-chain. The frontend submits that transaction through the authenticated MetaMask wallet
and repeats the request idempotently; the confirmed response is `COMPLETE`. The backend never signs or
broadcasts it. A different API with an empty business-data directory reads the confirmed reference,
downloads/decrypts the image and validates its plaintext hash plus deployment/owner/record binding.
The same chain-plus-encrypted-IPFS recovery pattern is used for confirmed order/location/shipment
private records, evidence, custody receipt data and ingredient certification documents. Missing legacy
references return `LEGACY_RECORD_NOT_MIGRATED`; RPC, IPFS, keystore and integrity failures are not
reported as an empty successful view.

`GET /api/blockchain/applications/manifest-configuration` returns the public chain, registry and
declaration-version context used for applicant content authorization. `POST
/api/blockchain/applications/manifest` accepts the complete registration and selected files only
after verifying the applicant's content signature. It validates actual bytes, encrypts attachments,
creates and encrypts the canonical version-1 manifest, and returns its `ipfs://` reference, exact
profile hash and second human-readable binding message. It never returns encryption keys or stored
ciphertext.

`POST /api/blockchain/transactions/company-application` requires `applicantWallet` and
`applicantSignature` for every request, including applications without a logo. The signature covers
the exact application ID, wallet, company metadata, profile reference/hash, prior application, role
and initial location. When a company-logo envelope is present, the same signed message includes its
validated image digest. The server validates the signature and actual PNG/JPEG/WebP bytes (maximum
2 MB) before persisting metadata or media. Identical retries are idempotent; reusing an application
ID with any changed signed value returns a conflict even when the profile hash is unchanged. For new
`ipfs://` registrations the endpoint reloads and validates the manifest context and first signature,
then verifies the second CID/hash binding before returning unsigned calldata. Local metadata writes
are best-effort legacy caches and are not required for the transaction.

Authorized System Admin application responses include `pendingLogoPath` when a pending logo belongs
to the exact on-chain applicant. `GET /api/blockchain/applications/:applicationId/logo` is Admin-only
and serves that private review image with no-store and content-sniffing protections. The normal
`GET /api/orders/branding/:wallet/logo` route does not expose it until the verified active stakeholder
identity references the same application ID. A rejected or unrelated pending application therefore
cannot leak branding into stakeholder views.

Upload validation checks the allowlisted MIME type, matching filename extension, base64 encoding,
binary signature, dimensions and maximum size before encrypted storage. Catalogue JSON exposes only
safe media paths. It never exposes raw image data, a storage CID, ciphertext or an encryption key.

## Authentication boundary

SIWE proves control of a wallet address only. Workspace authorization comes from current configured registry state and is refreshed during restoration and protected operations. This login check does not cryptographically verify the off-chain Company Role VC. The frontend must not derive a role from its URL, wallet address, fixture data, or local storage.

### Blockchain gateway

- `GET /api/blockchain/applications` returns authoritative application records enriched from validated encrypted manifests and requires an authorized System Admin session. It does not download attachments for the list.
- `GET /api/blockchain/credentials` returns safe Company Role Credential metadata merged with authoritative registry lifecycle state and requires an authorized System Admin session.
- `GET /api/blockchain/credentials/me` returns the authenticated stakeholder's current linked Company Role credential and stakeholder lifecycle data. It never accepts a wallet parameter and does not expose or decrypt the complete VC.
- `GET /api/ssi/company-role/me` returns selected signed Company Role VC claims for the authenticated wallet together with current registry lifecycle state. The API decrypts its server-managed encrypted issuance record but never returns raw VC JSON.
- `POST /api/ssi/company-role/me/verify` retrieves the same current credential and explicitly verifies its signature, issuer, wallet/DID, role, dates, deterministic hash, replacement/lifecycle state, and current authorization. It does not modify login permissions.
- `POST /api/blockchain/transactions/company-application` validates public company-application arguments and returns an unsigned transaction.
- `POST /api/blockchain/transactions/application-rejection` requires an authorized System Admin session and returns an unsigned rejection transaction.
- `POST /api/blockchain/transactions/credential-lifecycle` validates a suspend, reactivate, or revoke transition and returns the unsigned CredentialRegistry transaction.
- `POST /api/blockchain/transactions/stakeholder-lifecycle` validates a stakeholder suspend, reactivate, or revoke transition and returns the unsigned StakeholderRegistry transaction.
- `GET /api/blockchain/role-permissions` returns the current on-chain operational permission matrix; `POST /api/blockchain/transactions/role-permission` returns an Admin-only permission grant/removal transaction.
- `GET /api/blockchain/operations` requires a fully authorized stakeholder session and returns wallet-scoped ingredient batches, product batches, evidence requests, custody transfers, and current inventory reconstructed from contract events and refreshed through contract getters.

Prepared transactions contain `chainId`, `to`, `data`, and `value`. The frontend verifies the chain ID and sends the transaction through MetaMask. The API never signs on behalf of a stakeholder, so Solidity still receives the user's wallet as `msg.sender`.

## Storage and production limitations

The former raw backend-key `POST /api/ssi/storage-key-backup` route is removed and returns 404.
Its replacement exports only the encrypted portable Admin bundle through the authorization rules
above. Credential issuance and authenticated IPFS retrieval/verification require an unlocked
bundle.
See [storage and recovery](../STORAGE_AND_RECOVERY.md).

### Role workflows (2026-11-16)

- `GET /api/orders/traceability?kind=ingredient|product&batchId=<bytes32>` returns company-scoped
  trace roots and safe linked batch/event stages. Unrelated roots are not available. The response is
  not a credential-signature verification result and contains no private proof or stock payloads.
- `GET /api/orders/profile` returns only the session company's locations and optional initial draft.
  `PATCH /api/orders/profile/locations/:location` accepts `{label}` for an owner-only display alias;
  original location IDs and registered names stay fixed.
- `GET|PUT /api/orders/:referenceId/pickup` reads/saves `{pickupAt}` for accepted direct carriers.
  Only actual participants may read and only the accepted Distributor may arrange pickup.
- `GET|POST /api/orders/custody-offers` lists participant offers/creates an owned-stock offer.
  `GET /api/orders/custody-offers/:offerId` returns one authorized offer.
  `POST .../:offerId/action` accepts `accept`, `reject` or `schedule` plus `pickupAt` for schedule.
  `POST .../:offerId/prepare` returns unsigned existing dispatch calldata after checking sender,
  pickup, source, route, expiry, participant authorization and requested company proof.
- Custody sender proof reuses `POST /api/orders/:referenceId/delivery/identity`, bound to the offer,
  batch and parties. No on-chain proof attestation is fabricated for the off-chain offer.

Offer decisions, schedules and location aliases use existing encrypted content and atomic JSON
workflow storage. The API can decrypt them. They are not on-chain reservations or receipts; signed
dispatch and exact-QR physical receipt remain authoritative. All these routes return `no-store`.

Nonce and session storage is accessed through repository interfaces, but the current implementations are in memory. Data does not survive a process restart and cannot be shared by multiple API instances. Nonces are wallet-bound, expire after five minutes, and are atomically single-use in the supported single-process model. Nonce creation and verification are rate-limited per wallet, expired records are cleaned opportunistically, and state-changing browser requests with an unexpected `Origin` are rejected. Cookies are HttpOnly and explicitly expiring; production cookies are SameSite=None and Secure for cross-site frontend/API origins, while local/test cookies use SameSite=Lax. Production deployment still requires shared atomic repositories, trusted proxy configuration, HTTPS, monitoring, and stronger distributed rate limiting.

## Production stock and optional evidence

`GET /api/production-flow/ingredients?purpose=production&location=<bytes32>` reads the authenticated
Manufacturer's received stock at the selected location using REGISTER_PRODUCT permission. It does
not read evidence acceptance or require REQUEST_EVIDENCE permission. Without a received-stock
ledger it returns no usable production quantity, rather than substituting Supplier inventory.
The default ingredient query retains the existing evidence-request behavior.

Product preparation does not require an accepted ingredient presentation when consuming received
stock. Valid source status/credentials, location, stock bounds and contract policy still apply.
An old ProductRegistry returns `OPTIONAL_EVIDENCE_DEPLOYMENT_REQUIRED` before metadata preparation;
update the full suite and configured addresses. Evidence verification/acceptance endpoints remain
separate and never run automatically during production.

### Registration document review

- GET /api/blockchain/applications/documents/me lists the signed-in applicant's confirmed applications.
- GET /api/blockchain/applications/:applicationId/documents lists private document metadata.
- GET /api/blockchain/applications/:applicationId/documents/:index downloads an authorized file with no-store, nosniff and sandbox headers.
- POST /api/blockchain/applications/:applicationId/documents accepts {documents} for applicant-only legacy reattachment. An existing set cannot be overwritten.
- Company-application preparation accepts optional documents with kind, fileName, mimeType and base64 data; the document digest is included in the applicant's signed binding. Current registration UI requires three supporting files. The 58 MB JSON ceiling accommodates four 10 MB files encoded as base64 plus the optional logo; per-file type/signature and 10 MB limits are checked separately.

Review requires SIWE ownership of the confirmed application or current authorized on-chain Admin; pending applicants can review their own files without operational role access. New applications resolve documents on demand through the signed encrypted manifest. The local document index remains a legacy source only. Download does not establish authenticity of applicant-provided claims. No contract changes are needed.

### Physical location details

Company application preparation accepts optional initialLocationAddress (1-1000 trimmed characters),
bound into the applicant signature. The new registration form requires it. The API encrypts/pins
the address and persists initialLocationDetails ciphertext/CID rather than readable address bytes.
GET /api/orders/profile returns the authenticated company's initial name/address draft and registered
locations with optional address. Location preparation accepts address beside label; PATCH
/api/orders/profile/locations/:location accepts {label, address}. Owner checks precede persistence;
a legacy label-only patch preserves any saved address. Addresses are encrypted in existing location
metadata and returned only inside authorized participant views. No contract ABI changes.

### Wallet confirmation

Prepared transactions contain chain ID, target, value and encoded call data. The optional
`walletAction` metadata and preview-message helpers were removed when the trial ended.
The browser requests normal MetaMask transaction confirmation without an extra preview signature.
Company-registration ownership signatures, SIWE, authorization and transaction simulation remain.

### Evidence preview and decision separation

Company identity status reads (GET /api/production-flow/evidence-requests/:requestId/company-identity
and Orders delivery-identity action status) expose only the received presentation's disclosed fields to
its authorized reviewer, plus missing/undisclosed field names and technical verification state.
PASSED, FAILED and UNAVAILABLE are independent of the existing business status. These reads do not
accept/reject, prepare transactions or change proof history. No source-credential claims are backfilled.
The legacy company-identity /verify operation remains the explicit acceptance operation and rechecks
all existing cryptographic, expiry, revocation, participant and request bindings before recording it.
Ingredient /review allows preview before acceptance; /verify records technical checks only;
/accept/prepare requires verification and rechecks it before preparing the separate wallet transaction.
Permitted attachment retrieval retains its own authorization and fresh cryptographic/integrity checks.

## Custody-transfer QR locator

TraceChain uses this canonical phone-camera-compatible version 1 reference:

```text
{publicAppUrl}/receive/transfer?v=1&chainId={chainId}&contract={custodyTransferAddress}&transferId={transferId}
```

The QR payload is only an untrusted locator for an existing on-chain transfer. It never contains
quantity, product, credential, company, private-document, key, wallet-secret, or receipt data.
The frontend generates the QR only from a successful on-chain `bytes32` transfer ID, using
`VITE_PUBLIC_APP_URL`, the configured `CHAIN_ID`, and `CUSTODY_TRANSFER_ADDRESS`. The public
`/receive/transfer` route validates that exact origin and path, restores an existing SIWE session,
or opens the existing MetaMask Mobile flow on a phone. Legacy `tracechain://` payloads are accepted
only by manual paste for backwards compatibility. Decoded fields are never treated as verified data.

`POST /api/custody-transfers/resolve-qr` requires a fully credential-authorized SIWE session,
resolves `getTransfer(transferId)` through a read-only gateway, and verifies the configured chain,
contract deployment, `AwaitingReceipt` status, intended Distributor/Retailer recipient, and current
`RECEIVE_TRANSFER` permission before returning a minimal transfer summary. The frontend displays
that summary only after this response succeeds. Scanning never prepares or sends a transaction.

After resolution, the intended recipient records actual, damaged, and rejected quantities; usable
quantity is calculated as `actual - damaged - rejected`. Receipt notes and optional PNG, JPEG,
WebP, or PDF evidence are deterministically serialized, AES-256-GCM encrypted, and pinned through
the existing injectable IPFS content store before any transaction is prepared. Identical retries
reuse the encrypted workflow record, while changed details are rejected as a conflict.

When actual quantity matches the transfer, `POST
/api/custody-transfers/transactions/confirm-receipt` returns unsigned `confirmReceipt` calldata
containing only required quantities, the deterministic receipt hash, and encrypted CID. A shortage
or excess instead returns unsigned `reportDiscrepancy` calldata and leaves the transfer awaiting
System Admin review. Complete and wrong-product rejection use the separate unsigned `reject`
transaction. The frontend validates the destination, network, and recipient wallet, asks MetaMask
to sign, waits for mining, then refreshes `GET /api/custody-transfers/:transferId` and operational
inventory.

Encrypted receipt preparations are versioned, content-hash-addressed drafts. An identical retry
reuses its existing draft, while corrected quantities, notes, arrival time, or evidence create a new
draft without overwriting the earlier one as long as the transfer remains `AwaitingReceipt`. After
the contract action is finalized, private retrieval selects only the draft matching the
authoritative receipt hash/CID, discrepancy hash/CID, or rejection reason hash. Superseded drafts
are never returned as finalized evidence. Existing single-record JSON receipt repositories remain
readable as schema version 1; new records use schema version 2.

Confirmed transfers show the private recorded actual-arrival time to the authorized sender,
recipient, and System Admin. If the recipient omitted it, the UI says **Not recorded**. Actual
arrival is not included in public product traceability.

The Admin **Receipt discrepancies** screen reads real discrepancy events and current contract
records. An authorized System Admin can prepare `resolveDiscrepancy` to accept the reported actual
quantity or cancel the transfer. Acceptance returns the transfer to `AwaitingReceipt`; the intended
recipient must then confirm separately. Cancellation releases the sender reservation according to
the contract. All APIs return unsigned transactions only; the backend never signs or broadcasts.

The deployed contract's direct `reject` method stores a reason hash but has no CID parameter.
TraceChain therefore keeps encrypted rejection evidence in its authorized off-chain receipt
repository and places only the deterministic reason hash on-chain. Public product traceability
shows safe receipt/discrepancy lifecycle wording and never returns private notes, files, hashes, or
encrypted CIDs.

## Product traceability QR

Each real product batch can expose a separate permanent Product Traceability QR:

```text
https://tracechain.example/trace/product?v=1&chainId={chainId}&registry={productRegistryAddress}&batchId={batchId}
```

The QR is a read-only locator containing only its version, configured chain, ProductRegistry
deployment, and real `bytes32` product batch ID. Manufacturers can display it after product
creation, download a PNG, print a name-first label containing the readable product name and batch
reference, or copy the link. The readable values are display data resolved outside the QR payload.
It is distinct from the custody-transfer QR and can never confirm receipt or change custody.

Product labels obtain `{ chainId, productRegistryAddress, publicAppUrl }` from
`GET /api/product-traceability/configuration`, using the same API deployment configuration as
product operations and QR resolution. On Render, configure `PRODUCT_REGISTRY_ADDRESS`, `CHAIN_ID`
and `VITE_PUBLIC_APP_URL` on the API service (`tracechain-cunk`); the latter must be the canonical
HTTPS frontend origin. The frontend service (`tracechain-web`) uses `VITE_API_BASE_URL` to reach
that API. It no longer needs a separate product-registry build variable. Deploy the updated API
and rebuild the frontend once to install this fix. Subsequent product QR deployment-value changes
require an API restart, not a frontend registry rebuild. Other frontend network settings remain
build-time configuration. The configuration response contains no RPC credentials or secrets.

The public `/trace/product` page and `POST /api/product-traceability/resolve` reject malformed,
duplicate, missing, unknown, wrong-chain, and wrong-registry parameters before resolving configured
contract records. Public visitors receive a privacy-minimized product, ingredient-verification,
company-name, current-custodian, and chronological custody summary. An authorized session may also
receive technical IDs, wallets, quantities, and transaction hashes in collapsed Technical details;
complete credentials, private claims, CIDs, encrypted content, keys, and documents are never
returned. A verified blockchain traceability record does not by itself prove the physical item is
genuine.

Set `VITE_PUBLIC_APP_URL` to the externally reachable HTTPS application origin when generating
production labels. A normal phone camera can open that HTTPS link. Another phone cannot open a
developer machine's `localhost`. A complete phone test needs an externally reachable HTTPS
frontend and API, reachable RPC, configured deployed contracts, an onboarded recipient wallet, and
a real `AwaitingReceipt` transfer; Sepolia is recommended for the final demonstration. Keep the
session cookie HttpOnly and Secure in production; production uses SameSite=None for cross-site
frontend/API origins.
New phone labels require an absolute, non-localhost HTTPS frontend origin. Localhost links already
issued remain decodable for development, but the label UI now refuses to generate new localhost or
HTTP labels. Missing/invalid public configuration displays a QR error without hiding product details.

## Product access grants

Base path `/api/product-credentials/:orderId`, session cookie.

| Method and path             | Caller               | Response                               |
| --------------------------- | -------------------- | -------------------------------------- |
| `GET /access-grant`         | Manufacturer         | `{ available, grant }`                 |
| `POST /access-grant`        | Manufacturer         | Body `{ claims }`; creates or replaces |
| `POST /access-grant/revoke` | Manufacturer         | `{ available, grant }`                 |
| `GET /shared`               | Assigned Distributor | Status, checks and granted claims only |

`grant` is `null` or `{ grantId, distributorWallet, claims, active, revokedAt, credentialExpired, accessUntil }`
(timestamps in Unix seconds; `accessUntil` is null before delivery). The view also includes
`assignedDistributorWallet` when currently assigned.
`quantity` and `unit` are always added. `status` on `/shared` is the credential status. A revoked
credential returns failed checks and no `credential`. No SD-JWT is sent in this display response.

Errors: `ACCESS_NOT_SHARED` (404), `ACCESS_ENDED` (403), `DISTRIBUTOR_REQUIRED` (403),
`ACCESS_DISCLOSURE_FAILED` (503), `DISTRIBUTOR_NOT_ASSIGNED`, `DISTRIBUTOR_NOT_AUTHORIZED`,
`ASSIGNMENT_NOT_CONFIRMED` (409, retry after confirmations), `ACCESS_GRANT_NOT_FOUND` (404). An
unreadable event log returns 503 and shares nothing.

## Company credential v3 and proof v4

Issuance can return `ECOSYSTEM_NOT_CONFIGURED` (503) or `BUSINESS_ADDRESS_REQUIRED` (409). Company
proof material adds `lockedClaims` and, for v4, `ecosystemId`; presenting without name or role
returns `REQUIRED_IDENTITY_CLAIM_MISSING`. Company proof endpoints can also return
`ECOSYSTEM_NOT_CONFIGURED`.
