# SDE-3 Evidence Status

Baseline tracked files: 405 (`git ls-files` captured before starting).
Rule: ADD ONLY — never modify, rename, move, or delete existing tracked files. All fixes/wiring go into `proposals/`.

## Checklist (S0..S14)

- [x] **S0**: Proposals for known bugs (`P001` fixed in local `38e800d`, `P002` fixed in local `c58b330`, ahead of `origin/main`; verified 3x shuffled `paymentStream.test.js` [8/8] and `auth.test.js` [20/20] pass)
- [x] **S1**: RFCs (`RFC-001` Mongo write scaling, `RFC-002` multi-gateway routing, `RFC-003` zero-downtime migrations in `docs/rfcs/`)
- [x] **S2**: (docs/slo.md, docker/slo-*.yml; promtool check + unit tests green in slo workflow run 49495362190, ci run 49495362278) SLOs, error budgets, recording rules, burn-rate alerts, `promtool` CI workflow
- [x] **S3**: (8 runbooks in docs/runbooks, scripts/check-runbooks.mjs in ci.yml and slo.yml) Runbooks per alert (`docs/runbooks/<alert>.md`) + completeness check script & CI job
- [x] **S4**: Game day (`scripts/gameday/`, `docker-compose.gameday.yml`, 6/6 scenarios passed locally, postmortem [2026-12-game-day-1.md](../postmortems/2026-12-game-day-1.md))
- [x] **S5** (payments.model.test.js, docs/sde3/concurrency-proofs.md): Model-based testing (fast-check commands for state machine + refunds + ledger)
- [x] **S6** (concurrency.proof.test.js, two OS processes, docs/sde3/concurrency-proofs.md): Linearizability / concurrency proofs (2-worker concurrent ops + history checker + `docs/sde3/concurrency-proofs.md`)
- [x] **S7** (docs/sde3/mutation.md; run 49576483409: 95.13 %, every module >= 90 %; 56 survivors classified, 11 killed, 45 remain): Mutation-test killers (Stryker surviving mutants >= 90% or documented equivalent)
- [~] **S8**: Razorpay test-mode adapter + contract tests (`backend/src/lib/razorpay.js`, 19 tests, fixtures are documented-shape, not recorded; CI run 49490171545 green). Live e2e skipped: keys needed. Not wired into the API (steps in `docs/razorpay.md`)
- [~] **S9**: Deployment as code, files built, unexercised: owner accounts needed (`render.yaml`/`fly.toml`, `.github/workflows/deploy.yml`, `docs/deploy.md`, uptime workflow)
- [x] **S10** (bench workflow run 49528173401, `bench/multi.mjs`, `bench/results/*multi1000*`, table in docs/scaling.md): Multi-merchant load (1k merchants Zipf-skewed, 3 load levels, per-container CPU, compare single-merchant)
- [x] **S11** (docs/sde3/tracing.md, backend/test/traceCorrelation.test.js): Observability: request correlation (`traceparent` module + design note + S-entry + wiring proposal)
- [x] **S12**: Security review pack (`docs/security/review-2026-12.md`, `backend/test/securityReview.test.js`, report-only `.github/workflows/semgrep.yml`; semgrep run 49528302733: 0 findings, report only; residual risks listed in the review)
- [x] **S13**: Ownership and defence pack (`docs/sde3/defence.md`, 40 staff-level Q&A with exact `file::symbol`, test pointers, weak spots, `[MUST KNOW COLD]` markers)
- [x] **S14**: Wrap up (`docs/sde3/STATUS.md` final, `docs/sde3/README.md`, green CI, push)

## Needs owner

- Razorpay test keys: set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_TEST_ORDER_ID` to run `scripts/razorpay-e2e.mjs` (S8).
- Render account, MongoDB Atlas M0, GitHub secrets `RENDER_DEPLOY_HOOK_URL`, `RENDER_API_KEY`, `RENDER_API_SERVICE_ID` and variable `DEPLOY_URL` to exercise deploy, rollback and uptime workflows (S9). GitHub Pages is not enabled.
- `ollama pull qwen2.5:7b-instruct` for the preferred model in the A8/Q5 evals (only llama3.1 is installed).
- Existing working tree has pre-existing uncommitted edits on `.github/workflows/{bench,ci,mutation}.yml` and untracked `.mut-blocks.json`, `backend/test/idempotencyUnit.test.js`, `backend/test/rateLimitUnit.test.js` (left untouched per ADD ONLY rule).

- R2 (qwen2.5 evals): `ollama pull qwen2.5:7b-instruct` (not in `ollama list`; only llama3.1 8B, llama3.2 3B, qwen3 4B, gemma 2B installed).
- R3 (Razorpay live test-mode run): `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` in `backend/.env` (none present).
- R4/R5 (deploy, live load): GitHub secrets `RENDER_DEPLOY_HOOK_URL`, `RENDER_API_KEY`, `RENDER_API_SERVICE_ID` and variable `DEPLOY_URL` (`gh secret list` shows none).
- R6 (Pages): enable GitHub Pages with Source "GitHub Actions" (`has_pages` is false).

## Proposals

- `P001` (`paymentStream.test.js` shuffle timeout): already committed locally in `38e800d` (`startAtOperationTime` pinned before `ready` + deterministic late-attach regression test).
- `P002` (`login()` timing leak): already committed locally in `c58b330` (fixed dummy bcrypt hash compare on unknown email + `bcrypt.compare` spy test).
- `P003` (`proposals/003-webhook-rejection-metric.patch`, priority P1): emit `aegis_webhook_signature_rejected_total{gateway,reason}` on invalid/clock-skewed webhooks (discovered in S4 Scenario 6).
