# Deadline quality review — 3 December 2026

Scope: current checkout, read-path performance, protected disclosures and transaction recovery.
This is a targeted review, not a penetration test or a certification of the deployed service.
No `AGENTS.md` was present. README, progress, deployment and storage/recovery guidance were reviewed.
No contract, dependency, secret, environment, deployment or business-record changes were made.

## Findings and decisions

| Priority / status                                  | Evidence and user impact                                                                                                                                                                                                                                                                                                  | Decision                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1, confirmed and fixed                            | `apps/web/src/features/blockchain/useOperationalData.ts`: a request started before a confirmed write could finish after its replacement and overwrite current rows, errors or loading state. Users could see old stock/status after a transaction. Three failing regression cases reproduced this before the fix.         | Only the current request publishes state; obsolete callers follow the current result. No extra requests, cache lifetime changes or authorization caching.                                                                                                                                                           |
| P2, confirmed and fixed                            | `apps/api/src/modules/orders/custody-offers.ts`: every offer in one list separately requested/decoded its registry's registration history. Two ingredient offers made two helper calls.                                                                                                                                   | Share one promise per batch kind within that authenticated list only. Direct details/actions and subsequent lists still recheck. Participant, deployment, integrity, registration-block, ownership and shipment checks remain. Errors still fail the request.                                                       |
| P1, documented limitation, not fixed               | `product-credentials/product-credential.service.ts` (`grantActive`), `product-credential.gateway.ts` (`assignment`) and PROGRESS: a decline/reselection of the same Distributor before confirmation/indexing does not yet change the authoritative assignment marker. Prior access can remain valid during that interval. | Retain the documented limitation. Explicitly revoke the old grant before reassigning the same carrier when immediate withdrawal matters; wait for assignment confirmation/indexing before issuing a replacement grant. No new contract behavior is claimed. Revocation cannot recall information already disclosed. |
| P1, deployment compatibility unverified            | PROGRESS documents the Ingredient Registry issuer-check source change and required planned redeployment. This review did not inspect live bytecode or submit transactions.                                                                                                                                                | Check the selected deployment's capabilities before the demonstration. Source tests do not establish that an existing deployment enforces the new issuer restriction. Contract/deployment changes require separate approval.                                                                                        |
| P2, confirmed scaling limitation                   | `orders/order-summaries.ts` builds the authorized summary before exact search/count/pagination. `orders.service.ts` (`buildState`) reads historical shipment records before recipient filtering because legacy dispatch events lack recipient information. Large histories can make cold loads expensive.                 | Keep accurate totals and legacy recipient visibility. Existing incremental logs, scoped endpoints and display caches already help; do not prematurely paginate a partial set or discard recipient records. Defer a larger discovery/index redesign.                                                                 |
| P2, confirmed operations limitation                | JSON journal repositories use instance-local queues/locks; storage/recovery documentation describes local workflow/issuance state. Independent writers/instances cannot coordinate through these locks.                                                                                                                   | Use one writer per journal/data directory and protect its persistent storage/backups. Do not claim all unconfirmed workflows or Access Grants reconstruct from IPFS. Multi-instance storage redesign is deferred.                                                                                                   |
| P2, confirmed capacity limitation                  | `orders/read-model.ts` expires reads by age and event invalidation but has no global entry-count cap. New unique historical reads can grow memory and its reconstructable JSON snapshot.                                                                                                                                  | Monitor process memory and history size; defer a separately tested bounded eviction policy rather than extend cache lifetimes.                                                                                                                                                                                      |
| P2, live performance unverified                    | No authenticated Render session, Render Shell output or actual provider benchmark was supplied. Local fixture timings omit RPC transport, queueing, real logs and IPFS latency.                                                                                                                                           | Collect the existing safe benchmark and Server-Timing headers using the procedure below. Do not change provider, pacing or concurrency based on fixture timings.                                                                                                                                                    |
| P3, browser accessibility/compatibility unverified | Production workspace dialogs use the native shared dialog; the older `components/ui/Modal.tsx` custom modal remains in the generic scaffold. Automated DOM checks do not prove mobile wallet/browser focus behavior.                                                                                                      | Retain current UI; perform keyboard, focus-return, narrow-screen and reduced-motion checks on the actual release browser. Audit the legacy modal before extending its usage.                                                                                                                                        |

P3 build observation (confirmed warning, runtime impact unmeasured): SIWE (~630 kB) and
WorkspaceScreen (~679 kB) minified chunks exceed 500 kB. Dependency directive warnings also remain.
The production build succeeds. Defer chunk/dependency restructuring until browser traces establish
the first-load cost; no warning suppression or dependency upgrades were made.

## Security, privacy and recovery checks

Protected Product Credential reads still authenticate, check the current Distributor/assignment,
grant revocation, credential lifecycle and permitted disclosures. The existing tests cover replaced
carriers, indexed decline/reselection, expiry, wrong wallet/order, withheld fields and RPC failures.
Display caches are not consulted to authorize actions. Missing/disclosed fields remain distinct.

Existing event/read-model tests exercise reset/reorg invalidation, deployment isolation, concurrent
scan deduplication and live action reads. IPFS request-volume tests exercise shared ciphertext caches,
bounded downloads and quota cooldowns. No decrypted evidence cache was introduced.

The frontend regression cases include an older success, an older error and an older request finishing
first. Background-refresh failure retains existing rows and exposes the error instead of false empty
data. Existing credential/order workflow tests remain the checks for rejection, partial completion,
retry and confirmed-transaction recovery; no live wallet action was performed in this review.

