# Load benchmark

`bench/run.mjs` drives a running stack through nginx (`BENCH_URL`, default `http://localhost:8080`) with autocannon:

1. `payment_create`: `POST /orders/:id/payments` (orders pre-created, one request per order, 16 connections).
2. `webhook_ingest_capture`: signed `payment.captured` webhooks for the payments created in step 1 (each one really captures: state change, two ledger entries, balance snapshot updates and an outbox row in one transaction).
3. `ledger_balances_read`: `GET /ledger/balances` for 10 s (reads the balance snapshots).

Run it on demand with the **bench** GitHub Actions workflow (`workflow_dispatch`), which brings up the compose stack, runs the script and uploads the JSON. Results are committed in `results/`.

## Result: 2026-12-09, GitHub-hosted runner

Machine: ubuntu-latest VM, Intel Xeon Platinum 8573C, 4 logical CPUs, 15.6 GiB RAM, Node 24. The compose stack (MongoDB single-node replica set, API, worker, mock gateway, AI, nginx) **and the load generator share this one VM**, so absolute numbers are low and noisy; use them for relative comparisons. Raw data: [results/2026-12-09T07-57-36-365Z-github-actions.json](results/2026-12-09T07-57-36-365Z-github-actions.json).

| Benchmark              | Requests | Throughput (req/s) | p50 (ms) | p99 (ms) | Errors | Non-2xx |
| ---------------------- | -------: | -----------------: | -------: | -------: | -----: | ------: |
| payment_create         |     2000 |                182 |       80 |      189 |      0 |       0 |
| webhook_ingest_capture |     2000 |                 24 |      120 |     6281 |      8 |       0 |
| ledger_balances_read   |     ~9 k |                896 |       16 |       31 |      0 |       0 |

Ledger was balanced after the run.

## What the numbers say (and do not)

- (Superseded by the S1 investigation below.) Webhook ingest is the weak spot: 24 req/s with a 6.3 s p99 and 8 request errors (timeouts). All 2000 captures belong to **one merchant**, so every transaction updates the same few balance snapshot documents and the same payment-independent hot documents. MongoDB aborts the losing transactions (write conflicts) and `withTransaction` retries them. That is the most likely cause, but it was **not isolated**: there is no run of the same benchmark without snapshots, so the snapshot cost itself is unmeasured.
- Spreading the same load across many merchants was **not measured**; the single-merchant case is the worst case for contention.
- The speed-up of snapshot reads over a full journal scan was **not measured**: there is no pre-snapshot baseline at this data size (the journal here holds only ~4000 entries, where a scan is cheap).
- One run on a shared VM is a single sample, not a distribution.

## S1: the webhook-ingest bottleneck (measure, explain, fix, re-measure)

**Hypothesis:** the balance snapshot documents, upserted inside every posting transaction, are a hot document for a single merchant and cause write conflicts and transaction retries.

**Instrument:** every Mongo transaction now goes through `src/db/transaction.js`, which counts attempts and retries per transaction name (`aegis_txn_attempts_total`, `aegis_txn_retries_total` on `/metrics`, and a `transaction retried` warn log with `txnAttempts`). Worker processes keep their own counters.

**Controlled measurement** (`backend/scripts/bench-contention.js`: the posting transaction alone, in-memory single-node replica set, 16 concurrent workers, 1000 postings, one laptop, Node 24; single runs):

| Variant                              | Postings/s | p50 ms |   p99 ms | Retries per posting |
| ------------------------------------ | ---------: | -----: | -------: | ------------------: |
| snapshots off, 1 merchant            |        798 |     17 |       61 |                   0 |
| **before:** snapshots on, 1 merchant |    **141** |     39 | **1386** |            **2.96** |
| before: snapshots on, 50 merchants   |        845 |     18 |       30 |                   0 |
| **after:** deltas, 1 merchant        |    **487** |     32 |   **55** |               **0** |
| after: deltas, 50 merchants          |        514 |     31 |       46 |                   0 |
| after: no bookkeeping, 1 merchant    |        724 |     21 |       50 |                   0 |

Raw: `results/contention-before-local.json`, `results/contention-after-local.json`. The hypothesis is confirmed: conflicts appear only when one merchant is hot (0 retries with 50 merchants or with snapshots off), and removing the shared document removes them. A deterministic regression test (`test/postingContention.test.js`) holds one posting transaction open and posts again for the same merchant: before the fix the second one retried 25 times, after it 0. The price is one extra insert per posting (50-merchant throughput fell from 845 to 514 postings/s on this harness).

**Fix (D34):** postings append one `balance_deltas` document; a checkpoint job folds them into the snapshots off the hot path; reads use snapshot + unfolded deltas.

**Full-stack re-run** (same bench script and settings, 16 connections, 2000 requests, one merchant, GitHub-hosted runner; the two runs below landed on _different CPU models_, which the runner pool does not let me choose, so compare with care):

| Run                                                    | CPU        | webhook_ingest_capture req/s | p50 ms | p99 ms | errors |
| ------------------------------------------------------ | ---------- | ---------------------------: | -----: | -----: | -----: |
| before (`2026-12-09T07-57-36`)                         | Xeon 8573C |                           24 |    120 |   6281 |      8 |
| after, deltas on (`...10-43-58...snapshots-on`)        | EPYC 7763  |                           67 |    222 |    465 |      0 |
| after, bookkeeping off (`...10-44-00...snapshots-off`) | Xeon 8573C |                           91 |    149 |    343 |      0 |

p99 fell 13x and the 8 timeouts disappeared. The same-run payment_create numbers (182 req/s before vs 125 req/s on the EPYC run) show that runner was slower, so the improvement is probably understated, but the cross-run comparison is not controlled. With bookkeeping off entirely webhook ingest is still only 91 req/s on this VM: the remaining cost is elsewhere (nginx and API on the same 4 vCPUs as the load generator, a Mongo rate-limit write per request, signature checks, the transaction itself) and was **not** profiled.

## Balance read: snapshot vs full scan (100k journal lines)

`backend/scripts/bench-balance-read.js`: one merchant, 50,000 entries (100,000 lines) inserted directly, snapshots rebuilt; 20 reads each, median. `ledger.getBalances` (snapshot + unfolded deltas in a snapshot transaction): **7.7 ms**; the equivalent full `$unwind`/`$group` scan of the journal: **332.7 ms** (43x). Raw: `results/balance-read-local.json`. Same laptop and in-memory mongod as above; one run.
