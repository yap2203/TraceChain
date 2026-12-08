# TraceChain user guide

## Before you start

- Install MetaMask, switch to **Sepolia** and add test ETH to your company wallet.
- Open the web app and choose **Connect wallet**. Signing in costs no gas.
- Actions that change records open a MetaMask transaction. Wait for it to be mined before continuing.
- If you reject a transaction, nothing changes and you can try again.

## Register a company

1. Connect the company's own wallet and choose **Register a company**.
2. Fill in company and representative details, pick the role and upload the supporting documents
   (PDF, PNG or JPEG, up to 10 MB each).
3. Sign the application in MetaMask and submit it.
4. Sign in again later to check its status. If more evidence is requested, upload it and resubmit.

The role workspace opens after the System Admin approves the application and issues the credential.

## Pages by role

Some pages are grouped under one sidebar entry and shown as tabs.

### System Admin

| Page              | Use it to                                                     |
| ----------------- | ------------------------------------------------------------- |
| Applications      | Review documents, approve, reject or ask for more evidence    |
| Manage companies  | Check credentials, suspend or revoke, set company permissions |
| Role permissions  | Set the default permissions for each role                     |
| Permission matrix | Compare permissions across roles                              |
| Audit reports     | Review on-chain records and export them                       |

Approving a company takes two transactions: the approval, then the credential registration.

### Supplier

| Page                                    | Use it to                                   |
| --------------------------------------- | ------------------------------------------- |
| My ingredients                          | Register ingredient batches and check stock |
| Ingredient requests from Manufacturers  | Approve or reject requests                  |
| Send to custody / Stock at distributors | Move stock to a Distributor warehouse       |
| Shipments                               | Track deliveries                            |
| Evidence Exchange                       | Share selected claims, or ask for evidence  |
| Trace ingredients                       | See where your batches went                 |

### Manufacturer

| Page                                    | Use it to                                  |
| --------------------------------------- | ------------------------------------------ |
| Supplier ingredients                    | Browse ingredients and request a quantity  |
| Ingredient requests to Suppliers        | Follow your requests                       |
| Ingredients arriving                    | Scan the QR code and confirm receipt       |
| My products                             | Create product batches from received stock |
| Product requests from Retailers         | Approve or reject, choose how to deliver   |
| Products leaving                        | Track outgoing products                    |
| Send to custody / Stock at distributors | Move products to a Distributor warehouse   |
| Evidence Exchange, Traceability         | Verify evidence and trace batches          |

### Distributor

| Page                            | Use it to                                     |
| ------------------------------- | --------------------------------------------- |
| Profile & warehouses            | Register your warehouses first                |
| Custody offers                  | Accept or reject stock and arrange the pickup |
| Arriving at warehouses          | Scan and confirm what physically arrived      |
| Ingredients to Manufacturers    | Deliver ingredients                           |
| Products to Retailers           | Deliver products                              |
| Warehouse stock                 | Check the ingredients and products you hold   |
| Evidence Exchange, Traceability | Exchange company proof and trace batches      |

### Retailer

| Page                              | Use it to                                    |
| --------------------------------- | -------------------------------------------- |
| Browse products                   | Find a product and request a quantity        |
| Product requests to Manufacturers | Follow your requests                         |
| Products arriving                 | Scan the QR code and confirm receipt         |
| Products received                 | See your confirmed stock                     |
| Trace a product / Scan QR         | See a product's ingredients and custody path |

All company roles also have **Company identity** (your credential), **Profile & locations** and an
**Activity log**.

## A complete example

1. Admin approves a Supplier, a Manufacturer, a Distributor and a Retailer.
2. Each company adds its locations in its profile page.
3. Supplier registers an ingredient batch.
4. Supplier sends stock to a Distributor warehouse. Distributor accepts, collects and confirms arrival.
5. Manufacturer requests that ingredient. Supplier chooses Approve and attach VC, reusing its registered Ingredient Batch VC, and authorizes Distributor delivery in the same approval transaction. No separate release action is required.
6. Distributor delivers. Manufacturer scans and confirms receipt.
7. Manufacturer creates a product batch from the received stock and prints its product QR code.
8. Retailer requests the product from Distributor warehouse stock. Manufacturer chooses Approve and attach VC, reusing the registered Product Batch VC, and authorizes Distributor delivery with custody reservation in the same transaction. Distributor dispatch remains separate.
9. Distributor dispatches. Retailer scans and confirms receipt.
10. Anyone scans the product QR code to see the history.

## Evidence and privacy

- A request names the claims wanted. The owner reviews it and chooses what to share.
- Verifying evidence checks signatures and integrity. Accepting it is a separate business decision.
- Neither one moves stock.

## QR codes and phones

| QR code | Opens                                           | Sign-in      | Changes anything?                  |
| ------- | ----------------------------------------------- | ------------ | ---------------------------------- |
| Product | Public product history                          | Not required | No                                 |
| Receipt | The shipment or transfer waiting to be received | Required     | Only after you confirm in MetaMask |

- A phone cannot open your computer's `localhost`. Use a public HTTPS address (see the
  [deployment guide](DEPLOYMENT.md)).
- Without a wallet in the phone browser, choose **Open in MetaMask** and sign in there.
- If the camera does not work, upload a picture of the QR code or paste the link.

## Common messages

| You see                           | What to do                                                                 |
| --------------------------------- | -------------------------------------------------------------------------- |
| Wrong network                     | Switch MetaMask to Sepolia                                                 |
| Access pending, denied or expired | Check the application or credential status with the Admin                  |
| Service busy                      | Wait a moment and choose Retry. Do not resubmit a transaction already sent |
| Record not available to you       | Sign in with the wallet that is the intended participant                   |

## Reusable batch evidence

New product batches require explicit Batch VC registration after product creation. Use Continue to register Batch VC; rejection retries registration only. The batch detail page provides the same recovery control. An already-submitted registration offers Retry loading instead of another transaction. Approval of each order attaches the same batch credential ID after the confirmed decision is indexed. Total batch quantity and this order quantity are different values. Cancellation ends that order access; it does not revoke evidence used by other orders. Older batches without the new signed deployment bindings require an approved upgrade; new per-order credentials are not issued as a fallback.

### Saving organisation and location details

The administrator's Organisation profile and company location edits now save through MetaMask.
Review the edited name/logo or location label/address, confirm the one wallet transaction, then wait
for confirmed records to reload. A rejected transaction leaves the old details intact. If confirmation
succeeds but loading is delayed, use Retry loading/Refresh saved location instead of saving again.
If another edit changed the record, reload its latest version before editing. Updating location
metadata does not move stock or alter its original registration. Initial-site prefills require an
available signed approved application; otherwise enter the site explicitly.
