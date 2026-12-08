# Worklog

## Entry 1: M0-M6 (repo, auth, ledger, payments, mockgw, webhooks, refunds)

Goal: backend correctness core with tests as the gate.

Changed: three-folder repo (frontend/, backend/, ai/); MongoDB replica set; auth with rotating refresh cookie and
API keys; double-entry ledger (balance validator, restricted role, invariants script); payment state machine;
Idempotency-Key middleware; mock gateways with chaos; signed webhook receiver with exactly-once processing,
deferral and poller; refunds with atomic capacity reservation.

Verified: `npm run lint`, `npm run typecheck`, `npm run format:check` clean; backend tests 138 passed
(includes 100 concurrent capture webhooks, 50 concurrent refunds, fast-check ledger property test).

State: M0-M6 done and pushed. Docker is not installed on the dev machine, so docker-compose has not been run.

Next: M7 outbox dispatcher + merchant webhooks, M8 dashboard, M8.5 AI service, M9 README/docs.
