# Batch credential migration proposal

Status: **proposed; not implemented; approval required**. Current runtime behavior and documentation
describing it remain unchanged. No contracts, credentials, orders, keys or deployment settings have
been changed for this proposal.

## Findings from the current source

- IngredientBatchService already issues a Supplier-bound Ingredient Batch SD-JWT and registers its
  ID/hash/CID. IngredientRegistry.registerBatch commits that credential ID and checks its issuer,
  subject, type and validity. This is a real reusable batch credential, distinct from the later order VC.
- New Ingredient Batch issuance currently uses policyVersion 2, has Supplier wallet holder binding,
  and does not supply a signed ecosystem ID. Its signature cannot be retroactively given another
  ecosystem or another holder. Older versions need explicit compatibility handling.
- IngredientCredentialService creates another SD-JWT per approved order, including orderId,
  manufacturerWallet and allocatedQuantity. ProductCredentialService likewise signs orderId,
  requested quantity and a Retailer-bound credential. OrderCredentialService persists these by order,
  verifies the buyer binding and offers cancellation-related revocation/replacement behavior.
- ProductRegistry.Product has metadataHash/publicCid but no credentialId. Product creation does not
  currently issue a genuine Product Batch VC. CredentialRegistry can register type Product (4),
  including with the Manufacturer as subject; it does not require a Retailer subject.
- Product SD-JWT schemas/presentations explicitly require orderId and a wallet-bound cnf. The buyer
  presentation verifier and Distributor disclosure verification depend on that model. Replacing
  holderWallet with a different buyer would break security, not implement reuse.
- Distributor grants are already scoped by order, credential, grantee, confirmed carrier-assignment
  marker and access window. They can be extended without granting batch-wide access.
- Existing credential dispatch gates are API checks. ProductDelivery does not enforce a Product VC
  requirement on direct contract dispatch. Retaining that boundary is possible without redeployment;
  adding Solidity enforcement would be a separate approved contract change.

## Proposed signed batch schema

Introduce distinct, versioned formats; never reinterpret a per-order SD-JWT as a batch credential.
Product: `urn:tracechain:credential:product-batch:sd-jwt:v1`. Ingredient: a new batch format/version
with mandatory signed ecosystem/deployment fields, separate from the existing legacy schemas.

```ts
type BatchCredentialClaims = {
  credentialId: string; // signed ID with an explicit, deterministic registry-ID mapping
  credentialModel: 'batch-v1';
  ecosystemId: string;
  chainId: number;
  credentialRegistry: string;
  batchRegistry: string;
  batchKind: 'ingredient' | 'product';
  batchId: string;
  issuerWallet: string;
  batchReference: string;
  name: string;
  totalRegisteredQuantity: string; // integer base units, never order quantity
  unit: string;
  producedAt: string;
  expiresAt: string;
  ingredientLinks?: { batchId: string; quantity: string }[]; // products, from actual creation data
  // Existing type-appropriate optional claims only; no fabricated quality/certification claims.
};
```

The issuer DID, issuance time, expiry and SD-JWT integrity remain verified. The batch credential stays
issuer-custodied with issuer wallet binding, not buyer binding. Registry subject is the issuer wallet;
the signed batch ID plus the authoritative batch reference identifies the subject matter. There is no
orderId, buyer wallet, destination, ordered quantity or receipt assertion in this credential.

Full credentials/disclosures remain encrypted in the existing content store. Public chain fields
remain public regardless of selective disclosure; private documents are not added to the batch summary.

## References and transaction sequence

**New ingredients:** preserve the existing credential-registration → batch-registration workflow,
adding the versioned claims and verification. IngredientRegistry already anchors the credential ID.

**New products:** prepare/sign/store once, then include this reference in the encrypted, canonical
product metadata committed by ProductRegistry.metadataHash/publicCid:

