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

- Webhook ingest is the weak spot: 24 req/s with a 6.3 s p99 and 8 request errors (timeouts). All 2000 captures belong to **one merchant**, so every transaction updates the same few balance snapshot documents and the same payment-independent hot documents. MongoDB aborts the losing transactions (write conflicts) and `withTransaction` retries them. That is the most likely cause, but it was **not isolated**: there is no run of the same benchmark without snapshots, so the snapshot cost itself is unmeasured.
- Spreading the same load across many merchants was **not measured**; the single-merchant case is the worst case for contention.
- The speed-up of snapshot reads over a full journal scan was **not measured**: there is no pre-snapshot baseline at this data size (the journal here holds only ~4000 entries, where a scan is cheap).
- One run on a shared VM is a single sample, not a distribution.
