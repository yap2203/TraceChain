# TraceChain Local Storage Migration Audit

## 1. Inspected Local Stores & Responsibilities

| Store path                                                     | Role                                                                  | Authority                                                                                         | Before                                                                                                                                                                                                                 | After                                                                                                                                                                                |
| -------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `.tracechain/issuance/ingredient-batches.json`                 | Confirmed ingredient batch & credential reference cache               | Rebuildable cache (chain `CredentialRegistry` + `IngredientRegistry` + IPFS)                      | Stored `encryptedPayload`, `expiresAt`, `issuerDid`, `producedAt`, `quantity`, `supplierWallet`, `unit`, `operationId`, `certificationDocumentIds`, `price`, `currency`, `priceBasis`, `credentialFormat`, `holderDid` | Stores only `{ batchId, credentialId, credentialHash, encryptedCid, metadataHash }` (`encryptedPayload` omitted when IPFS retrieval is configured)                                   |
| `.tracechain/issuance/ingredient-batches.json.attachments`     | Pending/confirmed certification document reference cache              | Rebuildable from IPFS CID (`file.cid`) + hash check                                               | Stored full encrypted document `payload` ciphertext per attachment (e.g. 115 KB)                                                                                                                                       | Stores `{ id, operationId, certificationId, supplierWallet, sha256, cid }` with `payload` omitted when `retrieveAndDecrypt` is configured                                            |
| `.tracechain/issuance/company-role.json`                       | Admin / company role issuance reference cache                         | Rebuildable cache (chain `StakeholderRegistry` + `CredentialRegistry` + IPFS)                     | Stored `encryptedPayload`, `companyName`, `companyRegistrationNumber`, `registrationCountry`, `ecosystemId`, `expiresAt`, `issuedAt`, `role`                                                                           | Stores `{ applicationId, credentialId, credentialHash, encryptedCid, walletAddress }` (`encryptedPayload` omitted when `retrieveAndDecrypt` is configured)                           |
| `.tracechain/issuance/custody-receipts.json`                   | Physical receipt / rejection / discrepancy reference cache            | Rebuildable from chain `CustodyTransfer` / `IngredientDelivery` / `ProductDelivery` + IPFS CID    | Stored `payload` encrypted ciphertext alongside `cid` and `contentHash`                                                                                                                                                | Stores `{ actor, cid, contentHash, createdAt, kind, schemaVersion, transferId }` (`payload` omitted when `retrieveAndDecrypt` is configured)                                         |
| `.tracechain/issuance/production-flow.json`                    | Evidence, product presentation, and custody-offer compatibility cache | Rebuildable from chain (`CompanyProofRegistry`, `CustodyOfferRegistry`, `ProductRegistry`) + IPFS | Duplicated `requestPayload`, `presentationPayload`, and `payload` ciphertext on disk                                                                                                                                   | Omits `requestPayload`, `presentationPayload`, and `payload` whenever `retrieveAndDecrypt` is configured                                                                             |
| `.tracechain/applications/company-metadata.json`               | Pre-IPFS / legacy `local://` pending application fallback             | Pending/legacy compatibility only (confirmed IPFS apps ignore it)                                 | Raw `readFile`/`writeFile` with non-unique `.tmp`                                                                                                                                                                      | Atomic `json-cache.ts` (`readJsonCache`, `withJsonFileWrite`, `writeJsonAtomically`); `getApplicationLogo` skips it for IPFS-backed apps                                             |
| `.tracechain/applications/documents.encrypted.json`            | Pre-IPFS / legacy `local://` pending document fallback                | Pending/legacy compatibility only (confirmed IPFS apps read IPFS manifest)                        | Raw `readFile`/`writeFile` with per-instance queue                                                                                                                                                                     | Atomic `json-cache.ts` (`readJsonCache`, `withJsonFileWrite`, `writeJsonAtomically`) with `LOCAL_CACHE_*` 503 error reporting                                                        |
| `.tracechain/read-model/orders.json`                           | Bounded LRU + TTL public contract read-model cache                    | Rebuildable cache (`chainId:address` scoped)                                                      | `scheduleSave` used static `.tmp`; `configureReadModelStore` silently ignored corrupt JSON                                                                                                                             | Strict schema validation, `.corrupt-*.bak` preservation on non-empty corruption, clean initialization on empty/missing, unique `.tmp` atomic writes, `15,000`-entry LRU + 10-min TTL |
| `.tracechain/event-index/<chainId>-<address>-<fromBlock>.json` | Incremental blockchain event index + checkpoint                       | Rebuildable from chain RPC logs                                                                   | Already atomic via `json-cache.ts`; re-verified checkpoint on restore                                                                                                                                                  | Unchanged; incremental block sync & `.corrupt-*.bak` preservation verified                                                                                                           |
| `.tracechain/veramo/*`, `.tracechain/didcomm/*`                | Keys, DID records, backend DIDComm identities/envelopes               | Authoritative local key/messaging state (preserved)                                               | `didcomm.repository.ts` and `backend-agent.service.ts` used raw `fs` + per-instance queue                                                                                                                              | Upgraded to `json-cache.ts` (`readJsonCache`, `withJsonFileWrite`, `writeJsonAtomically`), preserving corrupt files without silent reset                                             |

