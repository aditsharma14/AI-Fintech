# Quality round 2: progress (resume here)

Brief: the nine-phase autopilot brief (money correctness, Razorpay test mode, security and concurrency, reliability, frontend, AI limits, gates, docs, audit). Rules: AGENTS.md; test first with the failing run saved in `evidence/`; no invented numbers; no paid services or owner-only actions (those go to [../OWNER-TASKS.md](../OWNER-TASKS.md)).

Local quirk: a single backend test file cannot be run alone on this machine ("failed to find the runner"); run the full suite (`cd backend && npx vitest run`, about 75 s). Every doc under `docs/` is part of the Copilot corpus; run `node scripts/test-ai.mjs` after doc changes (see D70).

## Phase 0 baseline

- [x] before.md written (measurements, gaps, stale ticks, README claim table)
- [x] PROGRESS.md stale ticks corrected; README stale counts corrected

## Phase 1 money correctness

- [x] Late capture after expiry: ADR D69, books and auto-refunds, one refund per payment (unique partial index). Failing run `evidence/p1-late-capture-FAILING.txt`, passing run `evidence/p1-late-capture-PASSING.txt`.
- [ ] Refund reconciliation: wrong currency, late, partial
- [ ] Fees and tax rounding ADR; fee on orphan refunds
- [ ] Disputes (opened, won, lost): model, state machine, postings, tests
- [ ] Model-based test with disputes, duplicate and reordered webhooks, crashes; saved failing seeds
- [ ] Crash tests between every pair of steps (capture, refund, settlement)

## Phases 2 to 9

Not started. Order of work: finish Phase 1, then 3 (route policy and race tests), 2, 4, 7, 6, 5, 8, 9.