```ts
type BatchCredentialReference = {
  model: 'batch-v1';
  credentialId: string; // registry bytes32 ID
  credentialHash: string;
  encryptedCredentialCid: string;
  credentialRegistry: string;
};
```

After the product creation transaction confirms, explicitly continue to register the already-prepared
batch VC in CredentialRegistry. Until registration/readback completes, show Product created / Batch
credential pending and refuse dispatch. A supported wallet batch may combine genuinely supported
steps; sequential fallback must remain explicit. Resume must reuse the same product, signed bytes,
hash, ID and expiry, never consume ingredients or upload/issue the credential again.

This uses existing contract methods for new batches; no new contract field or redeployment is
proposed for that path. The metadata field's name publicCid does not make encrypted private content
public. Product transferability still has its existing contract checks; the VC dispatch requirement
continues to be API-enforced, as it is today.

## Approval and attachment

Resolve the ordered batch's anchored credential and preview the currently permitted summary before
**Approve and attach batch credential**. Validate actual issuer ownership/DID, signed batch facts,
registry subject/type/hash/CID, ecosystem/deployment, signature, validity and current batch lifecycle.
Failed retrieval/decryption is unavailable; tampering/binding failure is invalid; neither is empty.

The existing confirmed order approval, its requested/proposed batch, and that batch's committed
credential reference form the durable association. Define the attached identity as:

```ts
type OrderBatchAttachment = {
  chainId: number;
  ordersContract: string;
  orderId: string;
  batchRegistry: string;
  batchId: string;
  credentialId: string;
  credentialHash: string;
  approvalTransactionHash: string;
};
```

Derive and validate this association from confirmed chain records and hash-checked content, including
on an API with an empty workflow directory. It is not a new independently mutable attachment journal.
Repeated reads/retries derive the same association. Approval is the attachment authorization for the
new model; do not offer a separate transaction merely to duplicate the reference. A historical order
or credential must not switch models merely because a new API version was installed.

If a legacy order does not identify an exact batch, or its batch has no suitable anchored credential,
return an explicit upgrade-required state. Never guess a batch, issue an order VC as fallback or call
an unapproved order attached. UI separation remains approval/attachment/dispatch/receipt, with
confirmation and syncing distinct from complete availability.

## Recipient access and selective presentations

- The authorized buyer verifies the issuer's batch evidence through the order association; it does
  not become the SD-JWT's cnf holder. Reuse the existing permitted business-summary field boundaries;
  do not add a new Manufacturer-to-Retailer field-selection policy or disclose all Supplier claims.
- Keep Manufacturer carrier grants order-scoped. A versioned grant includes order/deployment,
  batch credential ID/hash, assigned Distributor, assignment marker, fields, expiry and revocation.
  Grants for order A never authorize order B. Mandatory binding fields stay mandatory; ordered
  quantity comes from the order and is labelled separately from signed total batch quantity.
- Existing buyer-bound selective presentations stay under their legacy verifier. For new batch
  evidence, introduce a distinct order-authorized presentation envelope: issuer-signed batch proof
  plus the presenter's request-bound wallet proof and authoritative order/attachment authorization.
  Verify audience, challenge, expiry, request, presenter and order on every access. It must explicitly
  verify issuer-custodied batch binding, not disable an existing cnf/holder check or falsely claim
  the Retailer holds the Supplier/Manufacturer-bound SD-JWT.
- Scope partial disclosures to the authorized request. Never send the reusable full disclosure
  bundle, issuer keys or private registration documents to a browser. This new presentation format
  needs dedicated verifier/leakage tests before enabling it; legacy verification is not relaxed.

## Lifecycle and compatibility

Cancelling an order ends its attachment-based live access/grants according to current access rules;
it never invokes batch revocation. Issuer/Admin batch lifecycle actions affect all referencing views.
Current expiry, suspension, revocation, product recall and issuer authorization remain separate
checks. Historical delivery/receipt events remain facts after evidence expires; permitted historical
views label verification at present separately from recorded receipt, without extending access rights.