## 2. Field-by-Field Storage Locations

- **Ingredient Batches (`ingredient-batches.json`):**
  - **On-chain:** `batchId`, `credentialId`, `credentialHash`, `encryptedCid`, `metadataHash`, `supplier`, `producedAt`, `expiresAt`, `quantity`, `unit`.
  - **Encrypted IPFS:** Full VC/SD-JWT envelope (`sdJwt` or `credential`), `metadata` (certification entries, pricing, origin/quality claims, `operationId`).
  - **Local JSON (minimal cache):** `{ batchId, credentialId, credentialHash, encryptedCid, metadataHash }`.
- **Company Role VC (`company-role.json`):**
  - **On-chain:** `credentialId`, `credentialHash`, `encryptedCid`, `subject` (`walletAddress`), `issuer`, `status`, `issuedAt`, `expiresAt`.
  - **Encrypted IPFS:** Signed `CompanyRoleCredential` JSON (`companyName`, `companyRegistrationNumber`, `registrationCountry`, `businessAddress`, `ecosystemId`, `role`).
  - **Local JSON (minimal cache):** `{ applicationId, credentialId, credentialHash, encryptedCid, walletAddress }`.
- **Custody Receipts (`custody-receipts.json`):**
  - **On-chain:** `transferId`, `contentHash`, `cid`, `actor`, `kind`/status, timestamps.
  - **Encrypted IPFS:** Full receipt/discrepancy/rejection JSON payload.
  - **Local JSON (minimal cache):** `{ actor, cid, contentHash, createdAt, kind, schemaVersion, transferId }`.
- **Production Flow (`production-flow.json`):**
  - **On-chain:** `CompanyProofRegistry`, `CustodyOfferRegistry`, `ProductRegistry` IDs, hashes, CIDs, participants, statuses.
  - **Encrypted IPFS:** Challenge/evidence requests, selective presentations, custody offer terms, product media/metadata.
  - **Local JSON:** Reference/compatibility records with `requestPayload`, `presentationPayload`, and `payload` omitted when `retrieveAndDecrypt` is configured.

## 3. Example Resulting Minimal Local JSON Files

**`ingredient-batches.json`:**

```json
{
  "0xbe2fe4c184b2f447f8e0b603c2e4134d8132ce1cf9e42ccd6be97f7cfa641f43": {
    "batchId": "0xbe2fe4c184b2f447f8e0b603c2e4134d8132ce1cf9e42ccd6be97f7cfa641f43",
    "credentialId": "0xd7360acc1db0373ce1d26ad3e366233a9fe146fc1187f703b422e7f1ebca2b39",
    "credentialHash": "0xef2f34baa2bd1c4b4d8c8216fe493815a5fbac484609763a738b6dc26d9002c7",
    "encryptedCid": "QmU7dYhH7hT3gwaV99kAmvXtiN3n18oBRdVRRVdq2CJpTT",
    "metadataHash": "0x093da88d195931bd5850074ced3e99104cbad078216278f6031c2265ab407fc2"
  }
}
```

**`company-role.json`:**

```json
{
  "0x0000000000000000000000000000000000000000000000000000000000000000": {
    "applicationId": "0x0000000000000000000000000000000000000000000000000000000000000000",
    "credentialId": "0x...",
    "credentialHash": "0x...",
    "encryptedCid": "Qm...",
    "walletAddress": "0x..."
  }
}
```

**`custody-receipts.json`:**

```json
{
  "RECEIPT:0x...": {
    "actor": "0x...",
    "cid": "Qm...",
    "contentHash": "0x...",
    "createdAt": "2026-12-07T00:00:00.000Z",
    "kind": "RECEIPT",
    "schemaVersion": 2,
    "transferId": "0x..."
  }
}
```

## 4. Modified Files

