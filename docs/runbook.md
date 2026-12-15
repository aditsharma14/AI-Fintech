# Runbook

Alerts are written against the Prometheus series exposed at `/metrics` (`backend/src/services/metricsService.js`; the series are exercised by `observability > exposes Prometheus text…`). Thresholds for balance fold lag, transaction retry ratio and API latency are derived from the S1 and S3 measurements (see their sections); the others are **suggested starting points, not tuned or load-tested**; there is no alertmanager in the compose stack, so these are rules to copy into one. Find a request's logs by its trace id: every response carries `traceparent` and every log line has `traceId`.

| Alert                       | Expression                                                                                                                | For |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --- |
| Stuck refunds               | `aegis_refund_oldest_unsettled_age_seconds > 300`                                                                         | 5m  |
| Refunds unknown             | `aegis_refunds_by_status{status="unknown"} > 0`                                                                           | 15m |
| Recon exceptions            | `sum(aegis_recon_open_exceptions) > 0`                                                                                    | 1h  |
| Outbox dead letters         | `aegis_outbox_events_by_status{status="dead"} > 0`                                                                        | 0m  |
| Outbox backlog              | `aegis_outbox_oldest_pending_age_seconds > 600`                                                                           | 5m  |
| Webhook backlog             | `aegis_webhook_oldest_deferred_age_seconds > 300`                                                                         | 5m  |
| Payments stuck in `created` | `aegis_payments_by_status{status="created"}` not draining                                                                 | 10m |
| Worker down                 | `aegis_outbox_oldest_pending_age_seconds > 60 and aegis_balance_oldest_unfolded_age_seconds > 30`, see "Worker heartbeat" | 5m  |
| Balance fold lag            | `aegis_balance_oldest_unfolded_age_seconds > 30`                                                                          | 2m  |
| AI feature drift            | `max(aegis_ai_feature_psi) > 0.25`                                                                                        | 15m |
| Transaction retry ratio     | `sum(rate(aegis_txn_retries_total[5m])) / sum(rate(aegis_txn_attempts_total[5m])) > 0.05`                                 | 10m |
| API latency p99             | `histogram_quantile(0.99, …aegis_http_request_duration_seconds_bucket…) > 2` (seconds)                                    | 10m |

<a id="stuck-refunds"></a>

## Stuck refunds (`aegis_refund_oldest_unsettled_age_seconds`, `aegis_refunds_by_status{status="unknown"}`)

Meaning: a refund is reserved (money held back on the payment, ledger posted) but the gateway outcome is not known. The resolver (every 15 s) asks the gateway by reference after 30 s, re-sends once with the same reference, and settles. Behaviour proven in `refunds > ambiguous gateway outcomes and crash windows`.
Diagnose: `GET /api/v1/payments/:id` shows the refund statuses; grep worker logs for the payment id; check gateway health (`/api/v1/health`, gateway `GATEWAY_TIMEOUT_MS`). If the worker is up and the age keeps growing, the gateway is the problem: the resolver keeps retrying and does not release the reservation on an unknown outcome (by design, so the same money is never refunded twice).
Fix: restore the gateway or worker; the resolver settles by itself. If the gateway says the refund never existed and re-send is rejected, the resolver releases the reservation (tested). Do not edit refund or ledger documents by hand; ledger entries cannot be updated by the app user.

<a id="recon-exceptions"></a>

## Recon exceptions (`aegis_recon_open_exceptions{reason}`)

Meaning: the hourly reconciliation found a settlement row that does not match the books. Reasons (proven in `reconciliation > exceptions`): `missing_in_settlement`, `duplicate_row`, `amount_mismatch`, `missing_in_ledger`, plus bank total mismatch.
Diagnose: `GET /api/v1/reconciliation/exceptions` (or the dashboard page) gives expected vs actual; compare with the payment's `ledgerEntries`.
Fix: the unmatched payment is not settled, so no bank entry exists to undo. Correct the cause (late file, gateway dispute) and re-run: reruns do not duplicate exceptions or settlements (tested). Resolve the exception with `POST /api/v1/reconciliation/exceptions/:id/resolve` when explained. Refunds are **not** reconciled yet (see docs/scaling.md).

<a id="outbox-dead-letters"></a>

## Outbox dead letters (`aegis_outbox_events_by_status{status="dead"}`)

Meaning: a merchant endpoint failed `OUTBOX_MAX_ATTEMPTS` (default 6) times with backoff up to 1 h; the event is dead and will not be retried automatically.
Diagnose: `GET /api/v1/webhook-deliveries?status=dead` (and `/webhook-deliveries/:id`) shows the attempt log (status codes, errors). A blocked URL (SSRF rule) shows as a refused connection.
Fix: ask the merchant to restore the endpoint, then redeliver with `POST /api/v1/webhook-deliveries/:id/redeliver` (tested in `outbox > …redelivers dead events`). Backlog (not dead) with a healthy worker means the endpoint is slow; check `aegis_outbox_oldest_pending_age_seconds`.