Keep existing per-order issuance stores and cryptographic formats unchanged as historical read-only
evidence. Remove their issuance/replacement prompts for new orders, including automatic ingredient
issuance after approval; do not silently create a legacy VC to make a new order work. Cancellation
must select the credential model before any revocation handler is considered.

Existing Ingredient VCs without signed ecosystem binding and existing products without a batch VC
need an explicit upgrade policy. An old signature cannot acquire new fields. This proposal does not
authorize rewriting their metadata or binding a replacement credential to existing records. Until a
separately approved upgrade is available, new-model orders on those batches fail closed with an
upgrade-required message; historical evidence/receipts remain available under existing permissions.
IngredientRegistry has no batch credential-ID replacement method. A permanent upgrade path for those
existing batches must be designed/approved separately rather than silently editing local journals.

## Implementation files after approval

- `packages/ssi/src/credentials/`: versioned batch issuer/verifier and order-authorized presentation
  verifier; preserve product-sd-jwt.ts and ingredient-order-sd-jwt.ts legacy validation.
- `packages/shared/src/`: batch reference/attachment/presentation schemas and mandatory bindings.
- `apps/api/src/modules/ingredient-batches/`: new-issuance schema and existing batch recovery.
- `apps/api/src/modules/production-flow/`: product metadata/reference, draft persistence,
  create/register continuation and receipt/readback recovery.
- `apps/api/src/modules/order-credentials/`, `ingredient-credentials/`, `product-credentials/`:
  attachment resolution, compatibility responses, model-specific lifecycle, scoped grants/presentations.
- `apps/api/src/modules/orders/`: summary discovery, approval preview and dispatch gates.
- `apps/api/src/app.ts`: wire versioned services without disabling legacy readers.
- `apps/web/src/features/orders/`: compact Batch credential section, preview, existing single timeline
  and next-action panel; remove new-order legacy issuance/revocation prompts.
- `apps/web/src/features/workspaces/manufacturer/batches/`, Supplier batch registration and
  `features/production-flow/`: creation progress/resume and correct quantities/presentation labels.
- SSI/API/frontend regression suites, README, USER_GUIDE, PRODUCT_CREDENTIAL_WORKFLOW, API/SSI docs
  and PROGRESS. Do not update current runtime instructions as though migration already happened.

## Rollout and approval checkpoints

1. Approve the schema, issuer-custodied presentation model, anchored-reference approach and legacy
   upgrade-required policy. This approval covers code changes, not live writes or record migration.
2. Implement new formats alongside read-only legacy readers and the full regression matrix below.
3. Dry-run capability checks: existing Product support, metadata references, exact batch binding,
   lifecycle reads and two isolated APIs. Report configured deployment capabilities without secrets.
4. Operator backs up encrypted stores, existing journals and recovery material. No key rotation.
5. Separately approve production rollout and any existing-batch upgrade plan. Do not mass-reissue,
   rebind old orders, replace IngredientRegistry references or require redeployment by assumption.
6. Demonstrate new batches/orders using approved operator wallet actions; only then update normal
   user instructions to the new model. Contract-enforced VC dispatch or old immutable-batch reference
   upgrades require another explicit contract/deployment approval if selected.

Required tests: two orders/one signed VC and upload; issuer/batch/type/ecosystem mismatch; tampering;
expiry/suspension/revocation/recall; buyer and carrier isolation; hidden-field leakage; carrier changes;
cancellation without shared revocation; dispatch refusal; historical receipt/read-only legacy evidence;
rejection, retry, reload, delayed indexing and partial creation/registration recovery. Count actual
issuance, uploads and writes. No mocked result should be reported as deployed verification.

## Work performed for this proposal

Read the attached requirements and inspected the implementation above. Added this reviewable plan
only. Runtime implementation and migration regression tests are intentionally pending schema approval;
no application tests or live transactions were run for this documentation-only change.
