# AEGIS Lite

> **Live app: not deployed** (needs owner accounts, see [docs/sde3/STATUS.md](docs/sde3/STATUS.md)). **Demo: not live yet** (GitHub Pages not enabled). Everything below is measured locally or in CI; the evidence table is under [Evidence summary](#evidence-summary).

[![ci](https://github.com/aditsharma14/AI-Fintech/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/aditsharma14/AI-Fintech/actions/workflows/ci.yml)

## In one minute

**What it is.** The back office of a payments business. When a customer pays a merchant, this system records the payment, keeps the books (who owns which rupee), sends refunds, tells the merchant what happened, and checks every day that the payment gateway, our books and the bank agree.

**What it promises.**

- **Money is never lost or invented.** Every movement is a pair of entries that cancel out, written together with the status change or not at all. A crash halfway leaves nothing half done.
- **Nothing happens twice.** A retried request, a repeated gateway message or a double click has the same effect as one.
- **One merchant never sees another.** Who you are comes from your login, never from what you send.
- **When something is wrong it says so.** Database down means a clear "try again in 5 seconds", not a wrong answer. Anything that does not add up becomes a named exception for a person to decide.
- **The AI only advises.** It can score risk, answer questions about the runbooks and draft dispute evidence. It cannot move money, change a status or see another merchant's data, and that is tested.

**How you can trust it.** Each promise above is a test that runs on every change, and the strongest ones are also checked by breaking the code on purpose and confirming a test notices (mutation testing). The numbers and the run links are in [docs/quality/progress.md](docs/quality/progress.md); how it is built is in [docs/architecture.md](docs/architecture.md); how money moves, with examples, is in [docs/money-flows.md](docs/money-flows.md).

**What it is not.** It is not connected to a real bank or a real payment gateway, and it has not handled real money. The Razorpay test-mode adapter has never been run against Razorpay. The fraud model learned from made-up data. The full, honest list, each with its reason, risk and workaround, is [docs/known-limitations.md](docs/known-limitations.md).

**Start here.** Run it with the three commands under [Run](#run), then open <http://localhost:8080>.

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

## Live demo

A static build of the UI runs on GitHub Pages with an in-browser mock API (MSW) and seeded data: <https://aditsharma14.github.io/AI-Fintech/>.
It is deployed by `.github/workflows/demo.yml` only after a Playwright smoke test of the same build passes; the workflow builds and tests it on every push but
deploys only once Pages is enabled in the repository settings (Source: GitHub Actions), which has not been done, so **the link is not live yet**. Nothing leaves the browser. The Copilot answers there are canned from five
real doc chunks (a browser cannot run the model); the live Copilot, investigator and everything else described below need the compose stack.
Build it locally with `npm --prefix frontend run build:demo`. See D49.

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

## Evidence summary

Measured numbers with their source. CI run ids are GitHub Actions runs on `main`.

| Area                                            | Before                                | After                                                                                      | Source                                                                                      |
| ----------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| Mutation score (Stryker, backend logic modules) | 63.70 %                               | 95.13 %, every gated module >= 90 %                                                        | run 49576483409 (989a18f), [docs/sde3/mutation.md](docs/sde3/mutation.md)                   |
| Backend coverage (lines / branches)             | 94.4 / 82.8 %                         | 98.56 / 90.54 % (gate 98 / 90)                                                             | ci run 49525526121                                                                          |
| Explicit `any` in backend source                | 22                                    | 0 (ratchet at 0)                                                                           | `scripts/check-no-any.mjs`                                                                  |
| `mypy --strict` on `ai/`                        | 853 errors                            | 0 (CI gate)                                                                                | ci run 49525526121, D65                                                                     |
| RAG, local llama3.1 8B, 50 questions            | n/a                                   | recall@5 hybrid 0.952, groundedness 0.977, IDK accuracy 1.0                                | `ai/reports/ollama_2026-12-15_llama3.1-latest.json`                                         |
| Incident agent, 20 scenarios                    | n/a                                   | root-cause accuracy 0.35, tool validity 1.0                                                | same report                                                                                 |
| Load, 128 connections, one merchant             | webhook capture 83 req/s, p99 2020 ms | 1k merchants Zipf: 118 req/s, p99 1750 ms                                                  | bench run 49528173401, [docs/scaling.md](docs/scaling.md)                                   |
| Concurrency                                     | n/a                                   | model-based test plus two-process linearizability check                                    | [docs/sde3/concurrency-proofs.md](docs/sde3/concurrency-proofs.md)                          |
| Security review                                 | n/a                                   | STRIDE over SSE, deploy, Razorpay, a test per mitigation; semgrep 0 findings (report only) | [docs/security/review-2026-12.md](docs/security/review-2026-12.md), semgrep run 49528302733 |

Never run against Razorpay, and nothing has run on a real deployment (owner accounts needed, see [docs/sde3/STATUS.md](docs/sde3/STATUS.md)); the load numbers are single runs on a shared 4 vCPU VM; the 45 surviving mutants are classified, not all proven equivalent ([docs/sde3/mutation.md](docs/sde3/mutation.md)).

## Correctness evidence

All of these run in CI against a real MongoDB replica set (no database mocking). Counts at the last local run (2026-12-22, `docs/quality/before.md`): backend 668, frontend 142, AI 134 tests, plus Playwright e2e (start of hardening: 162, 14, 16; start of the SDE-3 round: 317, 16, 33).

| Test (file)                                                                                             | What it proves                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ledger property test (`ledger.property.test.js`, fast-check)                                            | Random sequences of postings and reversals always leave every entry balanced, the trial balance at zero, and each account balance equal to the sum of its lines.                                                                                                                                                                       |
| Unbalanced insert bypassing the service (`ledger.test.js`)                                              | The database itself (collection validator, error 121) rejects an unbalanced entry.                                                                                                                                                                                                                                                     |
| Update/delete/drop as the app user (`ledger.immutability.test.js`)                                      | On an auth-enabled replica set, the app's Mongo role can insert and read journal entries but update/delete/drop fail with code 13.                                                                                                                                                                                                     |
| Invariant checker (`ledger.test.js`)                                                                    | An entry written with validation bypassed is found by the nightly recomputation script.                                                                                                                                                                                                                                                |
| Concurrent identical ledger posts (`ledger.test.js`)                                                    | 10 simultaneous postings with one idempotency key create exactly one entry; one reversal per entry is enforced by a unique index.                                                                                                                                                                                                      |
| State machine table (`paymentStateMachine.test.js`)                                                     | All 49 (from, to) status pairs: legal ones pass, every other one throws 409 INVALID_TRANSITION.                                                                                                                                                                                                                                        |
| Transition atomicity (`orders.payments.test.js`)                                                        | If the ledger posting fails, the status change and outbox row roll back (one transaction).                                                                                                                                                                                                                                             |
| Idempotency (`idempotency.test.js`)                                                                     | Same key + body replays the stored response; same key + different body is 422; a concurrent duplicate is 409; 5xx results are not cached; keys are merchant-scoped.                                                                                                                                                                    |
| Webhook signatures (`webhooks.test.js`, `webhookSignature.test.js`)                                     | Forged or tampered requests are 401 and write nothing; a 6-minute-old signature is rejected, 4 minutes accepted; a replayed signature cannot be re-timestamped.                                                                                                                                                                        |
| Same event delivered 5 times, sequentially and concurrently (`webhooks.test.js`)                        | Exactly one capture effect: one event row, two ledger entries, one outbox event.                                                                                                                                                                                                                                                       |
| 100 concurrent capture webhooks (`webhooks.test.js`)                                                    | Exactly one capture, one `captured` history entry, ledger balanced.                                                                                                                                                                                                                                                                    |
| Refund before capture (`webhooks.test.js`)                                                              | The early event is stored as `deferred` and applied automatically once the capture lands; refund and ledger end correct.                                                                                                                                                                                                               |
| Anomalies (`webhooks.test.js`)                                                                          | Amount mismatch and capture-after-failed are flagged `ignored` with a note and never applied; a capture after expiry is booked and auto-refunded (`lateCapture.test.js`, D69).                                                                                                                                                         |
| Poller (`poller.test.js`)                                                                               | Stuck payments are resolved from gateway status, expired after 15 minutes, and a webhook/poller race applies once.                                                                                                                                                                                                                     |
| Over-refund and 50 concurrent refunds (`refunds.test.js`)                                               | 50 x 3,000 paise against 100,000 captured: exactly 33 succeed, 17 get 400, ledger balanced, final state right; 50 x 2,000 all succeed and end `refunded`.                                                                                                                                                                              |
| Gateway refund failure (`refunds.test.js`)                                                              | The reservation is reversed in the ledger and refundable capacity is restored.                                                                                                                                                                                                                                                         |
| Outbox (`outbox.test.js`)                                                                               | Signed delivery, exponential backoff (1x, 2x, 4x), dead-letter after N attempts, redelivery, and two parallel dispatchers never double-send.                                                                                                                                                                                           |
| Tenancy and roles (`auth.test.js`, others)                                                              | Another merchant's resource is 404; viewers get 403; a merchantId in the body is ignored.                                                                                                                                                                                                                                              |
| Auth (`auth.test.js`)                                                                                   | Refresh-token rotation; replaying an old token revokes the whole family.                                                                                                                                                                                                                                                               |
| AI fail-open (`ai.test.js`, `ai/tests`)                                                                 | AI down, slow or malformed means decision `review`, the payment still succeeds, and a `block` decision never blocks.                                                                                                                                                                                                                   |
| Compose smoke test (`scripts/smoke.mjs`, CI `docker` job)                                               | The real containers wired together through nginx: register, login, order, payment, forged webhook rejected, signed capture webhook applied once and its replay is a no-op, partial refund confirmed by gateway webhook, trial balance zero, AI score stored, and the restricted Mongo user gets error 13 on journal update and delete. |
| Gateway outcomes and refund resolver (`gatewayClient.test.js`, `refunds.test.js`)                       | 4xx is a definite rejection, timeouts/5xx are `unknown`; unknown refunds are settled by the resolver (webhook, lookup, one re-send), including after a crash between reserve and gateway call.                                                                                                                                         |
| Payment creation (`paymentCreation.test.js`)                                                            | Sweeper resolves `created` payments by reference; 20 parallel creates give one payment; late capture on an already-paid order is auto-refunded.                                                                                                                                                                                        |
| Rate limiting, SSRF, headers (`rateLimit.test.js`, `ssrf.test.js`, `security.test.js`)                  | Mongo-backed limits exact under 20 parallel attempts; private/rebinding targets never connected; CORS allow-list, headers and body limits.                                                                                                                                                                                             |
| Idempotency lease (`idempotency.test.js`)                                                               | A crashed request's key becomes retryable after the lease; of 10 concurrent retries exactly one takes over.                                                                                                                                                                                                                            |
| Reconciliation (`reconciliation.test.js`, `settlementFile.test.js`)                                     | Three-way match settles clean batches (property test); missing, duplicate and mismatched rows become exceptions, reruns change nothing; refunds and chargeback lines are handled in the next row.                                                                                                                                      |
| Balance snapshots (`balanceSnapshots.test.js`)                                                          | Snapshots equal a full recomputation, are written in the posting transaction, lose no updates under 30 concurrent postings, and drift is detected.                                                                                                                                                                                     |
| Observability (`observability.test.js`)                                                                 | W3C trace context continues through gateway/AI calls and is stored on payments and outbox events; `/metrics` reflects real activity.                                                                                                                                                                                                   |
| Merchant fraud features (`riskFeatures.test.js`, `ai/tests/test_merchant.py`)                           | Velocity per token/IP/merchant, amount vs median and new-device are computed correctly and tenant-scoped; raw IP/token are never stored; the same feature code serves training and Flask. Model metrics are on **synthetic** data.                                                                                                     |
| Frontend (`PaymentsPage.test.jsx`, `RefundForm.test.jsx`)                                               | Filters become query params, pagination uses the cursor, refund amounts are exact integer paise, and the Idempotency-Key is reused on retry.                                                                                                                                                                                           |
| Webhook ingest contention (`transactionRetries.test.js`, `postingContention.test.js`, `bench/results/`) | Append-only balance deltas removed the hot snapshot document: a competing posting retried 25 times before, 0 after; full-stack ingest p99 6281 ms to 465 ms, 24 to 67 req/s on one CI runner (runners differed in CPU model); balance read 7.7 ms vs 332.7 ms full scan at 100k lines. See `docs/engineering-story.md`.                |
| Honest AI evaluation (`ai/tests/test_honest_eval.py`, notebook 03)                                      | Shifted held-out data with an unseen attack: XGBoost PR-AUC 0.827 to 0.575 (catches 8% of the new attack); calibration reported; the model version is in `/score` and stored on the payment. All on **synthetic** data.                                                                                                                |
| Failover and multi-worker (`failover.test.js`, `multiWorker.test.js`, `mongoPolicy.test.js`)            | On a real 3-node replica set an in-flight transaction hit by a primary step-down is re-run exactly once while captures and refunds run; ledger stays balanced; three copies of every worker apply each job once (D36, D38).                                                                                                            |
| Chaos run (`scripts/chaos.mjs`, CI `chaos` job)                                                         | Against compose with duplicated, reordered and delayed webhooks and flaky/slow gateways: invariants hold, 0 recon exceptions in the committed run. One randomised sample per CI run.                                                                                                                                                   |
| Reconciliation of refunds and chargebacks (`reconciliationRefunds.test.js`)                             | Refund lines book once, chargebacks and partial payouts raise exceptions and are never auto-booked, unknown items are exceptions; property test over random files (D37).                                                                                                                                                               |
| Capture crash (`captureCrash.test.js`)                                                                  | A process dying inside the capture transaction leaves nothing half-applied; the redelivered webhook captures exactly once.                                                                                                                                                                                                             |
| Browser e2e and accessibility (`e2e/journey.spec.js`, CI `e2e` job)                                     | Register, order, pay on the mock checkout, see captured, refund, see ledger and reconciliation, with zero serious or critical axe violations on each page visited (chromium only). Component states: `pageStates.test.jsx`, `ui.test.jsx`, `Layout.test.jsx`.                                                                          |
| Alert rules (`docker/alerts.yml`, `alertRules.test.js`, CI promtool step)                               | Every runbook alert has a rule and the reverse; every metric named is exposed; promtool parses rules and config. Rules are parsed, not fired against synthetic data.                                                                                                                                                                   |

## AI evaluation (real local model)

Measured 2026-12-15 on `llama3.1:latest` (8B, CPU, Ollama) with `nomic-embed-text`; report `ai/reports/ollama_2026-12-15_llama3.1-latest.json`, decision D64. CI runs the deterministic fake provider, which is a **pipeline check**, not a quality number.

| Part                               | Result                                                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Retrieval, 50 questions (recall@5) | BM25 0.905, dense 0.976, hybrid 0.952 (hybrid serves)                                                  |
| RAG answers                        | groundedness 0.977, answer rate 0.976, "I don't know" accuracy 1.0, 0 model failures                   |
| Evidence packs, 20                 | fabrication rate 0.0, every pack has claims                                                            |
| Agent, 20 scenarios                | root-cause accuracy **0.35**, tool-call validity 1.0, 3 unusable replies (weak; the agent is advisory) |

### Model comparison (same 50 questions and 20 scenarios, no prompt changes)

| Measure                       | llama3.1 8B | qwen2.5 7B instruct |
| ----------------------------- | ----------: | ------------------: |
| RAG groundedness              |       0.977 |               0.905 |
| RAG answer rate               |       0.976 |               0.952 |
| "I don't know" accuracy       |         1.0 |                 1.0 |
| Agent root-cause accuracy     |        0.35 |                0.40 |
| Agent tool-call validity      |         1.0 |               0.992 |
| Agent unusable replies        |           3 |                   1 |
| Evidence-pack fabrication     |         0.0 |                 0.0 |
| Retries / validation failures |     15 / 18 |               0 / 0 |
| Timeouts                      |           0 |                   1 |

qwen2.5 report: `ai/reports/ollama_2026-12-15_qwen2.5-7b-instruct.json`. Retrieval numbers are identical (the embedding model is the same). The serving model stays llama3.1 (D68). One run per model: a difference of 0.05 on the agent is one scenario.

## Known limitations

The complete list, with the reason for each, the risk and a workaround, is in [docs/known-limitations.md](docs/known-limitations.md). The ones to know first:

- It has never handled real money or touched a real gateway; the Razorpay adapter is test-mode only and has never been run against Razorpay.
- Reconciliation is proved against a mock settlement format; no real gateway's file format is tested.
- The fraud model is trained on **synthetic** data, so its numbers show it recovers our generator's rules, not real-world fraud performance. It is advisory and cannot block a payment (see [ai/README.md](ai/README.md)).
- A database administrator can still edit the ledger; the nightly check detects it, nothing prevents it.
- Webhooks are at-least-once and unordered; merchants must de-duplicate by event id.
- Backups are logical dumps, not point-in-time.

## How I built this

Designed by me: the rules in AGENTS.md, the state machine, the ledger and posting design, and the idempotency and webhook semantics.
Built with Claude Code from those rules, with tests as the gate: every change had to pass lint, typecheck, format and the test suites
before it was committed, and no test was skipped or loosened to get green.

## Next phases

Routing by gateway health, rule-based and model-based fraud decisions with human review queues, and real gateway settlement formats and refund reconciliation.
