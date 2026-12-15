# Payment create availability, slow burn (page)

Alert `PaymentCreateAvailabilitySlowBurn` in `docker/slo-alerts.yml`. SLO: [docs/slo.md](../slo.md).

## What it means

The 5xx share is 6 times the allowed rate over 30 minutes and 6 hours: 5 % of the monthly budget in 6 hours. Less sudden than the fast burn, so look for a steady fault rather than an outage.

## Check first

1. `GET /api/v1/health`, then `docker compose ps` (or the Render service page): is the API up, is MongoDB reachable?
2. Split the errors: `sum by (status) (rate(aegis_http_requests_total{route="/api/v1/orders/:id/payments",status=~"5.."}[5m]))`. A `502` is the gateway (see `docs/failure-modes.md`, D20); a `500` is our code or the database.
3. Pull a trace id from a failing request and grep API and worker logs for it.

## Likely causes and actions

- MongoDB primary election or outage: writes fail until a primary is back; transactions retry (`aegis_txn_retries_total`). Wait for the election, do not restart the API.
- Gateway failing: payments end `failed` with a definite refusal, or stay `created` (outcome unknown) and are settled by reconciliation. Do not retry by hand; clients retry with their idempotency key.
- A bad deploy: roll back (`docs/deploy.md`; the rollback path is unexercised).

## Slow-burn specifics

Look for a single bad route input, one merchant, or one gateway: group the 5xx by `merchant` in the logs. A steady low error rate that does not recover is usually a code bug, so check what changed in the last deploy.
