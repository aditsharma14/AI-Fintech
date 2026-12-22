# Quality round: baseline ("before")

Measured 2026-12-22 on `main` at f270df8 (Windows 11, Node 24.16, local run; CI figures cite run ids). Raw outputs are in [evidence/](evidence/). Nothing here is estimated.

## Gates and counts

| Measure                  | Result                                                                            | Source                                 |
| ------------------------ | --------------------------------------------------------------------------------- | -------------------------------------- |
| `npm run lint`           | exit 0, 0 warnings                                                                | evidence/before-lint.txt               |
| `npm run typecheck`      | exit 0                                                                            | evidence/before-typecheck.txt          |
| `npm run format:check`   | exit 0                                                                            | evidence/before-format.txt             |
| Backend tests            | 71 files, **666** passed                                                          | evidence/before-backend-test-cov.txt   |
| Backend coverage         | statements 96.82, branches 90.54, functions 98.73, **lines 98.56** (gate 98 / 90) | same file                              |
| Frontend tests           | 19 files, **142** passed                                                          | evidence/before-frontend-test.txt      |
| AI tests                 | **133 passed, 1 failed** locally, coverage 96.14 % (gate 95)                      | evidence/before-ai-test.txt            |
| Mutation (CI, 8 modules) | 95.13 % overall, every module >= 90 %                                             | run 49576483409, docs/sde3/mutation.md |
| Latest push CI           | success (run 49618018278, 49617980254)                                            | `gh run list`                          |
| Scheduled workflows      | uptime, mutation, semgrep, e2e-stability: last runs success                       | `gh run list` 2026-12-22               |

### The failing AI test was my own doing, and exposed a weak gate

`test_eval_gates_with_the_fake_provider` failed (idk accuracy 0.625 < 0.7) after I added one decision entry to `docs/`, which is the Copilot's retrieval corpus. With the entry removed it passes (6 of 8 unanswerable questions refused, exactly one question above the gate). So the gate had zero margin and any documentation change could break it. Fixed in D70 (threshold 0.3 to 0.35, 0.4 tried and rejected), and Phase 8 adds many docs, so this matters. The saved real-model reports were produced at 0.3 and were not re-run.

### Local tooling quirk (not a product bug)

Running a single backend test file (`npx vitest run <file>`) fails with "Vitest failed to find the runner" on this machine; the full `npx vitest run` works. Already noted in WORKLOG entries 3 and 5. Consequence: every backend verification below is a full-suite run (about 75 s).

## Gaps found against the Phase 1 to 9 brief (code and docs read, not yet fixed unless marked)

| Item                                                       | State at baseline                                                                                                                                                         |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Late capture after expiry                                  | Ignored unless another payment paid the order: customer charged, no ledger entry, no refund. **Fixed in D69.**                                                            |
| Disputes (opened, won, lost)                               | No model, service or postings. A chargeback line in a settlement file only raises `chargeback_unbooked`.                                                                  |
| Refund reconciliation: wrong currency, late refund         | Missing, duplicate, amount and fee mismatches exist (`reconciliationRefunds.test.js`); currency and lateness not covered.                                                 |
| Fees and tax rounding                                      | `computeFees` exists (2.00 % fee, 18 % GST, integer paise); rounding rule needs a stated ADR and orphan-refund fee is not modelled.                                       |
| Model-based tests                                          | `payments.model.test.js`, `ledger.property.test.js`, `concurrency.proof.test.js` exist; no disputes, no crash points between every pair of steps, no saved failing seeds. |
| Razorpay                                                   | `backend/src/lib/razorpay.js` with 19 tests; fixtures are documented-shape, not recorded; not wired behind the gateway interface.                                         |
| Route policy test, cross-tenant on every `:id`, race tests | Partly covered by `security.test.js`, `auth.test.js`, `adminSecurity.test.js`; no route-walking policy test exists.                                                       |
| Leases (heartbeat, claim token, retry limit)               | Idempotency lease exists; other workers not audited yet.                                                                                                                  |
| Frontend strict JSDoc checking                             | `tsc` covers the root tsconfig; whether `frontend/src` is under `checkJs strict` is unverified.                                                                           |
| CodeQL, Dependabot, image scan, SHA-pinned actions         | Not verified yet (Phase 7).                                                                                                                                               |

## Stale ticks corrected in PROGRESS.md

| Entry                   | Was                            | Truth                                                                                |
| ----------------------- | ------------------------------ | ------------------------------------------------------------------------------------ |
| B4 (Stryker)            | `[ ]` DEFERRED                 | Done as Q3 (run 49576483409), already stated under Q3                                |
| B5 (scopes, audit, CSP) | `[ ]`                          | Done as Q4 (D59)                                                                     |
| Quality round "Wrap up" | `[ ]`                          | Superseded by Q12, still open                                                        |
| Q5                      | "local Ollama run in progress" | Finished: llama3.1 D64 and qwen2.5 D68                                               |
| Q6                      | "needs owner"                  | Adapter and 19 tests exist; the live run needs keys; wiring is Phase 2 of this round |

## README claims and their proof

Status: **P** = proved by a named test or CI run, **M** = measured in a saved file, **U** = unproven here (stated as such in the README or listed below).

| README claim                                              | Status | Proof / note                                                                             |
| --------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------- |
| Double-entry ledger, DB-enforced balance                  | P      | `ledger.test.js > database-level guarantees`                                             |
| Journal immutable for the app user                        | P      | `ledger.immutability.test.js`                                                            |
| Webhooks exactly-once in effect                           | P      | `webhooks.test.js` (5x and 100 concurrent)                                               |
| Refund over-limit under 50 concurrent requests            | P      | `refunds.test.js` (33 succeed, 17 rejected)                                              |
| Mutation 95.13 %                                          | M      | CI run 49576483409                                                                       |
| Backend coverage 98.56 / 90.54 %                          | M      | evidence/before-backend-test-cov.txt (reproduced today)                                  |
| Compose stack healthy, smoke passes                       | P (CI) | `docker` job; not reproducible locally (no Docker)                                       |
| Failover on a 3-node replica set                          | P      | `failover.test.js`                                                                       |
| Browser e2e and axe on every page                         | P (CI) | `e2e` job; not reproduced locally today                                                  |
| Load numbers (118 req/s, p99 1750 ms, 1k merchants)       | M      | bench run 49528173401; single runs on a shared VM                                        |
| AI numbers (recall 0.952, groundedness 0.977, agent 0.35) | M      | `ai/reports/ollama_2026-12-15_*.json`; produced at copilot threshold 0.3 (D70)           |
| Fraud model metrics                                       | M      | synthetic data only; states 0.83 to 0.58 on an unseen attack in ai/README.md             |
| Live demo link                                            | U      | Pages not enabled; README says "not live"                                                |
| Live app / deployment                                     | U      | needs owner accounts; README says "not deployed"                                         |
| Razorpay test mode                                        | U      | no keys; never run against Razorpay                                                      |
| "Counts at the last local run: 342 / 54 / 42"             | stale  | corrected to 668 / 142 / 134                                                             |
| "56 mutation survivors are not classified"                | stale  | corrected: 45 remain, all classified                                                     |
| "Refunds are not reconciled"                              | stale  | refunds and chargeback lines are reconciled (`reconciliationRefunds.test.js`); corrected |
