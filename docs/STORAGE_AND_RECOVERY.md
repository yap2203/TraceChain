# Storage and recovery

Updated 2026-12-07. The API starts from protected environment secrets and existing encrypted Veramo
files, with no Admin unlock step. See [offline issuer recovery](#backend-environment-and-offline-issuer-recovery).
Confirmed business content remains discoverable from chain references and encrypted IPFS.

Local JSON is a rebuildable cache, not authority for confirmed records. Empty, malformed or invalid-shape
cache bytes are copied beside the source as .corrupt-<timestamp>-<uuid>.bak before a source-backed
rebuild. Ingredient credential drafts rebuild from Credential Registry events and verified encrypted
IPFS envelopes; a corrupt event-index snapshot is backed up before its chain scan. Journals that can
contain unconfirmed work (including attachment uploads and legacy issuance/receipt state) fail closed
after preserving the original bytes instead of being reset. Per-path writes are serialized within one
API process and replaced atomically; concurrent processes sharing one local data directory are not
coordinated by these locks.

## Current storage boundaries

| Data                                                                                     | Storage and protection                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Roles, permissions, applications, credential status/expiry                               | Deployed registries: IDs, hashes, encrypted content references and status. New application references point to a complete encrypted manifest rather than a server-local path.                                                                                       |
| Company application profile, contacts, representative, documents and optional logo       | Canonical versioned manifest plus independently encrypted attachments in the configured IPFS store. The applicant signs the full content digests; the registration transaction records the manifest CID/hash. Local application JSON is only a legacy/cache source. |
| Batches, ingredient links, quantities/units, orders, physical custody and receipt events | Blockchain. Contract state/events are lifecycle authority and carry the immutable private-content CID/hash references required to rebuild confirmed views.                                                                                                          |
| Company/Ingredient VCs; product and ingredient metadata; evidence; receipt private data  | AES-256-GCM envelopes pinned to IPFS. Another API follows the on-chain CID, decrypts with the original backend environment key and validates hashes plus record/participant binding before use.                                                                     |
| Company/ingredient/product images and certification/registration documents               | Encrypted IPFS objects retain bytes, MIME type, safe original filename, size, hash and parent relationship. On-chain media/manifest references make confirmed files discoverable without copying local JSON.                                                        |
| Veramo issuer/DID metadata                                                               | `.tracechain/veramo/public-data.json` contains DID/public-key metadata only.                                                                                                                                                                                        |
| Veramo VC/VP/claim/message cache                                                         | `.tracechain/veramo/public-data.credentials.encrypted.json`, authenticated encryption using a domain-separated key derived from the original backend VERAMO_KMS_SECRET_KEY.                                                                                         |
| Issuer private keys                                                                      | The configured data directory contains Veramo SecretBox-encrypted private-keys.json and matching public-data.json; the backend KMS environment secret opens them at startup. Back up both files and retain the original secret.                                     |
| Workflow journals                                                                        | Existing local JSON remains cache, unfinished transaction/retry state and legacy compatibility. It is not authoritative for a confirmed Phase 2 record.                                                                                                             |
| DIDComm delivery                                                                         | Existing local JSON state remains host-local and is outside Phase 2.                                                                                                                                                                                                |
| Company-agent messaging keys                                                             | Backend encrypted key store; backend DIDComm encryption/decryption stays server-managed.                                                                                                                                                                            |
| SIWE sessions/nonces                                                                     | Backend memory and an HttpOnly session-ID cookie. API restart requires signing in again.                                                                                                                                                                            |
| Holder presentation signing                                                              | MetaMask signs in the browser. The web app holds no separate presentation key.                                                                                                                                                                                      |

### Legacy Veramo migration

On SSI agent initialization, `credentials`, derived `claims`, `presentations` and `messages` are
moved out of the public JSON tree into the encrypted data cache. The encrypted file is written
and read back successfully before those collections are removed from public metadata. Conflicts
or unreadable encrypted files stop migration without discarding the legacy copy. DID/public-key
metadata and the separate issuer-key store are preserved. Do not change the KMS key to bypass an error.

Explicit historical holder exports are separate files; this migration does not silently delete them.
Restart an API still running older code so it cannot write through an old in-memory store.

## Backend environment and offline issuer recovery

Runtime keys come from protected process configuration, or the ignored `apps/api/.env.runtime` or
root `.env` (in that priority order). The API validates the original IPFS and KMS keys and the matching
saved Veramo files before serving requests. It never creates a replacement issuer.

### Restore issuer files from an encrypted Admin bundle

The bundle holds private keys but not the matching public DID metadata, so keep both. Stop the API
first. The first command only compares; it writes nothing. The terminal asks for the bundle password.
Never put passwords or keys in arguments, screenshots, logs or chat.

```powershell
npm run keys:restore -- --bundle="<path>	racechain-admin-keystore.json" --metadata="<path>public-data.json"
```

If the metadata is incomplete or does not match, stop and find the correct backup. After the
comparison succeeds and you have confirmed it is your latest trusted backup, add `--restore`:

```powershell
npm run keys:restore -- --bundle="<path>	racechain-admin-keystore.json" --metadata="<path>public-data.json" --restore
```

Restore first backs up the current key, metadata and `.env.runtime` files under
`TRACECHAIN_DATA_DIR/recovery/`, then writes the new files. Protect that folder like the secrets
themselves. Afterwards start the API, sign in and open a known credential to confirm the issuer is
unchanged. Hardhat and holder recovery are separate.

## Cross-device confirmed-record recovery

A fresh API instance does not copy another instance's `.tracechain` business files. It needs the
same chain ID and complete contract deployment, a working RPC/IPFS gateway, and the same original environment keys and restored Veramo DID/key files. Authenticated reads:

1. query confirmed event ranges or current contract references;
2. follow the exact CID/hash recorded for that version;
3. download and AES-GCM decrypt the immutable object;
4. validate the saved hash, record ID, participant and deployment binding available in that record;
5. combine the private fields with current authoritative on-chain status.

The shared event reader keeps incremental in-memory indexes by chain and contract, with event filters
matched locally. It fetches bounded block ranges, advances only through confirmed public-network blocks,
rebuilds when a checkpoint hash changes or a Hardhat head moves backwards, and reconstructs from chain
after process restart. A corrupt persisted snapshot is preserved before that rebuild. Its cache can be
deleted without deleting confirmed business data. Hardhat chain 31337 uses zero confirmations so an
idle local chain does not hide the latest mined event.

Current cross-device reads cover Company Role credentials, ingredient credentials and certification
documents, product/ingredient private presentation metadata, evidence requests/responses, custody
receipt/rejection/discrepancy content, order/location/shipment/correction details, company branding
and ingredient/product catalogue media. A broken required object fails that affected view explicitly;
it is never converted to an empty successful list. Independent records are still readable through
their own detail/media endpoints.

Startup configuration/issuer recovery errors are distinct from runtime unavailable/wrong-key encrypted content,
integrity or binding mismatch, RPC/IPFS unavailable, not found and `LEGACY_RECORD_NOT_MIGRATED`.
No decrypted payload, key, token or raw RPC body is written to logs.

## Legacy compatibility and migration boundary

All old files are preserved. Records that already have a valid on-chain CID/hash (for example Company
Role/Ingredient credentials, evidence and receipts) need no repin or mutable migration marker: the
new reader verifies and reuses that immutable object idempotently. Running it repeatedly creates no
duplicate chain record or IPFS version.

Earlier company branding, catalogue media, location aliases and some order/shipment private journals
were created by contracts that did not expose their CID. A local latest-CID map would recreate the
cross-device defect, so these objects are not silently presented as migrated. After deploying the
updated complete suite, the owning participant must explicitly upload/replay the intended version and
approve the prepared reference transaction in MetaMask. Old chain history and local files stay intact.
There is no safe automatic backend-signed migration because the backend does not own stakeholder
wallets. Unfinished/retry-only state remains local and is never returned as blockchain-confirmed data.

## Local dependencies intentionally retained after Phase 2

This phase removes normal runtime dependency on local **secret key sources**, not all local state.
The active `TRACECHAIN_DATA_DIR` still contains or may create:

- `applications/company-metadata.json` and `applications/documents.encrypted.json`: legacy/cache
  application records and legacy encrypted attachments.
- `issuance/company-role.json`: issuance/activation retry journal and compatibility cache; confirmed
  credential bytes are registry-CID recoverable.
- `issuance/ingredient-batches.json` plus `.attachments`: unfinished registration/upload state and
  compatibility cache; confirmed batch metadata and referenced certification files are recoverable.
- `issuance/production-flow.json`: unfinished transaction/retry state and compatibility cache;
  confirmed product/evidence content with chain CIDs is recoverable.
- `issuance/product-credentials.json`: retired; no runtime reader/writer or repository remains.
  Product orders attach the original Manufacturer-held Batch VC and retrieve confirmed evidence
  from its chain-anchored encrypted reference. Existing files are preserved, not migrated or deleted.
- `issuance/custody-receipts.json`: unfinished receipt preparation/retry state and compatibility cache;
  confirmed CID-backed receipt evidence is recoverable.
- `orders/*.json` or equivalent order/private-record journals: unfinished operations, idempotency and
  legacy records without contract references. Confirmed records with new event/state CIDs do not depend
  on these files for discovery.
- `didcomm/state.json`: DIDComm requests, responses and delivery state.
- `didcomm/backend-agents.json`: backend DIDComm agent identities and encrypted messaging keys. These
  remain separate files; back them up with the issuer data and environment secrets.
- `veramo/public-data.json`: public DID/key metadata.
- `veramo/public-data.credentials.encrypted.json`: encrypted Veramo credential/presentation cache.
- `holder/*.json`: explicit development/operator credential exports, including the bootstrap Admin
  credential when generated.
- `keystore/initialized.json`: historical runtime-keystore guard, preserved but no longer used.

Tests and development scripts may create additional temporary/export JSON files. Deployment journals,
contract artifacts and the Hardhat encrypted deployment keystore remain separate contract-tooling
state. Do not delete or move any of these as part of the Admin-keystore migration.

## Manual two-instance check on Windows

Use the same root `.env` deployment configuration on both processes, but separate data directories
and ports. Configure the same original backend secrets and restore matching Veramo files into both
data directories before startup. There is no runtime Admin unlock.

```powershell
# Terminal A
$env:TRACECHAIN_DATA_DIR = '.tracechain/device-a'
$env:PORT = '4000'
npm run dev:api
```

```powershell
# Terminal B
$env:TRACECHAIN_DATA_DIR = '.tracechain/device-b'
$env:PORT = '4001'
npm run dev:api
```

Point one Vite session at API A to create and confirm a record. Then restart Vite with
`VITE_API_BASE_URL=http://localhost:4001`, or use a second checkout/browser configured for API B. Configure B with the original secrets and matching issuer files, then sign in with the same participant wallet and open the confirmed record. Verify
its metadata and authorized image/document load. Stop and restart B and repeat; confirmed views must
recover without copying A's business JSON. Never delete the keystore, workflow journals or IPFS pins
for this check. If the browser origin differs, add it to the configured frontend origin.

## Company: retrieve the same VC in a fresh browser

1. Open a fresh browser/profile; connect the same company MetaMask wallet and sign SIWE.
2. Open **Company → Company identity**. The API reads that wallet's current registry CID, downloads its
   encrypted envelope through `IPFS_GATEWAY_URL`, decrypts it and checks its hash/wallet binding.
3. Select **Verify My Credential** for the existing cryptographic and current on-chain checks.

This does not need a VC upload, vault password, old browser storage or holder-key kit. Losing a browser
does not reissue the credential. Gateway failure does not silently fall back to a local cached payload.
The normal deployed content store supports remote retrieval; legacy injected test stores may use
their explicit encrypted-payload adapter. The identity response exposes selected fields, not raw VC JSON.

## Holder: sign a new presentation

Holders sign with the same MetaMask account on any device. Older Ed25519 recovery kits can no longer
be used to sign in the web app; such a credential needs a wallet-bound replacement from its issuer.
Presentations already signed with those keys still verify. Keep old kit files if you may need them
with an earlier version of the app.

## Scope and verification

Live read-only testing on 2026-11-16 retrieved/decrypted **41** pinned credentials and matched
their issuance-journal hashes and wallets; **4** non-IPFS/unsupported references were skipped.
The local legacy Veramo store was migrated and its public metadata file was checked to contain
zero credential/claim/presentation/message collections. The earlier Admin export/verify UI has
since been removed; historical backup files remain intact.

- Storage tests retain encryption/retrieval, wrong-key, ciphertext-tampering and gateway checks.
- Regression tests check that the retired backend-key endpoint returns 404 and audit exports
  remain visible without backup controls.
- Real SIWE signatures from the same wallet in two fresh sessions retrieve and verify the same signed
  Company VC using simulated Pinata HTTP and real AES-GCM, without a local credential journal/cache.
- A separately restored holder kit signs an SD-JWT presentation; wrong holder, challenge, recipient,
  hidden-required-claim and tampering checks still reject it. Retrieving credential bytes alone is insufficient.
- Live retrieval results above are historical read-only checks, separate from automated tests.

Legacy `local://` applications are no longer resolved or assessed; the Admin list reports them as unavailable. Additional-evidence
records can use the existing applicant-signed resubmission method. Pending applications require an
Admin evidence request first. Approved, rejected and withdrawn records cannot be rewritten under the
current contract; changing that historical-reference policy requires a new contract design and
redeployment, not applicant impersonation.

Phase 2 changes contract bytecode and therefore requires a new complete, consistently wired deployment;
it does not rewrite historical chain data, deploy, reset a chain or change configured addresses by
itself. Catalogue media remains encrypted and authenticated; public unencrypted media/video publishing
is not introduced. New registration documents still resolve through the signed application manifest.
Only the confirmed applicant or current authorized Admin can list/download them. Old filename-only
registrations require applicant reattachment and old media/private journals without a chain CID require
an authorized replay; their original records and hashes remain preserved.

The repository's Sepolia commands use the `tracechain-v4` Ignition journal. The configuration step
checks the content-reference getters before updating `.env`; older deployment journals remain
untouched.

## 2026-12-06 cleanup checkpoint

The runtime no longer constructs or reads `issuance/access-grants.json` or
`issuance/ingredient-order-credentials.json`. Access Grants and per-order Ingredient VC issuance
are removed; Ingredient orders resolve existing batch evidence through BatchRuntime. Existing
ignored files are preserved as user artifacts, not recovery prerequisites or compatibility sources.
Veramo metadata/private keys/encrypted credential stores and DIDComm identities/state remain intact.
Other mixed business journals still require the remaining separation/recovery work in
`tasks/plan.md`; this checkpoint does not certify the full storage refactor complete.

Confirmed evidence request/response and custody receipt private reads use their anchored CID
when remote retrieval is configured. Local workflow or receipt payloads do not rescue a failed
download. Broad order enrichment uses `CustodyOffers` exact-reference and bounded on-chain
discovery (concurrency cap `8`), isolating unavailable offers instead of scanning local
custody-offer records.
Modern evidence preparation writes no local record before wallet confirmation. A retry after
confirmation reads the chain CID; verification and acceptance re-check the signed presentation
without a local verification flag. On a page reload, review the presentation again before
accepting it. Older compatibility evidence flows still use their existing journal.

Approval now authorizes Distributor delivery without another seller transaction. Product approval
and custody reservation commit or revert together. Recover confirmed approval/assignment from chain
state and existing content references after restart; do not repeat approval because a view is stale.
The API requires `supplierManagementPolicy() = 2`. No live deployment or data reset was performed.

Modern manifest-based application and Company Role views now bypass local metadata/issuance journals.
Application preparation uploads encrypted content without persisting a preconfirmation company cache.
Receipt journals serialize writes across same-process instances and resume after explicit operator
repair; corruption is not silently replaced. Product VP requests carry an anchored process order so
recurring live authorization does not scan order history. Remaining journal/fallback cleanup is listed
in tasks/refactor-inventory.md; these changes do not certify complete business-data recovery yet.

2026-12-06 follow-up: shared confirmed order/listing/catalogue-media content reads use their exact
chain CID, hash and deployment/record/owner binding. They bypass local private-record JSON and no
longer decrypt a local fallback. Missing references on optional historical metadata remain unavailable;
required reads fail with a named error. A corrupt journal cannot block a confirmed image. Hash checks
precede JSON parsing; missing content, tampering and invalid format fail closed. Other local-only
consumers (including pending operation and older coordination lookups) still require cleanup.
Location aliases and the organisation profile were subsequently migrated as described below.

Deployment configuration now requires CompanyProofRegistry alongside the other suite addresses,
checks its StakeholderRegistry wiring and verifies atomic seller approval policy 2 before writing
`.env`. Configuration preserves the existing `TRACECHAIN_DATA_DIR`; it does not relocate issuer keys
or business files. `npm run configure:sepolia -- --deployment-id=<id>` forwards an explicit journal ID.
The source defaults to a new `tracechain-v4` journal so the changed bytecode does not reuse v3 state.
These script changes do not deploy or change configuration until the user runs them.

The verified stakeholder directory has no issuance-repository dependency. Its names are recovered
from confirmed signed application manifests and cross-checked against current registry authorization.
A failed authoritative listing returns a retryable directory error, not an empty success. Company
issuance journals still have other consumers pending removal; this does not certify all JSON cleanup.

## Organisation and location reference migration ? 2026-12-06

- Administrator organisation name/logo: current `getCompanyBranding(admin)` CID/hash plus encrypted
  `{displayName,logo}` bound to the organisation record, owner, chain and Orders deployment.
- Company location label/address: current `locationDetailsHash` and `locationDetailsCid`, with
  `updateLocation` changing only those references. Original `LocationRegistered` events and owner
  records remain intact. Current metadata reads do not consult local alias/original JSON payloads.
- Both edits upload immutable encrypted content for preparation, persist no private local record,
  and require one owner wallet transaction. Expected-hash checks prevent stale overwrite on-chain;
  the API rejects stale forms before upload. Identical confirmed retries return COMPLETE without
  another upload or signature. Rejected/unmined transactions do not change reads or published UI.
- Organisation and location screens handle mined-but-unavailable refresh without offering a second
  save. The final profile GET preserves confirmation state even if storage fails after mining.
- Initial company-site prefills use the latest approved own signed manifest. Recognized `local://`
  applications supply no prefill and do not block current location management. There is no local JSON
  fallback. Modern invalid/missing/decryption failures remain errors.
- A fresh service with no business journal resolves confirmed profile/location references using the
  original content store. Missing pins, modified content and wrong owner/record/deployment bindings
  fail closed. Tests use controlled content-store fixtures; live provider/key/device
  recovery remains part of final acceptance. Actual recovery requires original keys and retained pins.
- Preserve old profile/alias files. Their unanchored versions are unsupported by this source and are
  not silently replayed or deleted. Re-enter/confirm an intended version against the new suite.

This is an ABI change requiring a matching full deployment: branding policy 2, location metadata
policy 1. Configuration verifies both. Source runtime bytecode is Orders 24,530 and Stakeholder 14,187
bytes; Orders has only 46 bytes below the Ethereum 24,576 limit. The existing size gate remains strict;
remaining legacy removal must free space before further growth. No live deployment was performed.

Location-reference getters use the existing verified Multicall allowlist. A controlled transport
regression measured 80 logical getter calls becoming 4 mock RPC transports (one runtime-code check and
three bounded aggregates of 32/32/16). This is a transport-count fixture, not live latency or whole-flow
performance certification. The same pending failure/recovery/gas acceptance gates remain open.

### Current company logo fallback boundary (2026-12-06)

The current company branding read uses the confirmed StakeholderRegistry branding reference or the
logo in the approved signed application manifest. A locally staged application-logo record is not
a current branding source, even if its legacy application ID matches the company's identity. The
legacy Admin application-review endpoint still exposes that staged record to the administrator for
old `local://` submissions on its original backend; it is not a fresh-backend recovery guarantee.
No existing local file was deleted.

Ingredient and Product catalogue discovery read their current registry encrypted CIDs directly
and check the content hash, batch binding and Ingredient Supplier wallet. They no longer read the
local Ingredient workflow or `products` private-record copy for this metadata. A cold backend therefore needs the original content key and live pin; a missing pin is
reported as unavailable. The encrypted-envelope cache can serve subsequent matching CID reads,
but no local business JSON is used as a recovery substitute. Other Product and Ingredient consumers
are still tracked separately in `tasks/refactor-inventory.md`.

Ingredient batch lists, certification downloads, Product presentations and confirmed production
transfer retries likewise use the chain CID and encrypted IPFS. Ingredient credential-only drafts are
discovered through the incremental Credential Registry event index, then rebuilt from the on-chain
credential and encrypted CID only after signature, wallet, status and metadata bindings verify.
Missing or corrupt ingredient cache files therefore do not hide confirmed drafts; corrupt bytes are
backed up before rebuilding. Local issuance records remain a rebuildable cache and a legacy
credential-ID discovery aid.
On-chain custody offer preparation no longer writes a preconfirmation private journal, and
confirmed offer reads use encrypted IPFS. The modern proof inbox skips the local evidence-file
scan when the shared proof registry is available. A cold read may require an IPFS download;
missing or mismatched content fails visibly. Existing SSI, DIDComm, receipt drafts and older
coordination/issuance adapters still have their documented local storage requirements.
Shared certification documents disclosed through an Ingredient VP also load from the verified
presentation's CID and validate the disclosed document hash; a local attachment record cannot
replace those bytes or hide an unavailable pin.
Retailer Product-source evidence options read both Product and linked Ingredient metadata from
their confirmed registry CIDs. Missing or mismatched linked Ingredient content fails that option
load explicitly; it is not silently replaced from a local Ingredient workflow file.
Modern approved Company Role issuance/status retries now resolve the Stakeholder credential CID,
verify the signature and application/role/expiry binding, and require no issuance journal.
Pending approval attempts are not saved as confirmed credentials. The Admin bootstrap path and
older credentials without remote retrieval retain their explicit local requirements. An expired
registered credential reports inactive from its bound chain state without treating the expired
signature as a storage outage.
