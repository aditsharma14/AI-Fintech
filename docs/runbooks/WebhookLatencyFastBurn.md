# Webhook latency, fast burn (page)

Alert `WebhookLatencyFastBurn` in `docker/slo-alerts.yml`. SLO: [docs/slo.md](../slo.md).

## What it means

More than 14.4 times the allowed share of webhooks took longer than 500 ms, over 5 minutes and 1 hour.

## Check first

1. Is the worker up and the database healthy? Slow webhooks are usually lock waits or a stalled MongoDB, not CPU.
2. `histogram_quantile(0.99, sum by (le) (rate(aegis_http_request_duration_seconds_bucket{route="/api/v1/webhooks/:gateway"}[5m])))`.
3. `aegis_txn_retries_total` rising means write conflicts: see `docs/runbook.md#transaction-retries-and-latency`.
4. `aegis_balance_unfolded_deltas` high means balance reads scan the journal and are slow (`docs/runbook.md#balance-fold-lag`).

## Why it matters

Gateways time out webhook acknowledgements after 1 to 5 seconds and then retry, which adds load. Duplicates are safe (event ids are unique) but amplify a slowdown.

## Actions

Find the stalled dependency first. Do not raise the 500 ms threshold to silence the alert. If the database is saturated, see `docs/scaling.md` (next bottleneck) and `docs/rfcs/RFC-001-mongo-write-scaling.md`.