<a id="webhook-backlog"></a>

## Webhook backlog (`aegis_webhook_oldest_deferred_age_seconds`, `aegis_webhook_events_by_status`)

Meaning: gateway events arrived before we could apply them (payment unknown, or still `created`) and wait for the retry worker (every 10 s). Normal for a few seconds; sustained means the payment never appears or the worker is down. After max attempts events go `dead` (tested: `webhooks > gives up (dead)…`).
Diagnose: find the event's payment reference; if the payment is `created`, the sweeper (60 s) should resolve it; if it does not exist, the gateway sent an event for another environment or a lost create.
Fix: restore the worker; for dead events, confirm the payment state at the gateway and let the poller or recon repair it. Events are never applied twice (tested).

<a id="balance-fold-lag"></a>

## Balance fold lag (`aegis_balance_oldest_unfolded_age_seconds`, `aegis_balance_unfolded_deltas`)

Meaning: postings append balance deltas and the `balance-checkpoint` worker job folds them into snapshots every second (D34). Reads stay correct while deltas wait (snapshot plus unfolded deltas), so lag costs read time, not correctness: the S1 measurement is 7.7 ms for a snapshot plus deltas against 332.7 ms for a full scan at 100k lines. Threshold 30 s is 30 fold intervals; a healthy worker sits near 1 s.
Diagnose: is the worker up (heartbeat, `docker compose ps`)? Is `aegis_balance_unfolded_deltas` growing? Fix: restore the worker; any number of workers may fold at once, each delta is applied exactly once (tested in `balanceSnapshots` and `multiWorker`).

<a id="transaction-retries-and-latency"></a>

## Transaction retries and latency (`aegis_txn_retries_total`, `aegis_http_request_duration_seconds`)

Meaning: `aegis_txn_retries_total / aegis_txn_attempts_total` is the share of transaction callbacks that were re-run after a write conflict or an election. The S1 bench measured 2.96 retries per posting (about 300 %) when every posting hit one hot balance document and 0 after the delta fix, so a sustained 5 % means a new hot document or a failing-over primary. The p99 threshold of 2 s is about four times the worst webhook p99 measured under the S1 overload bench after the fix (465 ms; 6281 ms before it).
Diagnose: break `aegis_txn_retries_total` down by `name` to find the transaction; check `rs.status()` for an election (the failover proof in D38 shows the driver absorbing a step-down by retrying). Fix: remove the contended document or wait out the election; retries are safe (idempotent bodies, tested).

<a id="ai-feature-drift"></a>

## AI feature drift (`aegis_ai_feature_psi{feature}`)

Meaning: the AI service compares its last 500 model inputs with the training distribution (population stability index per feature). Below 0.1 is stable, 0.1 to 0.25 a moderate shift, above 0.25 a major one: the model is scoring traffic it was not trained on, so its scores mean less. Scoring still works and stays advisory. The 15 minute wait and the 0.25 limit are the usual PSI convention, not tuned on this system (the data is synthetic).
Diagnose: which feature (`log_amount_to_median`, a velocity, `new_device`)? A single merchant's burst or a new customer type is a different story from a broken integration sending wrong units (amounts in rupees instead of paise would shift `log_amount` at once). Compare with `aegis_ai_shadow_disagreements_total`: a candidate that disagrees often on drifted traffic is a reason to retrain.
Fix: correct the input if it is a bug; otherwise retrain on recent data (`python ai/scripts/train_merchant.py`) and read the registry (`ai/model/registry.json`) before switching the serving model. The service only ever scores; a drifted model cannot move money.

## Worker heartbeat

The worker writes a heartbeat file (`WORKER_HEARTBEAT_FILE`, used by the compose healthcheck) after job runs, and logs job results at debug level and failures at error level (`src/workers/runWorker.js`). A stale heartbeat or unhealthy `worker` container plus rising age gauges means the worker is down: `docker compose ps worker`, then `docker compose logs worker`. The jobs are idempotent and safe to resume after a restart. A worker `/metrics` endpoint does not exist, so worker-down is inferred from the age gauges, not measured directly.

## First checks for any incident

1. `GET /api/v1/health`; `docker compose ps` (all services should be healthy: this is what the CI `docker` job proves).
2. Ledger invariants: trial balance zero and snapshots equal journal (`balanceSnapshots > the invariant checker…`). If drift is reported: `node backend/scripts/setup-db.js` rebuilds snapshots from the journal; investigate how a write bypassed the app before trusting any balance.
3. Pull the trace id from the failing request and grep API, worker and AI logs for it.
