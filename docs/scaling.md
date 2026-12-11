# Scaling: what breaks first

Only measurement available: `bench/results/2026-12-09T07-57-36-365Z-github-actions.json` (one run, 4 vCPU VM shared by the stack and the load generator, single merchant, 2000 requests per scenario; see bench/README.md). Everything below that is not that table is **reasoning, not measurement**, and nothing here is built.

| Scenario (measured)    | req/s |     p99 | Notes               |
| ---------------------- | ----: | ------: | ------------------- |
| payment_create         |   182 |  189 ms | 0 errors            |
| webhook_ingest_capture |    24 | 6281 ms | 8 errors (timeouts) |
| ledger_balances_read   |   896 |   31 ms | reads snapshots     |

## Load levels and the next bottleneck (Q8, measured 2026-12-11)

Same stack and VM as above (4 vCPU shared by the stack and the load generator), balance snapshots on, 2000 requests per write scenario, 3 connection levels. Raw data: `bench/results/*-c8.json`, `-c32.json`, `-c128.json` (one API replica) and `*-api3-*` (three replicas), per-container CPU in `bench/results/docker-stats-*.txt`.

| API replicas | Connections | payment_create req/s | webhook capture req/s | balances read req/s |
| -----------: | ----------: | -------------------: | --------------------: | ------------------: |
|            1 |           8 |                  118 |                    69 |                 379 |
|            1 |          32 |                  133 |                    83 |                 402 |
|            1 |         128 |                  133 |                    83 |                 425 |
|            3 |           8 |                  167 |                   105 |                 592 |
|            3 |          32 |                  222 |                   125 |                 592 |
|            3 |         128 |                  250 |                   133 |                 531 |

Errors plus non-2xx across all six cells: 0.

- With one replica, throughput is flat from 32 to 128 connections (133 / 83 req/s): the system is saturated, not contended. The CPU samples (mean over the run, 128 connections) show MongoDB at about 170 % of a core, the API process at about 82 % (Node is single-threaded), the AI service at about 54 % (risk scoring by the worker).
- Three API replicas at 128 connections: payment creation 133 to 250 req/s (+88 %), webhook capture 83 to 133 (+60 %), balance reads 425 to 531 (+25 %), no errors. The API process was therefore the first bottleneck. With three replicas the API containers sit at about 43 % each and MongoDB at about 185 % of a core: **MongoDB is the next bottleneck**, because capture is a multi-document transaction and the VM has only 4 vCPUs for everything.
- Run 1 (one replica) and run 2 (three replicas) both had the CPU sampler running, so the comparison is like for like; the sampler costs some throughput, which is why the one-replica row is lower than the 2026-12-09 run in the first table.
- Not measured: the same test with MongoDB on its own machine, so how far the capture path scales beyond this VM is unknown. One run per cell, on a shared runner, so differences under about 10 % are noise.
- What changed in the repo: `docker/compose.scale-api.yml` and the bench workflow's `api_replicas` input run several API replicas behind nginx. The default stack still runs one replica. Next step for capture: give MongoDB its own resources, then re-measure before changing the write path.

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
