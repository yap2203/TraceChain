# Refactor deployment checklist

Status: preparation only. Remaining source, recovery, performance and integrated acceptance work is
tracked in [todo.md](todo.md); actual deployment remains with the user. Do not treat this checklist as
certification that the entire refactor is complete.

## Preserve existing state

Keep existing `.env`, Ignition journals, issuer public/private Veramo stores, DIDComm identity stores,
content-encryption keys and IPFS pins backed up outside source control. Do not print or commit their
contents. Do not remove the user's business files to test recovery. A fresh contract deployment does
not migrate old business formats, and the original encryption/issuer material remains necessary.
Configuration preserves `TRACECHAIN_DATA_DIR` instead of resetting it to `.tracechain`.

## Local acceptance before cutover

Complete the unchecked gates in `todo.md`. Run root `npm.cmd run typecheck` and `npm.cmd run build`,
the contracts workspace build and relevant full test suites. Confirm generated ABI and wiring match
the deployed source. Verify the complete Ingredient and Product custody/approval/dispatch/receipt
flows, original-holder process VP disclosure, and fresh-backend recovery with the original keys/pins.
Use an isolated empty business/cache directory for the recovery demonstration; preserve real files.
Record gas and bytecode results and test failures. Contract tests deploy only an isolated local suite.

## User-run Sepolia deployment

1. Stop the API and web application during cutover. Check the intended Sepolia RPC, administrator
   wallet and funded deployment account through the existing Hardhat keystore configuration. Keep
   keys outside this repository. Use the existing keystore flow; do not export wallet private keys.
2. From the repository root run `npm.cmd run deploy:sepolia`. The default is the new
   `tracechain-v4` Ignition journal. Retain previous journals. Resume a failed deployment with the
   same deployment journal after resolving its failure; do not reset the journal blindly.
3. The existing workspace postdeploy hook runs configuration after successful deployment. If
   configuration needs retry, run `npm.cmd run configure:sepolia`. An explicit completed journal can
   be selected with `npm.cmd run configure:sepolia -- --deployment-id=<id>`.
4. Configuration checks chain ID, code at every required suite address, contract-to-contract wiring,
   CompanyProofRegistry, atomic seller approval policy 2, branding policy 2 and location metadata policy 1, then derives the event start block from
   the successful registry creation receipt. It rejects incomplete/mixed/old suites before updating
   `.env`, detects concurrent file changes and atomically replaces the configuration file. It does
   not send a transaction. Preserve all encryption/issuer settings and the selected data directory.
5. Restart API and web. Reauthorize/rebootstrap the intended administrator using the existing
   documented flow as required by the new registry. Re-register development companies and batches
   against the new suite; do not copy old registry credentials into new business state.
6. Check the health endpoint, wallet network, verified company authorization and both full business
   flows. Confirm the Manufacturer remains the Product Batch VC holder and private fields appear
   only after its requested selective VP. Register the Batch VC from batch details when needed;
   per-order registration and revocation endpoints are removed.

## Recovery if cutover fails

Stop the applications. Restore the previous environment configuration and use its matching contracts,
application version, original issuer stores and encryption keys. Never mix old addresses with new
ABIs or delete old journals/pins to force startup. A deployment or configuration failure does not
justify resetting unrelated user files. Keep transactions already mined on the new deployment in its
journal so the operator can inspect and resume them.

## Verified preparation versus unverified operations

Local contract tests verify current approval-policy acceptance and rejection of old/unavailable
providers. Source checks require CompanyProofRegistry and preserve the configured data path. Actual
Sepolia deployment, postdeploy environment updates, real wallet/device flows and live IPFS retention
are not executed by this checklist.

Profile/location continuation changes require the new matching suite even if an older suite already
reported atomic approval policy 2. Configuration checks the metadata policies too. Old local profile
and alias data are preserved but not automatically replayed; owners confirm intended new versions.
After legacy selector removal (`propose`, `allocate`, `dispatch`, `receiveIngredient`, `getShipment`,
`getOrderShipments`), `SupplyChainOrders` runtime bytecode is **18,182 bytes** (6,394 bytes below
the 24,576-byte EIP-170 limit). All local acceptance gates pass; live Sepolia deployment, real
MetaMask/camera/device flows, and live IPFS pinning remain user-run operational steps.
