# TraceChain

TraceChain is a supply-chain traceability system. Companies register with a wallet, receive a signed
role credential, record ingredient and product batches on Ethereum, move goods between each other and
share evidence with selected claims only. Anyone can scan a product QR code to see its history.

## Roles

| Role         | Main tasks                                                                  |
| ------------ | --------------------------------------------------------------------------- |
| System Admin | Approves companies, issues role credentials, manages permissions and audits |
| Supplier     | Registers ingredient batches, answers requests, sends stock to custody      |
| Manufacturer | Orders ingredients, creates product batches, answers product requests       |
| Distributor  | Accepts custody, stores stock and delivers ingredients and products         |
| Retailer     | Requests and receives products, traces their history                        |

The [user guide](docs/USER_GUIDE.md) walks through each role.

System Admins can edit their presentation name and logo at **Organisation profile** (`/admin/profile`).
This changes workspace branding only, not signed credential names, authority DID, ecosystem ID or
permissions. The encrypted profile uses the existing API workflow storage; retain its persistent
data directory and matching encryption configuration when restarting or moving the API.

To restrict one company, use **Manage companies → select company → Operational permissions**.
Role defaults are under **Advanced settings**; company overrides can take precedence. Some existing
permissions cover several operations: denying ingredient registration also blocks specific existing
Supplier order/delivery actions. See [operational permissions](docs/ACCESS_CONTROL.md) for the exact
scope and transaction/retry behavior. No contract change is required for these existing controls.

After adding a company location, the profile waits for its confirmed location record before showing
success. Distributor warehouse setup has a second wallet transaction. If indexing is delayed, use
**Retry loading**; it does not register the location again. The page URL retains public transaction
references for reload recovery, with no private location details or session secrets.

## How it works

Sidebar and tab badges represent actions for the signed-in company. Operational workspaces load one
authenticated action summary after login, including destinations not yet visited. Counts reuse existing
event indexes and order snapshots; unavailable or updating counts are not shown as confirmed zeroes.
Returning to the app refreshes an aged summary without continuous polling. After a confirmed transaction,
bounded read-only reconciliation waits for the existing event-confirmation policy. Refreshing a handoff
keeps its detail view open; use **View shipment** to follow the resulting shipment.

- **Web app** (`apps/web`): React and Vite. Users sign in with MetaMask (Sign-In with Ethereum).
- **API** (`apps/api`): Express. It prepares unsigned transactions; MetaMask signs and sends them.
- **SSI** (`packages/ssi`): Veramo `did:ethr` issuers, JWT company credentials and SD-JWT ingredient
  credentials.
- **Contracts** (`packages/contracts`): Solidity on Ethereum Sepolia. The chain holds identities,
  permissions, lifecycle state, quantities, hashes and content references.
- **Storage:** private documents and credentials are AES-256-GCM encrypted before upload to IPFS.
  Local JSON files under `.tracechain/` hold workflow state and issuer files.

Wallet private keys never reach TraceChain. Scanning a QR code never moves goods by itself.

New Ingredient and Product Batch VCs are issued once per batch and reused by approved orders.
Product creation is followed by an explicit, resumable Batch VC registration transaction. Approval
attaches that existing credential through the confirmed order decision; it never issues another VC,
releases delivery or confirms receipt. Cancelling an order does not revoke shared batch evidence. [Product evidence and sharing](docs/PRODUCT_CREDENTIAL_WORKFLOW.md) explains
verification, Distributor grants, Retailer disclosure, retry/resume and API-only enforcement limits.

## Set up TraceChain

