# Progress

- [x] M0 Repo setup
- [x] M1 Auth and merchants
- [x] M2 Ledger
- [x] M3 Orders and payments, state machine, idempotency
- [x] M4 Mock gateways
- [x] M5 Webhook receiver and status poller
- [x] M6 Refunds
- [x] M7 Outbox and merchant webhooks
- [x] M8 Web dashboard
- [x] M8.5 AI fraud scoring service
- [x] M9 Docs and proof
- [x] Compose proven in CI (healthchecks, `docker` job, `scripts/smoke.mjs`)

## Hardening (P0-P3)

- [x] P0-1 typed gateway outcomes (definite vs unknown)
- [x] P0-2 refund `unknown` status, resolver, webhook settles pending|unknown
- [x] P0-3 idempotent gateway create, `created` sweeper, defer webhooks for `created`
- [x] P0-4 one active payment per order, conditional markPaid, auto-refund on duplicate capture
- [x] P0-5 crash between refund reserve and gateway call recovered by worker
- [x] P1-1 Mongo-backed rate limiting
- [x] P1-2 SSRF resolve-then-check
- [x] P1-3 security headers, CORS, body limit
- [x] P1-4 idempotency lease
- [ ] P1-5 journal $jsonSchema validator
- [x] P1-6 AI scoring off the hot path
- [x] P1-7 npm audit + pip-audit in CI
- [x] P2-1 reconciliation
- [x] P2-2 balance snapshots
- [x] P2-3 observability
- [x] P2-4 load benchmark
- [ ] P2-5 domain fraud features
- [ ] P3-1 failure-modes.md
- [ ] P3-2 threat-model.md
- [ ] P3-3 runbook.md
- [ ] P3-4 scaling.md