## Measurements

The custody regression gives the directly attributable before/after result: **two registration-event
helper calls → one** for two same-kind offers. The next list adds a fresh call, as does direct detail
access. This measures helper/decoding work, not two RPC log pages: the existing event index can already
deduplicate transport scans. No custody latency percentage improvement is claimed.

`orders.test.ts` adds a repeatable Supertest fixture benchmark, enabled with
`TRACECHAIN_QUALITY_BENCHMARK=1`. It uses three authorized order events, one shipment, empty custody
inventory and an explicit 2 ms mock gateway delay. It measures cold/warm/return, order pagination and
search, and explicit refresh. It is not a production dataset or provider benchmark.

One isolated post-change run (milliseconds, not medians):

| Scope                             | Cold | Warm | Return |      Page 2 |      Search | Explicit refresh | Mock reads cold → warm → refresh |
| --------------------------------- | ---: | ---: | -----: | ----------: | ----------: | ---------------: | -------------------------------- |
| Orders                            |  116 |   13 |      8 |           8 |          21 |               72 | 10 → 0 → 10                      |
| Shipments                         |  166 |    5 |      8 | client-side | client-side |              172 | 19 → 0 → 19                      |
| Custody inventory (empty fixture) |   13 |    4 |      4 | client-side | client-side |               23 | 1 → 0 → 1                        |

Orders event-helper queries were 2 cold/refresh and 0 on repeat/page/search; Shipments 9 cold/refresh
and 0 on repeat; custody inventory 0. Search still resolved display descriptions (5 mock reads).
Real RPC transports, queue, log pages and IPFS downloads were **not exercised** (instrumentation
reported zero); mock gateway delay is not transport latency. These cold/warm differences demonstrate
existing cache reuse, not a before/after latency gain attributable to this patch. No pre-patch live
timing was available. Post-write freshness is tested using a synthetic confirmed-write counter,
not a wallet transaction.

The existing IPFS fixture request-count checks expect: initial three-CID list **3** downloads;
revisit/details **0**; three refreshes **0**; three image visits **1**; two instances sharing the
same evidence/cache **1**; ten serial quota failures **1** outbound attempt. These optimizations
predate this review; they were not reimplemented or presented as new gains.

## Validation results

- API: **55 files / 766 tests passed**, using `npx vitest run --maxWorkers=2` in `apps/api`.
  Includes Orders, custody, auth, grants/disclosure, event/RPC/read-model caches, storage and recovery.
- Frontend: **96 files / 859 tests passed**, using
  `npm run test --workspace @tracechain/web -- --maxWorkers=2`. After the final promise-error
  propagation adjustment and its extra regression, the affected operational-data suite passed
  **7 tests**; the full frontend suite was not repeated after that final adjustment.
- SSI: **6 files / 57 tests passed**, `npm run test:ssi`.
- Root `npm run typecheck` and `npm run build` passed. The final frontend adjustment was followed
  by successful frontend typecheck/build again. Build warnings are documented above.
- Changed-file Prettier checks and `git diff --check` passed. PROGRESS is excluded by the existing
  formatter ignore rules; its whitespace was still checked by Git.
- The first broad API/web runs, competing with builds and benchmarks, timed out in 8 existing API
  tests and 5 existing UI tests. All passed in the lower-concurrency full reruns without increasing
  timeouts or changing those tests. This establishes sensitivity to test-host load; it is not proof
  of a deployed application failure, nor a pre-change baseline test run.
- No contract tests were run: Solidity was unchanged. The previous Hardhat native-binary restriction
  in PROGRESS was not re-tested. Live transactions and issuer recovery were not performed.

## Safe deployed verification

1. In the API service's Render Shell, from the repository root, run:

   ```bash
   npm run benchmark:orders -- --order-id <existing-public-order-id> --samples 3
   ```

   Keep the report's endpoint labels, transport/queue/backoff timings and actual Multicall aggregation
   counts. Do not paste environment files, URLs with credentials, cookies or raw errors.

2. In a signed-in browser, capture only the existing `Server-Timing` response header and elapsed time
   for Orders, Shipments and Custody: cold load, revisit, next page, search and explicit refresh.
   Record the scope and dataset size. A custody-inventory request is not the custody-offer inbox.
3. After an operator-approved transaction, verify one confirmed write causes fresh reads, then repeat
   refresh. Distinguish mined confirmation from event-index delay. Never repeat a confirmed write
   merely because readback is pending.
4. Compare `rpc` transports, `queue`, `backoff`, `scans`, `ipfs` downloads and cache sharing. Summed
   concurrent timing fields overlap and must not be added to calculate elapsed API time.
5. Try wallet rejection, second-step cancellation/resume, a temporary RPC/IPFS outage and reload with
   a confirmed transaction. Verify no duplicate credentials/allocations and no unauthorized fields.
   Test API restart/recovery in a protected test environment with original matching keys/backups.

No live latency, real phone/MetaMask, cross-device transaction, deployment-ABI or visual desktop/mobile
success is claimed without completing these steps.

## Pre-submission checklist

- Confirm release commit, matching public deployment addresses/ABIs and required capabilities.
- Collect Render benchmark plus authorized page timings; retain current pacing until measured.
- Smoke-test each role, grant withdrawal/reassignment, selective disclosures and receipt ownership.
- Test rejection, partial completion, uncertain confirmation, refresh and reload without duplicate writes.
- Check keyboard/mobile/reduced-motion behavior; verify a protected backup and single-writer setup.
