# Deployment guide

Local setup is in the [README](../README.md#set-up-tracechain). This guide covers contracts, providers and
hosting. Never paste keys into source files, chat or `VITE_` variables.

## Setup order for one organisation

1. Set `TRACECHAIN_ECOSYSTEM_ID` and `TRACECHAIN_ECOSYSTEM_NAME` in `.env`. Choose the ID once.
2. Deploy the contracts (`npm run deploy:sepolia`). The deploying wallet becomes the Ecosystem Authority.
3. Configure. Deploy runs this automatically, but only for the ID `tracechain-v3`; after changing the
   ID, run the explicit command in the note below.
4. For a new data directory only, create the issuer with `npm run ssi:bootstrap-admin`.

Product credentials need contracts that include the `Product` type. A suite deployed from earlier code
must be redeployed under a new deployment ID (see below); `tracechain-v3` stops at reconciliation.

## Contracts on Sepolia

> `deploy:sepolia` and `configure:sepolia` use the Ignition deployment ID `tracechain-v3`. Running
> deploy again **resumes** it: with unchanged contracts it deploys nothing, and with changed contracts
> Ignition stops at reconciliation. For a new suite, back up `.env`, change the ID in
> `packages/contracts/package.json`, deploy, then run
> `npm run configure:sepolia --workspace @tracechain/contracts -- --deployment-id=<id>`. The automatic
> configure step after deploy passes no ID, so it reads `tracechain-v3`; this command must follow it. The
> root `npm run configure:sepolia -- --deployment-id=<id>` form drops the option. Never copy addresses into `.env` by hand. A
> working suite already configured in `.env` needs no deployment.

1. Store a funded, dedicated deployment key in Hardhat's encrypted keystore.

   ```powershell
   npm exec --workspace @tracechain/contracts -- hardhat keystore set SEPOLIA_PRIVATE_KEY
   ```

2. Set `CHAIN_ID=11155111`, `CHAIN_NAME=Sepolia` and `CHAIN_RPC_URL` in `.env`.
3. Deploy.

   ```powershell
   npm run deploy:sepolia
   ```

4. `npm run configure:sepolia` verifies the deployed contracts and writes their addresses,
   `CHAIN_EVENT_START_BLOCK`, `TRACECHAIN_DATA_DIR` and `BOOTSTRAP_ADMIN_WALLET` into `.env`.
5. Check that every `*_ADDRESS` value belongs to the same deployment, then restart the app.

Companion deployment: `ignition/modules/CompanyProofs.ts` adds `CompanyProofRegistry` to an existing
`StakeholderRegistry`.

### If a deployment stops

- Run the same command again. Do not use `--reset` or delete the deployment folder.
- `in-flight transaction limit reached`: wait for the pending transaction, then rerun. Do not send other
  transactions from the same wallet.
- `HHE10410`: a send reserved a nonce without saving its hash. Check the wallet's confirmed and pending
  nonces. If the transaction exists, use the suggested `track-tx` command. Only if the nonce is
  confirmed unused, back up the journal and `ignition wipe` that single step.

## Local Hardhat chain

```powershell
cd packages/contracts
npx hardhat node --chain-id 31337
```

In a second terminal in the same folder:

```powershell
npx hardhat ignition deploy ignition/modules/TraceChain.ts --network localhost
```

Put the addresses in `.env` with `CHAIN_ID=31337`, `CHAIN_RPC_URL=http://127.0.0.1:8545`,
`CHAIN_EVENT_CONFIRMATIONS=0` and `RPC_MULTICALL_ENABLED=false`. Use a separate `TRACECHAIN_DATA_DIR`.
Hardhat's test keys are public: never fund them on a public network.

## RPC providers

`CHAIN_RPC_URL` alone is enough. It is visible to the browser, so use a domain-restricted key. The API
can also use backend-only endpoints:

| Variable                  | Use                                      |
| ------------------------- | ---------------------------------------- |
| `CHAIN_RPC_PRIMARY_URL`   | First choice for reads                   |
| `CHAIN_RPC_SECONDARY_URL` | Used when the primary fails or throttles |
| `CHAIN_RPC_EMERGENCY_URL` | Optional last resort                     |
| `CHAIN_LOG_RPC_URL`       | Event logs                               |
| `CHAIN_LOG_FALLBACK_URL`  | Backup for event logs                    |

- Keep `CHAIN_EVENT_START_BLOCK` at or before the first deployment block, or history is missed.
- If a provider limits batches, set `RPC_BATCH_MAX_COUNT=1`.
- `.env.example` lists the pacing, retry and timeout settings.
- These variables do not change how MetaMask sends transactions.

## IPFS storage

Files are encrypted before upload. `IPFS_UPLOAD_PROVIDER` chooses the uploader.

**Filebase**

```dotenv
IPFS_UPLOAD_PROVIDER=filebase
FILEBASE_ACCESS_KEY_ID=<access key id>
FILEBASE_SECRET_ACCESS_KEY=<secret access key>
FILEBASE_IPFS_BUCKET=<ipfs bucket name>
IPFS_GATEWAY_URL=https://ipfs.filebase.io/ipfs
```

Use an **IPFS** bucket and S3 access keys. An explicit `IPFS_GATEWAY_URL` overrides the default, so
change an old gateway value if needed. The public gateway suits testing only.

**Pinning API** (the default when `IPFS_UPLOAD_PROVIDER` is unset): set `IPFS_PINNING_API_URL`,
`IPFS_PINNING_TOKEN` and `IPFS_GATEWAY_URL`.

Changing provider does not move old files. Keep old content pinned and reachable. The gateway request
sends no authentication header.

## Per-transport RPC log

To see exactly which RPC calls a slow page makes, set `RPC_TRANSPORT_LOG=1` on the API service and redeploy.
Load the page once, then copy the `[rpc-config]`, `[rpc-read]` and `[rpc-transport]` lines from the logs and unset
the variable. Each `[rpc-transport]` line has the request id and route (`req`, `label`), its order (`n`),
`startOffsetMs`, `queueWaitMs`, `durationMs`, `activeAtStart` (transports already running when it started),
retry `attempt`, and the calls it carried: method, function signature (raw 4-byte selector if the function is not in
the Multicall allow-list), target contract, block, and a short `h` hash so repeated identical reads can be counted.
`[rpc-read]` lines show the logical contract read and its top application callers. Calldata, arguments, results,
URLs and keys are never printed. Routes outside the orders router (production-flow, ingredient-batch,
custody-transfer) and background work appear with label `background`. Never leave it on permanently.

## Order-read benchmark

After deploying the benchmark command, run it in **the API service's Render Shell**, from the repository root:

```bash
npm run benchmark:orders -- --order-id <existing-0x-order-id> --samples 3
```

Use an existing order ID from its detail URL. The command reads the configured Alchemy and Infura
endpoints, checks chain ID/code and uses the same confirmed block, ABI and order on both. It neither
changes provider settings nor requires a session, signer or transaction. URLs, keys, calldata,
decoded order data and raw errors are not printed. Share only the resulting JSON report.
The command uses the API's compiled output, so it also works when development-only `tsx` is omitted.
For a local dry run, build the shared/SSI/API workspaces first, then use `--help` without RPC calls.

- `rawUnbatched`: individual RPC latency (median/p95), with hidden ethers retries disabled.
- `configuredOrderReads`: the same four real order/item/decision/received-quantity reads through the
  existing queue, pacing, retry and Multicall settings, first versus repeat rounds.
- `aggregationConfirmed`: true only when the existing bytecode-verified Multicall implementation
  successfully decodes an aggregate containing multiple reads. A flag alone is not proof; check
  `multicallBatches`, `multicallReads` and `transports`. Verification adds a first-use code read.
- `queue`: configured pacing plus concurrency waits. `backoff`: retry delay, kept separate from
  transport time (`rpc`). Failed scheduled attempts contribute timing too. Durations are sums and
  overlap concurrent work; do not add RPC/queue/scan durations to derive elapsed wall time.
- `tenBlockLogScans`: bounded real log requests, not a full historical scan or the application's
  incremental event index. Samples are bounded (default 3, maximum 10); failures stop further probes
  in that phase rather than repeatedly hitting quota limits.

This command measures public contract reads from the backend host, **not authenticated HTTP page
latency**, IPFS or company-authorization cost. For actual page loading, capture the existing
`Server-Timing` response header on an authorized order-list request for initial load, revisit and
explicit refresh. It includes total `orders`, transport `rpc`, `queue`, `backoff`, `scans`, `ipfs`
and endpoint labels. Never share the Cookie/Authorization headers or a complete HAR.

Do not choose a primary from local timings or provider reputation. Compare correct matching
responses, rate limits/retries and p95 first; prefer the faster stable endpoint only after the
deployed report is available. Keep current pacing until measurements establish headroom. The
small bounded scan does not establish a provider's maximum historical log range or sustained quota.

## Hosting settings

- Web app: set `VITE_API_BASE_URL`, `VITE_PUBLIC_APP_URL`, the `CHAIN_*` public values,
  `CUSTODY_TRANSFER_ADDRESS` and, if different, `VITE_CHAIN_RPC_URL`. Rebuild after changing them.
- API: set `NODE_ENV=production`, `FRONTEND_URL`, `SIWE_DOMAIN`, `SIWE_URI` and
  `VITE_PUBLIC_APP_URL` to the exact HTTPS web address, plus all server secrets. Restart after changes.
  With `NODE_ENV=production` the API refuses to start if `FRONTEND_URL`, `VITE_PUBLIC_APP_URL` or
  `SIWE_URI` is localhost or not HTTPS. In development (`NODE_ENV=development`, `npm run dev`) localhost is
  allowed, and the web app only builds phone QR codes for localhost while running in dev mode.
- In a production build each browser stays with the first wallet address that signed in or registered there
  (stored in that browser's local storage); another address is refused with a message. This is a browser-side
  guard against one MetaMask holding many company accounts: a different browser or device is a separate
  binding, and clearing site data resets it. The registry still allows one registration per address.
- Keep `TRACECHAIN_DATA_DIR` on persistent storage. It holds issuer files and workflow state.
- Sign-in sessions are held in memory and end when the API restarts.
- Back up the two secret keys and the data directory. See
  [storage and recovery](STORAGE_AND_RECOVERY.md).

## Troubleshooting

### RPC startup diagnostics

For `RPC_LOG_STARTUP_FAILED`, collect the preceding API log entries tagged
`[rpc-startup-validation]` from the same startup. Each reports only the endpoint label,
failed operation, failure category, recognized error/RPC codes and HTTP status when available.
Missing bytecode also includes the public contract address. URLs, headers, provider messages
and raw error/request objects are omitted.

Operations are `chain-id`, `block-number`, `contract-bytecode`, `eth_getLogs` and `stale-block`.
Categories distinguish authentication, rate limits, range limits, timeout/network failure,
wrong chain, missing code and stale blocks. For example, `logs-primary / eth_getLogs /
authentication / httpStatus: 401` identifies a rejected provider credential rather than a
contract failure. Share these diagnostic entries, not RPC URLs or secrets.

With `CHAIN_LOG_RPC_URL`, only that endpoint and the explicitly configured
`CHAIN_LOG_FALLBACK_URL` serve logs. A healthy ordinary-read primary does not replace a failed
dedicated log pool. Without a dedicated log URL, ordinary endpoints are checked for log support.
Startup still refuses to run when no validated log provider is available.

| Problem                                         | Fix                                                                        |
| ----------------------------------------------- | -------------------------------------------------------------------------- |
| `ERR_MODULE_NOT_FOUND` at API start             | Run `npm install`, then start again                                        |
| `authority identity is not configured`          | For a new data directory run `npm run ssi:bootstrap-admin`, then restart   |
| API stops on missing or mismatched issuer files | Restore the original files and keys. Do not create a new issuer            |
| HTTP 503 with `Retry-After`                     | RPC provider is busy. Wait, or add a second provider                       |
| HTTP 403 from the IPFS gateway                  | Check the gateway's access settings                                        |
| Wrong network in the browser                    | Match `CHAIN_ID` and `CHAIN_RPC_URL`, rebuild the web app, switch MetaMask |
