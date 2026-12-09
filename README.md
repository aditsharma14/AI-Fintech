# AEGIS Lite

[![ci](https://github.com/aditsharma14/AI-Fintech/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/aditsharma14/AI-Fintech/actions/workflows/ci.yml)

A payment orchestration platform for an Indian D2C brand or marketplace: it takes payments through three (mock) gateways,
keeps a double-entry ledger, processes gateway webhooks exactly once in effect, and tells merchants about events with signed webhooks.
Built as a portfolio project: correctness, idempotency and tests matter more than feature count. No real gateways, no real card data, no paid services.

## Run

```bash
docker compose up -d --build --wait   # mongo (replica set + auth), dbsetup, api, worker, mockgw, ai, web; returns when every service is healthy
# web: http://localhost:8080   api: http://localhost:3000/api/v1/health   mock checkout: http://localhost:4000
node scripts/smoke.mjs                # register -> pay -> signed webhook -> refund -> ledger -> AI score -> restricted Mongo user
docker compose down -v
```

CI runs exactly these three commands on every push (the `docker` job), with throwaway generated secrets. Without CI-style secrets the
compose file falls back to clearly dev-only defaults.

Without Docker (what the unit tests use): `npm run install:all`, then `npm test` runs backend (in-memory MongoDB replica set via
`mongodb-memory-server`), frontend and AI tests. `npm run lint`, `npm run typecheck`, `npm run format:check` are the other gates, and
`npm --prefix backend run smoke` runs an in-process real-HTTP flow (API + mock gateway + signed webhook + refund + outbox).
The `CHAOS=true` mode of the mock gateway is not exercised by CI.

## Architecture

```
 Browser (React, Vite, Tailwind, TanStack Query)
    |  /api/v1 (nginx proxy)
    v
 API (Express)   routes -> services -> repositories -> MongoDB 7 (single-node replica set)
    |   |  \__ idempotency middleware (rule 4)      collections: merchants, users, accounts, journalentries (embedded lines),
    |   |  \__ payment state machine (rule 3)       orders, payments, refunds, outboxevents, webhookevents, idempotencykeys ...
    |   \_____ ledger service (balanced entries)
    |   POST /payments  --> gateway client --> Mock gateways (swiftpay | flakypay | upislow, optional CHAOS)
    |        \__ AI client (2s timeout, fail-open) --> Flask /score (advisory only)
    ^                                           |
    |  signed webhooks (HMAC-SHA256 + timestamp)|
    +-------------------------------------------+
 Worker: payment status poller (60s / 15 min expiry) | deferred-webhook retrier | outbox dispatcher --> merchant URL (signed, backoff, dead-letter)
```

Folders: `frontend/` (React), `backend/` (API, worker, `mockgw/`), `ai/` (Flask + notebooks), `docs/`.
Rules every change must respect are in [AGENTS.md](AGENTS.md). Decisions and their reasoning: [docs/decisions.md](docs/decisions.md),
[docs/state-machine.md](docs/state-machine.md), [docs/ledger-postings.md](docs/ledger-postings.md).

## Correctness evidence

All of these run in CI against a real MongoDB replica set (no database mocking). Counts at the last local run: backend 317, frontend 16, AI 33 tests (start of hardening: 162, 14, 16).

| Test (file)                                                                            | What it proves                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ledger property test (`ledger.property.test.js`, fast-check)                           | Random sequences of postings and reversals always leave every entry balanced, the trial balance at zero, and each account balance equal to the sum of its lines.                                                                                                                                                                       |
| Unbalanced insert bypassing the service (`ledger.test.js`)                             | The database itself (collection validator, error 121) rejects an unbalanced entry.                                                                                                                                                                                                                                                     |
| Update/delete/drop as the app user (`ledger.immutability.test.js`)                     | On an auth-enabled replica set, the app's Mongo role can insert and read journal entries but update/delete/drop fail with code 13.                                                                                                                                                                                                     |
| Invariant checker (`ledger.test.js`)                                                   | An entry written with validation bypassed is found by the nightly recomputation script.                                                                                                                                                                                                                                                |
| Concurrent identical ledger posts (`ledger.test.js`)                                   | 10 simultaneous postings with one idempotency key create exactly one entry; one reversal per entry is enforced by a unique index.                                                                                                                                                                                                      |
| State machine table (`paymentStateMachine.test.js`)                                    | All 49 (from, to) status pairs: legal ones pass, every other one throws 409 INVALID_TRANSITION.                                                                                                                                                                                                                                        |
| Transition atomicity (`orders.payments.test.js`)                                       | If the ledger posting fails, the status change and outbox row roll back (one transaction).                                                                                                                                                                                                                                             |
| Idempotency (`idempotency.test.js`)                                                    | Same key + body replays the stored response; same key + different body is 422; a concurrent duplicate is 409; 5xx results are not cached; keys are merchant-scoped.                                                                                                                                                                    |
| Webhook signatures (`webhooks.test.js`, `webhookSignature.test.js`)                    | Forged or tampered requests are 401 and write nothing; a 6-minute-old signature is rejected, 4 minutes accepted; a replayed signature cannot be re-timestamped.                                                                                                                                                                        |
| Same event delivered 5 times, sequentially and concurrently (`webhooks.test.js`)       | Exactly one capture effect: one event row, two ledger entries, one outbox event.                                                                                                                                                                                                                                                       |
| 100 concurrent capture webhooks (`webhooks.test.js`)                                   | Exactly one capture, one `captured` history entry, ledger balanced.                                                                                                                                                                                                                                                                    |
| Refund before capture (`webhooks.test.js`)                                             | The early event is stored as `deferred` and applied automatically once the capture lands; refund and ledger end correct.                                                                                                                                                                                                               |
| Anomalies (`webhooks.test.js`)                                                         | Amount mismatch and capture-after-failed are flagged `ignored` with a note and never applied.                                                                                                                                                                                                                                          |
| Poller (`poller.test.js`)                                                              | Stuck payments are resolved from gateway status, expired after 15 minutes, and a webhook/poller race applies once.                                                                                                                                                                                                                     |
| Over-refund and 50 concurrent refunds (`refunds.test.js`)                              | 50 x 3,000 paise against 100,000 captured: exactly 33 succeed, 17 get 400, ledger balanced, final state right; 50 x 2,000 all succeed and end `refunded`.                                                                                                                                                                              |
| Gateway refund failure (`refunds.test.js`)                                             | The reservation is reversed in the ledger and refundable capacity is restored.                                                                                                                                                                                                                                                         |
| Outbox (`outbox.test.js`)                                                              | Signed delivery, exponential backoff (1x, 2x, 4x), dead-letter after N attempts, redelivery, and two parallel dispatchers never double-send.                                                                                                                                                                                           |
| Tenancy and roles (`auth.test.js`, others)                                             | Another merchant's resource is 404; viewers get 403; a merchantId in the body is ignored.                                                                                                                                                                                                                                              |
| Auth (`auth.test.js`)                                                                  | Refresh-token rotation; replaying an old token revokes the whole family.                                                                                                                                                                                                                                                               |
| AI fail-open (`ai.test.js`, `ai/tests`)                                                | AI down, slow or malformed means decision `review`, the payment still succeeds, and a `block` decision never blocks.                                                                                                                                                                                                                   |
| Compose smoke test (`scripts/smoke.mjs`, CI `docker` job)                              | The real containers wired together through nginx: register, login, order, payment, forged webhook rejected, signed capture webhook applied once and its replay is a no-op, partial refund confirmed by gateway webhook, trial balance zero, AI score stored, and the restricted Mongo user gets error 13 on journal update and delete. |
| Gateway outcomes and refund resolver (`gatewayClient.test.js`, `refunds.test.js`)      | 4xx is a definite rejection, timeouts/5xx are `unknown`; unknown refunds are settled by the resolver (webhook, lookup, one re-send), including after a crash between reserve and gateway call.                                                                                                                                         |
| Payment creation (`paymentCreation.test.js`)                                           | Sweeper resolves `created` payments by reference; 20 parallel creates give one payment; late capture on an already-paid order is auto-refunded.                                                                                                                                                                                        |
| Rate limiting, SSRF, headers (`rateLimit.test.js`, `ssrf.test.js`, `security.test.js`) | Mongo-backed limits exact under 20 parallel attempts; private/rebinding targets never connected; CORS allow-list, headers and body limits.                                                                                                                                                                                             |
| Idempotency lease (`idempotency.test.js`)                                              | A crashed request's key becomes retryable after the lease; of 10 concurrent retries exactly one takes over.                                                                                                                                                                                                                            |
| Reconciliation (`reconciliation.test.js`, `settlementFile.test.js`)                    | Three-way match settles clean batches (property test); missing, duplicate and mismatched rows become exceptions, reruns change nothing. Refunds are not reconciled.                                                                                                                                                                    |
| Balance snapshots (`balanceSnapshots.test.js`)                                         | Snapshots equal a full recomputation, are written in the posting transaction, lose no updates under 30 concurrent postings, and drift is detected.                                                                                                                                                                                     |
| Observability (`observability.test.js`)                                                | W3C trace context continues through gateway/AI calls and is stored on payments and outbox events; `/metrics` reflects real activity.                                                                                                                                                                                                   |
| Merchant fraud features (`riskFeatures.test.js`, `ai/tests/test_merchant.py`)          | Velocity per token/IP/merchant, amount vs median and new-device are computed correctly and tenant-scoped; raw IP/token are never stored; the same feature code serves training and Flask. Model metrics are on **synthetic** data.                                                                                                     |
| Frontend (`PaymentsPage.test.jsx`, `RefundForm.test.jsx`)                              | Filters become query params, pagination uses the cursor, refund amounts are exact integer paise, and the Idempotency-Key is reused on retry.                                                                                                                                                                                           |

## Known limitations

- Compose is proven only by the CI smoke run on Linux (the author has no local Docker). `CHAOS=true`, the `flakypay`/`upislow` gateways and a full browser session through the SPA are not covered by it.
- Journal immutability relies on MongoDB roles; a database admin can still change data. The nightly `npm --prefix backend run check:ledger` detects, it does not prevent.
- Idempotency leases rely on the process clock; clock skew between hosts is not tested.
- Gateway/AI/merchant webhooks are at-least-once; merchants must de-duplicate by event id. Cross-event ordering is not guaranteed.
- A capture that arrives after a payment has expired is flagged as an anomaly, not applied. Reconciliation matches captures only, against a mock settlement file; refunds are not reconciled and no real gateway format is tested.
- The production fraud model is trained on **synthetic** merchant-payment data generated by `ai/fraud/merchant.py`; its metrics are measured on data from our own generator, so they show the model recovers the generator's rules, not real-world fraud performance. On a shifted holdout with an attack the model never saw, XGBoost PR-AUC drops from 0.83 to 0.58 and it catches 8% of that attack (see ai/README.md). AI scoring is advisory and runs in the worker, off the request path. See [ai/README.md](ai/README.md).
- Payments are not routed by gateway health, payouts are simulated (mock settlement file), and webhook secrets are stored in plain form (needed for signing).

## How I built this

Designed by me: the rules in AGENTS.md, the state machine, the ledger and posting design, and the idempotency and webhook semantics.
Built with Claude Code from those rules, with tests as the gate: every change had to pass lint, typecheck, format and the test suites
before it was committed, and no test was skipped or loosened to get green.

## Next phases

Routing by gateway health, rule-based and model-based fraud decisions with human review queues, and real gateway settlement formats and refund reconciliation.
