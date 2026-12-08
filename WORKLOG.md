# Worklog

## Entry 1: M0-M6 (repo, auth, ledger, payments, mockgw, webhooks, refunds)

Goal: backend correctness core with tests as the gate.
Changed: three-folder repo (frontend/, backend/, ai/); MongoDB replica set; auth with rotating refresh cookie and API keys;
double-entry ledger (balance validator, restricted role, invariants script); payment state machine; Idempotency-Key middleware;
mock gateways with chaos; signed webhook receiver (exactly-once, deferral, poller); refunds with atomic capacity reservation.
Verified: backend tests 138 passed at that point (100 concurrent capture webhooks, 50 concurrent refunds, fast-check ledger property test).

## Entry 2: M7-M9 (outbox, dashboard, AI, docs)

Goal: finish the product surface and the proof.
Changed: outbox dispatcher (signed, exponential backoff, dead-letter, redelivery, delivery log API); React dashboard (auth, payments
list + filters, payment detail with timeline/ledger/refund, ledger, webhook deliveries, API keys, test checkout); Flask `/score`
service plus PaySim notebooks, backend integration that fails open to `review`; README with correctness evidence, decisions D1-D18,
state-machine and ledger-posting docs; real-HTTP smoke script (`npm --prefix backend run smoke`) added to CI.

Verified (last full run):

```
npm run lint          clean (--max-warnings 0)
npm run typecheck     clean (tsc --noEmit, checkJs strict)
npm run format:check  clean
backend   vitest: Test Files 15 passed (15), Tests 162 passed (162)
frontend  vitest: Test Files 3 passed (3),  Tests 14 passed (14)
ai        pytest: 16 passed
smoke     node backend/scripts/e2e-smoke.js: E2E SMOKE OK
```

Not verified: `docker compose up` (no Docker on the dev machine); notebooks ran only on the synthetic stand-in, not real PaySim.

State: all milestones M0-M9 done and pushed.

Next steps (next phases): routing by gateway health, fraud decisions with a review queue, settlement and reconciliation
against gateway reports; run Compose once on a machine with Docker and fix any wiring issues.
