# Service Level Objectives (SLOs) and Error Budgets

This document defines the user-facing Service Level Indicators (SLIs), SLO targets, error budget policy, and multi-window burn-rate alerts for AEGIS Lite.

## 1. SLIs and SLO Targets

| SLI                                           | Definition (PromQL Basis)                                                                                                                                  | 30-Day SLO Target                                           | Error Budget (30d)                            | Reasoning                                                                                                                                                                                                                                                         |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Payment Create Availability**               | Non-5xx share of `POST /api/v1/orders/:id/payments` (`aegis_http_requests_total{method="POST",route="/api/v1/orders/:id/payments",status!~"5.."}` / total) | **99.9%**                                                   | `0.1%` (`43.2 min` equivalent full outage)    | Client 4xx (`400`, `401`, `409 ORDER_HAS_ACTIVE_PAYMENT`, `422`) are valid rejections; `5xx` (DB outage, gateway `502`, unhandled errors) directly block checkout. `99.9%` gives room for upstream gateway blips (`D20`) while forcing fast failover (`RFC-002`). |
| **Webhook Ingest-to-Applied Latency**         | Share of `POST /api/v1/webhooks/:gateway` finishing within `<= 500 ms` (`aegis_http_request_duration_seconds_bucket{le="0.5"}` / `_count`)                 | **99.5%** `<= 500 ms`                                       | `0.5%` (`3.6 h` equivalent)                   | Gateways retry aggressively on slow webhook ACKs (`1–5 s` timeouts). `docs/scaling.md` measured `465 ms` p99 under S1 overload after `BalanceDelta`; `500 ms` preserves headroom while catching lock/DB stalls early.                                             |
| **Ledger Correctness & Checkpoint Freshness** | Zero invariant violations (`checkInvariants()`) AND `aegis_balance_oldest_unfolded_age_seconds <= 120`                                                     | **100% invariant integrity**; **99.9%** fold lag `<= 120 s` | `0` tolerated corruption; `43.2 min` fold lag | Journal entries are enforced by Mongo `$jsonSchema` (`D3`) and verified nightly (`scripts/check-ledger-invariants.js`). Fold lag > `120 s` degrades balance read latency (`332.7 ms` scan vs `7.7 ms` folded) and signals a dead/stalled worker.                  |
| **Reconciliation Freshness**                  | Open unresolved reconciliation exceptions (`sum(aegis_recon_open_exceptions) == 0` within `4 h` of hourly run)                                             | **99.0%** hourly cycles clear within `4 h`                  | `7.2 h` / 30d                                 | Hourly reconciliation (`runWorker.js`) runs per gateway over daily settlement files (`D29`). Transient late-file mismatches clear on the next pass; exceptions remaining open `> 2 h` require ops triage.                                                         |
| **Webhook Signature Health**                  | Share of inbound webhooks not failing signature/clock-skew checks (`status="401"` on `/api/v1/webhooks/:gateway`)                                          | **99.9%** valid auth                                        | `0.1%`                                        | Differentiates gateway clock skew or misconfigured rotation secrets (`S4` Scenario 6, `P003`) from normal API 401 traffic.                                                                                                                                        |

## 2. Multi-Window Multi-Burn-Rate Alerting

Following the Google SRE Workbook multi-window burn-rate model for a 30-day (`720 h`) window:

| Severity | Budget Consumed | Burn Rate | Long Window | Short Window | Action                                                                         |
| -------- | --------------- | --------- | ----------- | ------------ | ------------------------------------------------------------------------------ |
| `page`   | `2%` in `1 h`   | `14.4x`   | `1h`        | `5m`         | Immediate page (`PaymentCreateAvailabilityFastBurn`, `WebhookLatencyFastBurn`) |
| `page`   | `5%` in `6 h`   | `6.0x`    | `6h`        | `30m`        | Immediate page (`PaymentCreateAvailabilitySlowBurn`, `WebhookLatencySlowBurn`) |
| `ticket` | `10%` in `3 d`  | `1.0x`    | `24h`       | `2h`         | Next-business-day ticket (`PaymentCreateAvailabilityBudgetLow`)                |

- Prometheus recording rules: [docker/slo-recording-rules.yml](../docker/slo-recording-rules.yml)
- Burn-rate alert rules: [docker/slo-alerts.yml](../docker/slo-alerts.yml)
- `promtool` unit tests: [docker/slo-alerts.test.yml](../docker/slo-alerts.test.yml)
- Wiring proposal into `docker/prometheus.yml`: [proposals/004-prometheus-slo-wiring.md](../proposals/004-prometheus-slo-wiring.md)

## 3. Error Budget Policy

1. **Green (`> 25%` 30d budget remaining)**: Normal feature velocity, schema expansions (`RFC-003`), and canary experiments proceed.
2. **Yellow (`10%–25%` remaining or active `ticket` burn)**: Freeze non-critical schema/dependency upgrades; prioritize reliability backlog items (`P001`–`P004`, worker concurrency, query tuning).
3. **Exhausted (`< 10%` remaining or any `page` burn-rate incident)**:
   - Freeze all non-reliability feature merges until 7-day burn rate drops `< 1.0x` and postmortem action items are scheduled.
   - Any ledger invariant violation (`checkInvariants()` non-empty) triggers an immediate Sev-1 freeze regardless of remaining availability budget.