- [json-cache.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/storage/json-cache.ts) — clean empty-file initialization (`bytes.trim().length === 0`), `.corrupt-*.bak` preservation for non-empty corruption, unique-temp atomic writes with `unlink` cleanup on failure.
- [read-model.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/orders/read-model.ts) — schema validation, `.corrupt-*.bak` preservation, clean empty-file recovery, unique-temp atomic save, timer cleanup on reconfiguration.
- [ingredient-batch.repository.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/ingredient-batches/ingredient-batch.repository.ts) & [ingredient-batch.service.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/ingredient-batches/ingredient-batch.service.ts) — 5-field minimal `ingredient-batches.json`, payload-free `.attachments`, IPFS fallback for corrupted/missing caches, `LOCAL_CACHE_*` error propagation.
- [issuance.repository.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/ssi/issuance.repository.ts) & [ssi.service.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/ssi/ssi.service.ts) — minimal `company-role.json` reference cache + IPFS credential retrieval.
- [custody-transfer.repository.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/custody-transfers/custody-transfer.repository.ts) & [custody-transfer.service.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/custody-transfers/custody-transfer.service.ts) — payload-free `custody-receipts.json` when IPFS retrieval is configured.
- [production-flow.repository.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/production-flow/production-flow.repository.ts), [production-flow.service.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/production-flow/production-flow.service.ts), [custody-offers.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/orders/custody-offers.ts), & [orders.service.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/orders/orders.service.ts) — strip duplicated `requestPayload`, `presentationPayload`, and `payload` ciphertext when IPFS retrieval is configured.
- [application-metadata.repository.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/blockchain/application-metadata.repository.ts), [application-documents.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/blockchain/application-documents.ts), [blockchain.controller.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/blockchain/blockchain.controller.ts), [didcomm.repository.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/didcomm/didcomm.repository.ts), [backend-agent.service.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/didcomm/backend-agent.service.ts), [production-flow.controller.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/production-flow/production-flow.controller.ts), [custody-transfer.controller.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/custody-transfers/custody-transfer.controller.ts), [orders.routes.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/modules/orders/orders.routes.ts), & [app.ts](file:///c:/Users/User/Desktop/TraceChain/apps/api/src/app.ts) — `json-cache` atomic concurrency protection and accurate `503` error classification.

## 5. Performance & Recovery Evidence

- **Read-model bounds (`read-model.test.ts`):** `15,500` unique order reads bounded to `15,000` LRU entries (`3,075,104` B saved JSON, `49.6`–`61.3` MB heap); warm cache hits serve `0` contract reads (`system-benchmark.test.ts` across 20, 100, and 1,000 orders).
- **Custody offers cold lookup (`custody-offers-onchain.test.ts`):** `140` cold offers + `10` unrelated offers completed in `~282`–`352` ms with `peakDownloads: 8`, `0` unrelated downloads.
- **Deleted / 0-byte / malformed cache recovery (`fresh-backend-recovery.test.ts`, `json-cache.test.ts`, `read-model.test.ts`, `ingredient-batch.test.ts`):** Verified across all repositories, including real localhost HTTP IPFS recovery, minimal 5-field JSON persistence, `.bak` preservation for non-empty corruption, clean initialization for deleted/0-byte files, and cross-deployment `ReadModelGateway` isolation.

## 6. Remaining Local-Only Compatibility & Authoritative Keys

- **Authoritative local key/messaging stores (intentionally preserved):** `.tracechain/veramo/*` (issuer DIDs, private keys, Veramo credential store) and `.tracechain/didcomm/*` (backend messaging key identities and relay envelopes).
- **Legacy `local://` pre-IPFS compatibility:** `application-metadata.repository.ts` and `application-documents.ts` remain as fallbacks only when an unmigrated on-chain application carries a `local://` profile CID; confirmed `ipfs://` applications resolve strictly from chain + IPFS.
- **Live external operator checks:** Live Sepolia deployment, live Pinata/Filebase pinning latency, and physical MetaMask/camera QR flows remain operator-executed outside offline automated tests.

## 7. Actual Test Commands & Results (Sequential Offline Run)

- `npm.cmd run format:check` — passed (exit 0)
- `npm.cmd run typecheck` — passed (exit 0)
- `npm.cmd run build` — passed (exit 0)
- `npm.cmd run test --workspace @tracechain/contracts` — **79 passing**
- `npm.cmd run test:ssi` — **87 passed** (6 files)
- `npm.cmd run test:qr` — **125 passed** (15 files)
- `npm.cmd exec --workspace @tracechain/api -- vitest run --testTimeout=15000` — **903 passed** (68 files, including `ingredient-batch.test.ts` 42/42, `ssi/` 53/53, `custody-transfer.test.ts` 42/42, `production-flow.test.ts` 35/35, `custody-offers.test.ts` 42/42, `custody-offers-onchain.test.ts` 5/5, `orders.test.ts` 153/153, `read-model.test.ts` 11/11, `json-cache.test.ts` 6/6, `fresh-backend-recovery.test.ts` 9/9)
- `npm.cmd exec --workspace @tracechain/web -- vitest run --testTimeout=15000` — **976 passed** (105 files)
- **Total automated tests passed:** **2,170**