These steps create your **own** TraceChain on Sepolia. To join the existing one instead, see
[using the existing deployment](#using-the-existing-deployment).

### 1. Prepare what you need

- [Node.js](https://nodejs.org/) 22 or later (npm 10 or later) and Git
- MetaMask, switched to **Sepolia**
- Test ETH in a dedicated **Admin wallet** (enough to deploy about ten contracts and set them up) and
  in one wallet per company
- A Sepolia RPC URL, for example from Alchemy or Infura
- A [Filebase](https://filebase.com/) account with an **IPFS** bucket and its S3 access keys

### 2. Get the code

```powershell
git clone https://github.com/yap2203/TraceChain.git
```

```powershell
cd TraceChain
```

```powershell
npm ci
```

```powershell
Copy-Item .env.example .env
```

On macOS or Linux use `cp .env.example .env`.

### 3. Fill in `.env`

Run this twice to make two different secret keys:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Then change these lines:

| Line                         | Value                                                                       |
| ---------------------------- | --------------------------------------------------------------------------- |
| `CHAIN_RPC_URL`              | Your Sepolia RPC URL. The browser sees it, so restrict its key to your site |
| `VERAMO_KMS_SECRET_KEY`      | First generated key                                                         |
| `IPFS_ENCRYPTION_KEY`        | Second generated key                                                        |
| `IPFS_UPLOAD_PROVIDER`       | `filebase`                                                                  |
| `FILEBASE_ACCESS_KEY_ID`     | Your Filebase access key                                                    |
| `FILEBASE_SECRET_ACCESS_KEY` | Your Filebase secret key                                                    |
| `FILEBASE_IPFS_BUCKET`       | Your IPFS bucket name                                                       |
| `IPFS_GATEWAY_URL`           | `https://ipfs.filebase.io/ipfs`                                             |

Also set `TRACECHAIN_ECOSYSTEM_ID` (a short permanent identifier, at most 64 characters) and
`TRACECHAIN_ECOSYSTEM_NAME` (at most 120). Each deployment serves one organisation. The ID is signed
into Product Credentials. The API starts without these, but cannot issue or verify Product
Credentials until both are set.

Leave the contract addresses and `BOOTSTRAP_ADMIN_WALLET` as they are; step 5 writes them.

### 4. Build

```powershell
npm run build
```

### 5. Deploy the contracts

Store the Admin wallet's private key in Hardhat's encrypted keystore. Type it only at Hardhat's
prompt, and never put it in `.env`. The first time, Hardhat asks you to create a keystore password; it
asks for it again when deploying.

```powershell
npm exec --workspace @tracechain/contracts -- hardhat keystore set SEPOLIA_PRIVATE_KEY
```

```powershell
npm run deploy:sepolia
```

This takes several minutes. It then checks the contracts and writes their addresses,
`BOOTSTRAP_ADMIN_WALLET` and `CHAIN_EVENT_START_BLOCK` into `.env`. Continue only when it reports that
`.env` was updated. If it stops, see the [deployment guide](docs/DEPLOYMENT.md#if-a-deployment-stops).

### 6. Create the issuer identity

Do this **once** for a new data directory. Never run it to replace an existing issuer.

```powershell
npm run ssi:bootstrap-admin
```

### 7. Start TraceChain

```powershell
npm run dev
```

Wait for `TraceChain API listening on port 3000`, then open:

- Web app: `http://localhost:5173`
- API health: `http://localhost:3000/api/health`

If it does not start, see [troubleshooting](docs/DEPLOYMENT.md#troubleshooting).

### 8. Sign in as Admin

1. Choose **Connect wallet** with the same wallet that deployed the contracts. It is the System Admin.
2. Open **Manage companies** and choose **Connect Admin credential**.
3. Approve both MetaMask transactions.

### 9. Add companies

1. Switch MetaMask to another funded wallet and choose **Register a company**.
2. Sign in as Admin and approve it in **Applications** (two transactions).
3. Repeat for a Supplier, Manufacturer, Distributor and Retailer, each with its own wallet.

Then follow the [user guide](docs/USER_GUIDE.md#a-complete-example).

### 10. Back up

Copy `VERAMO_KMS_SECRET_KEY`, `IPFS_ENCRYPTION_KEY` and the `.tracechain/` folder somewhere safe and
private. Without them, existing credentials and encrypted files cannot be recovered.

### Using the existing deployment

The addresses in `.env.example` belong to the project's current deployment. To run against it, get the
original two secret keys and the `.tracechain/` folder privately from its owner, then:

1. Follow steps 1 and 2. You do not need to deploy anything.
2. In step 3, paste the owner's `VERAMO_KMS_SECRET_KEY` and `IPFS_ENCRYPTION_KEY` instead of generating
   new ones, and use the same `IPFS_GATEWAY_URL` as the owner. Leave `BOOTSTRAP_ADMIN_WALLET` empty.
3. Put the owner's `.tracechain/` folder in the repository root.
4. Follow steps 4 and 7.

Skip steps 5 and 6: a new issuer cannot replace the original one. Only the owner's wallet is its Admin.

### Environment variables

One root `.env` serves the API and the web app. [`.env.example`](.env.example) lists every setting with
comments. Never commit `.env`, and never put a secret in a `VITE_` variable.

| Group     | Variables                                                                                           |
| --------- | --------------------------------------------------------------------------------------------------- |
| URLs      | `VITE_API_BASE_URL`, `VITE_PUBLIC_APP_URL`, `PORT`, `FRONTEND_URL`, `SIWE_DOMAIN`, `SIWE_URI`       |
| Chain     | `CHAIN_ID`, `CHAIN_NAME`, `CHAIN_CURRENCY_SYMBOL`, `CHAIN_RPC_URL` (visible to the browser)         |
| Contracts | the `*_ADDRESS` variables, including `COMPANY_PROOF_REGISTRY_ADDRESS`                               |
| Identity  | `VERAMO_KMS_SECRET_KEY`, `TRACECHAIN_AUTHORITY_DID_ALIAS`, `BOOTSTRAP_ADMIN_WALLET`                 |
| Ecosystem | `TRACECHAIN_ECOSYSTEM_ID`, `TRACECHAIN_ECOSYSTEM_NAME`                                              |
| Storage   | `IPFS_UPLOAD_PROVIDER`, `IPFS_ENCRYPTION_KEY`, `IPFS_GATEWAY_URL`, `FILEBASE_*` or `IPFS_PINNING_*` |
| Data      | `TRACECHAIN_DATA_DIR` (default `.tracechain`)                                                       |

### Mobile QR login

On a separate frontend service such as Render's `tracechain-web`, set `VITE_CHAIN_RPC_URL`
to a browser-safe Sepolia RPC endpoint, then rebuild the frontend. It takes precedence over
`CHAIN_RPC_URL` on that build service. API-only RPC settings do not configure the browser wallet.
Restrict any browser-visible provider key; never use a privileged secret.

Choose **Mobile QR**, scan the fresh code with MetaMask, then approve the connection and login
signature. Each attempt starts a fresh phone pairing. The app allows up to three minutes;
MetaMask controls its own QR expiry and may end it sooner. Use **Try again** after expiry.

If a sign-in request is already open in MetaMask, approve or reject it there, then choose **Cancel**
and reconnect. Cancelling here does not dismiss a wallet prompt. Duplicate signing is blocked,
late cancelled results are ignored, and stalled transport cleanup has a five-second deadline.
Company authorization and the five-minute SIWE nonce expiry are unchanged.

## Development

After creating an ingredient or product request, Orders tracks confirmation separately from record
availability. While the confirmed event index catches up, existing rows remain visible and the page
shows **Request confirmed. Updating your orders…**. **Retry loading** only reads records; it never
resubmits the transaction. Public request/transaction references survive reload in this tab's
session storage, scoped by wallet, chain and Orders contract; they grant no access. Current filters
and pagination remain unchanged, with a notice when the request is outside that view.

For a read-only Alchemy/Infura comparison **from the API host**, use the
[deployed order benchmark](docs/DEPLOYMENT.md#order-read-benchmark). Local timings are not Render timings.

| Command                               | Purpose                                              |
| ------------------------------------- | ---------------------------------------------------- |
| `npm run dev`                         | Web app and API together                             |
| `npm run dev:web` / `npm run dev:api` | One at a time                                        |
| `npm run build`                       | Build all packages and apps                          |
| `npm run ssi:bootstrap-admin`         | Create the issuer for a new data directory           |
| `npm run ssi:export-admin-credential` | Export the Admin credential (development only)       |
| `npm run keys:restore -- ...`         | [Restore issuer files](docs/STORAGE_AND_RECOVERY.md) |

Restart the API after changing `.env` or the shared and SSI packages.

## Validation

| Command                  | Checks                                     |
| ------------------------ | ------------------------------------------ |
| `npm run typecheck`      | TypeScript in every workspace              |
| `npm run test:frontend`  | Web app tests                              |
| `npm run test:contracts` | Hardhat contract tests                     |
| `npm run test:orders`    | Order flow tests across API, web and chain |
| `npm run test:auth`      | Sign-in and session tests                  |
| `npm run test:ssi`       | Credential tests                           |
| `npm run format:check`   | Formatting                                 |

Other focused `test:*` commands are listed in [`package.json`](package.json).

## Frontend routes

| Area           | Routes                                                                                  |
| -------------- | --------------------------------------------------------------------------------------- |
| Public         | `/login`, `/register-company`, `/trace/product`                                         |
| Receipt (QR)   | `/receive/shipment`, `/receive/ingredient`, `/receive/transfer` (sign-in required)      |
| Role workspace | `/admin/...`, `/supplier/...`, `/manufacturer/...`, `/distributor/...`, `/retailer/...` |

Pages within each workspace are defined in
[`workspace-navigation.ts`](apps/web/src/features/workspaces/workspace-navigation.ts).

## Product Credentials

After approving a Retailer's product order, the Manufacturer registers a Product Credential
(SD-JWT) bound to the Retailer's wallet. The API refuses to prepare product dispatch until it is
registered and its stored evidence passes current cryptographic/binding checks on supported deployments.
This API-only gate does not prevent direct-contract calls. A revoked credential on a live order can be replaced unless the administrator revoked it; a suspended one
blocks dispatch. Source ingredients appear only as batch IDs. Records are kept in
`issuance/product-credentials.json` under the data directory; back it up with the other issuance
files. The order detail page lets the Manufacturer register, replace and revoke the credential and
shows the Retailer its verification checks and signed details.

Order details use one approval-to-receipt timeline, a compact item summary and a next-action panel.
Warehouse fulfilment omits pickup. Credential status stays separate from delivery; signed fields and
checks open under **View credential details**, and carrier field choices under **Manage shared fields**.
Company evidence, notes and identifiers are below the workflow in **More order information**.
Standalone shipment tracking retains its own timeline.

In Evidence Exchange, a company can request selected fields from a Retailer. The Retailer chooses
which optional fields to share; the requester verifies and then accepts or rejects. The requester can
read values only until the request deadline and not after rejecting. Order ID, product batch ID,
Manufacturer wallet and holder wallet are always shared.

| Method and path                                         | Caller                      | Purpose                                   |
| ------------------------------------------------------- | --------------------------- | ----------------------------------------- |
| `GET /api/product-credentials/:orderId`                 | The order's seller or buyer | Status, verification and permitted claims |
| `POST /api/product-credentials/:orderId/prepare`        | Manufacturer (seller)       | Issue or retry; returns the transaction   |
| `POST /api/product-credentials/:orderId/revoke/prepare` | Manufacturer (seller)       | Revoke after the order is dead            |
| `GET /api/product-credentials/:orderId/access-grant`    | Manufacturer (seller)       | Current carrier access                    |
| `POST /api/product-credentials/:orderId/access-grant`   | Manufacturer (seller)       | Choose the fields the carrier sees        |
| `POST .../:orderId/access-grant/revoke`                 | Manufacturer (seller)       | End carrier access                        |
| `GET /api/product-credentials/:orderId/shared`          | Assigned Distributor        | Chosen fields and verification            |

The Manufacturer can also grant the assigned Distributor access to chosen fields; quantity and unit
are always included. Access ends on revocation, cancellation, carrier or credential replacement, and
30 days after delivery. It cannot recall data already seen. Grants are kept in
`issuance/access-grants.json` under the data directory; back it up too.

New Company Role VCs use schema v3 (adds business address and ecosystem ID), so issuing one needs
`TRACECHAIN_ECOSYSTEM_ID`, `TRACECHAIN_ECOSYSTEM_NAME` and a verified application address. Older
credentials stay verifiable.

## Per-order Ingredient Credentials

The reusable batch-credential migration is not enabled yet. Its versioned SSI format is implemented,
but runtime batch creation, attachment and presentation paths still need integration; see the
[migration checkpoint](docs/BATCH_CREDENTIAL_MIGRATION_PLAN.md). Approval now records only the
decision: credential registration and delivery release require their own explicit actions.

After approving a Manufacturer's ingredient order, the Supplier registers an Ingredient Credential for
that order (SD-JWT, bound to the Manufacturer's wallet). On suites with Product Credentials the API
will not prepare pickup, dispatch or receipt without delivery until it is registered. Ingredient batch
registration accepts optional quality details, which appear only in this credential. Records are kept
in `issuance/ingredient-order-credentials.json` under the data directory; back it up with the other
issuance files. No new environment variable is needed. The web offers it on the ingredient order detail.

| Method and path                                            | Caller                      | Purpose                                  |
| ---------------------------------------------------------- | --------------------------- | ---------------------------------------- |
| `GET /api/ingredient-credentials/:orderId`                 | The order's seller or buyer | Status, verification, buyer's credential |
| `POST /api/ingredient-credentials/:orderId/prepare`        | Supplier (seller)           | Issue or retry; returns the transaction  |
| `POST /api/ingredient-credentials/:orderId/revoke/prepare` | Supplier (seller)           | Revoke after the order is dead           |

Run its tests with `npm run test:ingredient-credentials`.

## Optional Company Role VC Attachment

Participating companies can optionally attach their registered Company Role VC (`bytes32 credentialId` from `CredentialRegistry`, or `bytes32(0)` when skipped) to Orders, Road Shipments, Custody Positions, and Custody Transfers without duplicating VCs or CIDs. Attachment is independent per participating company and separate from holder-approved VP disclosure.

| Method and path                                          | Caller                    | Purpose                                                                          |
| -------------------------------------------------------- | ------------------------- | -------------------------------------------------------------------------------- |
| `POST /api/orders/prepare` (`attach-company-credential`) | Participating company     | Prepare `SupplyChainOrders.attachCompanyCredential` for Order, Shipment, or Pos  |
| `POST /api/custody-transfers/transactions/attach-credential` | Transfer participant  | Prepare `CustodyTransfer.attachTransferCredential` for Sender or Recipient       |
| `GET /api/orders/credential-vp`                          | Participant               | List Custody/Order VP requests (Company Role, Ingredient & Product Batch)        |
| `POST /api/orders/credential-vp/request`                 | Authorized requester      | Prepare `CompanyProofRegistry.request` for Company, Ingredient, or Product VP    |
| `GET /api/orders/credential-vp/:requestId/material`      | Credential holder         | Fetch SD-JWT presentation material for selective disclosure                      |
| `POST /api/orders/credential-vp/:requestId/respond`      | Credential holder         | Verify holder `TRACECHAIN_EIP712_VP_V1` + SD-JWT and prepare `respond` tx        |
| `POST /api/orders/credential-vp/:requestId/verify`       | Requester                 | Verify submitted VP against `CredentialRegistry` & prepare `review` acceptance   |
| `POST /api/orders/credential-vp/:requestId/reject`       | Credential holder         | Prepare `CompanyProofRegistry.review(requestId, true)` decline tx                |

## Smart contracts

Sepolia uses ten contracts: `StakeholderRegistry`, `CredentialRegistry`, `CompanyProofRegistry`,
`EvidenceRegistry`, `IngredientRegistry`, `ProductRegistry`, `CustodyTransfer` and
`SupplyChainOrders`, plus `IngredientDelivery` and `ProductDelivery`, which are created automatically.
Changing a contract requires a new deployment. Product credential support changed `CredentialRegistry`
and the `StakeholderRegistry` defaults, and optional Company Role VC attachment extended
`SupplyChainOrders`, `IngredientDelivery`, `CustodyTransfer`, `CredentialRegistry`, and `StakeholderRegistry`,
so suites deployed from earlier code must be redeployed to use them.
See the [contract reference](packages/contracts/README.md).

## Repository structure

```text
apps/
  web/          React web app
  api/          Express API
packages/
  shared/       Shared types and QR formats
  ssi/          Veramo agent and credentials
  contracts/    Solidity contracts, tests and deployment modules
docs/           Guides and reference
```

## Documentation

See the [deadline quality review](docs/QUALITY_REVIEW.md) for current findings, local measurements,
remaining limitations and safe release checks.

| Guide                                                    | Contents                            |
| -------------------------------------------------------- | ----------------------------------- |
| [User guide](docs/USER_GUIDE.md)                         | Using TraceChain, role by role      |
| [Deployment](docs/DEPLOYMENT.md)                         | Sepolia, RPC, IPFS, troubleshooting |
| [Storage and recovery](docs/STORAGE_AND_RECOVERY.md)     | What is stored where, backups       |
| [API reference](docs/api/README.md)                      | HTTP endpoints and QR formats       |
| [Self-sovereign identity](docs/ssi/README.md)            | DIDs and credentials                |
| [Smart contract notes](docs/smart-contracts/README.md)   | Order, delivery and custody rules   |
| [Ingredient creation](docs/INGREDIENT_CREATION.md)       | Ingredient form, claims and storage |
| [Disclosure policy](docs/DISCLOSURE_POLICY.md)           | Which claims can be shared          |
| [Wallet presentations](docs/WALLET_PRESENTATIONS.md)     | Wallet-signed evidence exchange     |
| [Custody offer workflow](docs/CUSTODY_OFFER_WORKFLOW.md) | Supplier to Distributor handover    |
