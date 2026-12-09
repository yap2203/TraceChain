# Performance plan

Source audit: `performance-post-action-audit.md` (Part A post-action, Part B custody-offers trace).
Constraints: blockchain + encrypted IPFS stay authoritative; no SQL/NoSQL; no RPC concurrency increase;
fresh reads for authorization, `verify()`, `respond()`, prepare and action paths.

Order of work (highest value first): 1 VP verification split, 2 display-cache bypass, 3 Multicall allow-list,
4 shared head lookup, 5 frontend reconcile, 6 targeted invalidation and pagination.
Each step records offline before/after counts in `benchmark-results.md`. Live results are BLOCKED until a
redeploy with `RPC_TRANSPORT_LOG=1`.
