# Runbook

Alerts are written against the Prometheus series exposed at `/metrics` (`backend/src/services/metricsService.js`; the series are exercised by `observability > exposes Prometheus text…`). Thresholds below are **suggested starting points, not tuned or load-tested**; there is no alertmanager in the compose stack, so these are rules to copy into one. Find a request's logs by its trace id: every response carries `traceparent` and every log line has `traceId`.

| Alert                       | Expression                                                                                                 | For |
| --------------------------- | ---------------------------------------------------------------------------------------------------------- | --- |
| Stuck refunds               | `aegis_refund_oldest_unsettled_age_seconds > 300`                                                          | 5m  |
| Refunds unknown             | `aegis_refunds_by_status{status="unknown"} > 0`                                                            | 15m |
| Recon exceptions            | `sum(aegis_recon_open_exceptions) > 0`                                                                     | 1h  |
| Outbox dead letters         | `aegis_outbox_events_by_status{status="dead"} > 0`                                                         | 0m  |
| Outbox backlog              | `aegis_outbox_oldest_pending_age_seconds > 600`                                                            | 5m  |
| Webhook backlog             | `aegis_webhook_oldest_deferred_age_seconds > 300`                                                          | 5m  |
| Payments stuck in `created` | `aegis_payments_by_status{status="created"}` not draining                                                  | 10m |
| Worker down                 | `aegis_outbox_oldest_pending_age_seconds` and the other age gauges rising together; see "Worker heartbeat" | 5m  |

## Stuck refunds (`aegis_refund_oldest_unsettled_age_seconds`, `aegis_refunds_by_status{status="unknown"}`)

Meaning: a refund is reserved (money held back on the payment, ledger posted) but the gateway outcome is not known. The resolver (every 15 s) asks the gateway by reference after 30 s, re-sends once with the same reference, and settles. Behaviour proven in `refunds > ambiguous gateway outcomes and crash windows`.
Diagnose: `GET /api/v1/payments/:id` shows the refund statuses; grep worker logs for the payment id; check gateway health (`/api/v1/health`, gateway `GATEWAY_TIMEOUT_MS`). If the worker is up and the age keeps growing, the gateway is the problem: the resolver keeps retrying and does not release the reservation on an unknown outcome (by design, so the same money is never refunded twice).
Fix: restore the gateway or worker; the resolver settles by itself. If the gateway says the refund never existed and re-send is rejected, the resolver releases the reservation (tested). Do not edit refund or ledger documents by hand; ledger entries cannot be updated by the app user.

## Recon exceptions (`aegis_recon_open_exceptions{reason}`)

Meaning: the hourly reconciliation found a settlement row that does not match the books. Reasons (proven in `reconciliation > exceptions`): `missing_in_settlement`, `duplicate_row`, `amount_mismatch`, `missing_in_ledger`, plus bank total mismatch.
Diagnose: `GET /api/v1/reconciliation/exceptions` (or the dashboard page) gives expected vs actual; compare with the payment's `ledgerEntries`.
Fix: the unmatched payment is not settled, so no bank entry exists to undo. Correct the cause (late file, gateway dispute) and re-run: reruns do not duplicate exceptions or settlements (tested). Resolve the exception with `POST /api/v1/reconciliation/exceptions/:id/resolve` when explained. Refunds are **not** reconciled yet (see docs/scaling.md).

## Outbox dead letters (`aegis_outbox_events_by_status{status="dead"}`)

Meaning: a merchant endpoint failed `OUTBOX_MAX_ATTEMPTS` (default 6) times with backoff up to 1 h; the event is dead and will not be retried automatically.
Diagnose: `GET /api/v1/webhook-deliveries?status=dead` (and `/webhook-deliveries/:id`) shows the attempt log (status codes, errors). A blocked URL (SSRF rule) shows as a refused connection.
Fix: ask the merchant to restore the endpoint, then redeliver with `POST /api/v1/webhook-deliveries/:id/redeliver` (tested in `outbox > …redelivers dead events`). Backlog (not dead) with a healthy worker means the endpoint is slow; check `aegis_outbox_oldest_pending_age_seconds`.

## Webhook backlog (`aegis_webhook_oldest_deferred_age_seconds`, `aegis_webhook_events_by_status`)

Meaning: gateway events arrived before we could apply them (payment unknown, or still `created`) and wait for the retry worker (every 10 s). Normal for a few seconds; sustained means the payment never appears or the worker is down. After max attempts events go `dead` (tested: `webhooks > gives up (dead)…`).
Diagnose: find the event's payment reference; if the payment is `created`, the sweeper (60 s) should resolve it; if it does not exist, the gateway sent an event for another environment or a lost create.
Fix: restore the worker; for dead events, confirm the payment state at the gateway and let the poller or recon repair it. Events are never applied twice (tested).

## Worker heartbeat

The worker writes a heartbeat file (`WORKER_HEARTBEAT_FILE`, used by the compose healthcheck) after job runs, and logs job results at debug level and failures at error level (`src/workers/runWorker.js`). A stale heartbeat or unhealthy `worker` container plus rising age gauges means the worker is down: `docker compose ps worker`, then `docker compose logs worker`. The jobs are idempotent and safe to resume after a restart. A worker `/metrics` endpoint does not exist, so worker-down is inferred from the age gauges, not measured directly.

## First checks for any incident

1. `GET /api/v1/health`; `docker compose ps` (all services should be healthy: this is what the CI `docker` job proves).
2. Ledger invariants: trial balance zero and snapshots equal journal (`balanceSnapshots > the invariant checker…`). If drift is reported: `node backend/scripts/setup-db.js` rebuilds snapshots from the journal; investigate how a write bypassed the app before trusting any balance.
3. Pull the trace id from the failing request and grep API, worker and AI logs for it.
