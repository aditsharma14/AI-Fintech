# Proposal P003: Emit `aegis_webhook_signature_rejected_total` on Invalid/Skewed Webhooks

## Why

During Game Day 1 (`scripts/gameday/06-clock-skew-webhooks.mjs`), webhooks skewed beyond the 5-minute `TOLERANCE_SECONDS` window (`-6m`, `+6m`) were correctly rejected with HTTP `401` and logged at `warn` level (`webhook rejected`, `reason: 'stale'`), **but no dedicated Prometheus counter was emitted**.

As a result, a gateway clock-skew outage or secret-rotation mismatch blends into generic `aegis_http_requests_total{status="401"}` traffic and cannot trigger a targeted Prometheus alert (such as `WebhookSignatureRejections` in S2/S3).

## Risk

- **Low**: Adds one bounded-cardinality counter (`gateway` ∈ 3 gateways, `reason` ∈ `missing | malformed | stale | mismatch` = max 12 time series).
- **Backward compatibility**: Additive metric only; no schema, API response, or auth behaviour changes.

## Test That Proves It

1. Before applying: `scripts/gameday/06-clock-skew-webhooks.mjs` observes `dedicatedSkewAlertMetricPresent: false` in `docs/postmortems/2026-12-game-day-1-results.json`.
2. After applying: send a stale (`-6m`) or mismatched-signature webhook to `POST /api/v1/webhooks/swiftpay`, then scrape `GET /metrics` and assert `aegis_webhook_signature_rejected_total{gateway="swiftpay",reason="stale"} 1` appears.

## How to Apply

```bash
git apply proposals/003-webhook-rejection-metric.patch
npm run lint && npm run typecheck && npm --prefix backend test
```
