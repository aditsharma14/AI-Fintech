# Payment create availability, budget low (ticket)

Alert `PaymentCreateAvailabilityBudgetLow` in `docker/slo-alerts.yml`. SLO: [docs/slo.md](../slo.md).

## What it means

The 5xx share is at the allowed rate or above over 2 hours and 24 hours: 10 % of the monthly budget in about 3 days. A ticket for the next working day, not a page.

## Check first

1. `GET /api/v1/health`, then `docker compose ps` (or the Render service page): is the API up, is MongoDB reachable?
2. Split the errors: `sum by (status) (rate(aegis_http_requests_total{route="/api/v1/orders/:id/payments",status=~"5.."}[5m]))`. A `502` is the gateway (see `docs/failure-modes.md`, D20); a `500` is our code or the database.
3. Pull a trace id from a failing request and grep API and worker logs for it.

## Action

Open a ticket. Apply the error budget policy in `docs/slo.md` section 3 (yellow: freeze non-critical upgrades, work the reliability backlog). Check whether the errors cluster in one cause; fix that cause rather than raising the threshold.
