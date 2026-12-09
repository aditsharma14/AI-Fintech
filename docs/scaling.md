# Scaling: what breaks first

Only measurement available: `bench/results/2026-12-09T07-57-36-365Z-github-actions.json` (one run, 4 vCPU VM shared by the stack and the load generator, single merchant, 2000 requests per scenario; see bench/README.md). Everything below that is not that table is **reasoning, not measurement**, and nothing here is built.

| Scenario (measured)    | req/s |     p99 | Notes               |
| ---------------------- | ----: | ------: | ------------------- |
| payment_create         |   182 |  189 ms | 0 errors            |
| webhook_ingest_capture |    24 | 6281 ms | 8 errors (timeouts) |
| ledger_balances_read   |   896 |   31 ms | reads snapshots     |

## 1. Webhook capture for one hot merchant (breaks first, measured)

The capture transaction updates the payment, order, journal, the merchant's balance snapshots and an outbox row. With all load on one merchant, every transaction writes the same snapshot documents, so Mongo serialises them and retries write conflicts. Cause is **hypothesised, not isolated**. At 10x (240 req/s for one merchant) this does not hold even before CPU is the limit; at 100x it fails outright.
Next step: first isolate the cause with a profile (conflict retry counts, per-stage timings) and a multi-merchant run. Candidate designs, in order of effort: (a) acknowledge webhooks after persisting the event and apply captures from a queue partitioned per merchant, which serialises the hot key without conflicts; (b) shard snapshot documents per merchant per N buckets and sum on read; (c) drop snapshots on hot accounts and fall back to periodic aggregation. (b) and (c) trade read cost for write throughput.

## 2. Single worker with fixed polling loops

Measured: nothing. Reasoning: one process runs outbox (2 s), risk scoring (2 s), sweeper/resolver (15 s), poller (30 s), webhook retry (10 s). Jobs batch (risk scoring 50 per pass), so throughput is capped at roughly batch/interval per job, and a slow job delays itself but not others. The outbox dispatcher is tested safe with two instances; the other jobs claim work with conditional updates, but multi-instance operation is **not tested** for them all.
Next step: run N workers, claim work with leases per job type, and replace polling with Mongo change streams or a queue.

## 3. Mongo as the only store

Measured: ledger read 896 req/s at 4 vCPUs shared. Reasoning: transactions, rate limiting, idempotency, outbox and metrics all share one replica set; a rate-limit write per request on login/webhook paths adds load that a cache would take. The `/metrics` gauges scan status indexes on each scrape (fine at bench size).
Next step: move rate limiting and idempotency leases to Redis, keep money in Mongo, add a read replica for reports and metrics, and archive old journal entries.

## 4. Payment creation

182 req/s with p99 189 ms and 0 errors at 4 vCPUs shared with everything else. The gateway call is the dominant latency in production (the mock answers immediately). At 10x the API tier scales horizontally (stateless; the one-active-payment index is in Mongo). The gateway client has no circuit breaker or concurrency cap, so a slow gateway would hold connections for `GATEWAY_TIMEOUT_MS` (5 s): add a breaker and bulkhead.

## 5. AI service

Scoring is off the request path (2 s loop, batch of 50 per pass, each a blocking HTTP call), so at high volume the unscored backlog grows before the AI service does. Not measured. Next: concurrency in the scorer, or batch scoring endpoint.

## 6. Reconciliation

Runs hourly per gateway over one day's file, loading the file in memory; fine for thousands of rows, not millions. Next: stream the file and partition by merchant.

## What was not measured

Multi-merchant throughput, sustained (hours) runs, memory growth, Mongo failover under load, a real gateway's latency, multi-worker behaviour, and any run on production-like hardware.
