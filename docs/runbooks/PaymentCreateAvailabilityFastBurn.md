# Payment create availability, fast burn (page)

Alert `PaymentCreateAvailabilityFastBurn` in `docker/slo-alerts.yml`. SLO: [docs/slo.md](../slo.md).

## What it means

The 5xx share of payment creation is more than 14.4 times what the 99.9 % SLO allows, over both 5 minutes and 1 hour. At this rate the 30-day budget is gone in about 2 days (2 % of it in one hour). Page immediately.

## Check first

1. `GET /api/v1/health`, then `docker compose ps` (or the Render service page): is the API up, is MongoDB reachable?
2. Split the errors: `sum by (status) (rate(aegis_http_requests_total{route="/api/v1/orders/:id/payments",status=~"5.."}[5m]))`. A `502` is the gateway (see `docs/failure-modes.md`, D20); a `500` is our code or the database.
3. Pull a trace id from a failing request and grep API and worker logs for it.

## Likely causes and actions

- MongoDB primary election or outage: writes fail until a primary is back; transactions retry (`aegis_txn_retries_total`). Wait for the election, do not restart the API.
- Gateway failing: payments end `failed` with a definite refusal, or stay `created` (outcome unknown) and are settled by reconciliation. Do not retry by hand; clients retry with their idempotency key.
- A bad deploy: roll back (`docs/deploy.md`; the rollback path is unexercised).

## Done when

The 5-minute ratio is back under 0.1 % and the alert resolves. Write a postmortem if more than 5 % of the budget went (`docs/postmortems/`).
