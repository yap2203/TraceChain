# Operational permissions

Use **System Admin → Manage companies → select company → Operational permissions** to change
one company. Review the company, operation and impact, then confirm in MetaMask.

- **Deny** blocks the permission for this company, even when the role default allows it.
- **Inherit** removes the exception and follows the role default.
- **Allow** explicitly enables a role-compatible permission even when its role default denies it.

The table reads the saved override, role default and `hasPermission` result from the blockchain.
Allow cannot bypass suspension, company credential validity, ownership, stock or contract role checks.
Changes are not reported as successful until both the transaction receipt and matching override
readback succeed. During delayed readback, existing access stays visible. **Retry loading** resumes
reads (or checks an uncertain submitted transaction); it does not submit the change again.
Tracking is held in page memory; after leaving/reloading, inspect the transaction and refresh chain
state before making another change. No pending transaction is automatically submitted on reload.

## Available controls and their limits

| Company role | Compatible permissions                                                                  |
| ------------ | --------------------------------------------------------------------------------------- |
| Supplier     | `REGISTER_INGREDIENT`, `ISSUE_INGREDIENT_CREDENTIAL`                                    |
| Manufacturer | `REQUEST_EVIDENCE`, `REGISTER_PRODUCT`, `ISSUE_PRODUCT_CREDENTIAL`, `INITIATE_TRANSFER` |
| Distributor  | `INITIATE_TRANSFER`, `RECEIVE_TRANSFER`                                                 |
| Retailer     | `REQUEST_EVIDENCE`, `RECEIVE_TRANSFER`                                                  |

Both the UI and authenticated Admin transaction-preparation endpoints enforce this compatibility
policy. The contracts remain the final authority for each operation. The existing registry setters
are more general: an Admin using a direct contract call can still write settings outside this API
policy. Existing records and settings have not been rewritten.

`REGISTER_INGREDIENT` is **not a new-registration-only switch**. Inspection of IngredientRegistry,
SupplyChainOrders, IngredientDelivery and the Orders API confirms that it also gates listing/image
updates, archiving, Supplier order decisions/evidence/allocation/dispatch, delivery arrangement,
Supplier warehouse dispatch and rejected-goods return confirmation. Its impact appears beside the
control and in confirmation. Denying Supplier A does not change Supplier B or the role default.

`REGISTER_PRODUCT` also gates Manufacturer physical ingredient receipt in IngredientDelivery.
`INITIATE_TRANSFER` covers Manufacturer product seller/order actions and Distributor product dispatch.
`RECEIVE_TRANSFER` covers recipient receipt and multiple Distributor custody/delivery actions; denying
it may prevent another participant arranging or dispatching a delivery involving that recipient.
Ingredient/product credential issuance permissions also gate issuer lifecycle management.

`REQUEST_EVIDENCE` gates EvidenceRegistry requests and Manufacturer warehouse-ingredient requests.
Ordinary requests created through SupplyChainOrders and company-proof requests have separate role
checks; this permission must not be described as blocking every order or every evidence workflow.
The UI does not invent additional per-operation switches that the existing contracts do not enforce.

A genuinely new-registration-only restriction needs a separately enforced contract permission and
an approved contract change/deployment. No contract changes are included here.

## Role defaults

**Advanced settings** changes defaults for an entire role, with explicit role-wide confirmation.
Company Allow/Deny overrides take precedence. **Permission matrix** is read-only and shows actual
role defaults, not an individual company's effective access. Use Manage companies for normal access
control. URLs for the existing role/default and matrix pages remain supported.

## Validation

Focused API/frontend tests cover compatible controls, Admin authorization, confirmation, wallet
rejection, mined failure, uncertain submission, delayed readback and retry without duplicate signing.
Existing local contract tests cover company isolation, Allow/Deny/Inherit precedence, suspension and
credential restrictions, and denial of real ingredient writes. Deployed state, desktop/mobile visuals
and live wallet transactions require operator verification; no live transactions were submitted.
