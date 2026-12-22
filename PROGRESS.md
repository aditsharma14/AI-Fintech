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
- [x] P1-5 journal $jsonSchema validator
- [x] P1-6 AI scoring off the hot path
- [x] P1-7 npm audit + pip-audit in CI
- [x] P2-1 reconciliation
- [x] P2-2 balance snapshots
- [x] P2-3 observability
- [x] P2-4 load benchmark
- [x] P2-5 domain fraud features
- [x] P3-1 failure-modes.md
- [x] P3-2 threat-model.md
- [x] P3-3 runbook.md
- [x] P3-4 scaling.md

## SDE-3 round (S1-S9)

- [x] S1 webhook ingest bottleneck (measure, explain, fix, re-measure; snapshot read vs scan)
- [x] S2 honest AI evaluation (shifted generator, calibration, version in /score)
- [x] S3 failure proofs (failover and multi-worker tests, chaos job in CI: run 48286895793 green)
- [x] S4 reconciliation of refunds, chargebacks, partial settlement
- [x] S5 frontend product quality, Playwright e2e, axe (CI run 48326438927 green, e2e job included)
- [x] S6 untested failure-mode rows (captureCrash added; two accepted risks listed)
- [x] S7 OpenTelemetry decision (D40, not adopted), Prometheus alert rules checked by promtool and a sync test (D41)
- [x] S8 docs/engineering-story.md
- [x] S9 wrap up

## Quality round (B1-B5, F1-F6, A1-A8)

Next step: Q0 (green main: Firefox refund e2e), then Q1.. in order. A6-A8, B5, B4 are folded into Q5, Q4, Q3.

- [x] B1 flake not reproduced (20-run proofs, D42); root cause NOT found, left open
- [x] B2 durable gateway-command log, crash injection at each step (D43)
- [x] B3 OpenAPI 3.1 from Zod, contract check on every test response, /api/v1/docs (D44)
- [x] B4 done as Q3 (run 49576483409). Was: slow against the in-memory Mongo suite, so run last, scoped to ledgerService, paymentStateMachine, refundService and the idempotency middleware, incremental, in the background
- [x] B5 done as Q4 (D59). Was: API key scopes and rotation, webhook secret rotation, audit log, CSP, services coverage >= 95%
- [x] F1 design system tokens, light/dark, component kit with tests
- [x] F2 responsive at 360/768/1280 with Playwright screenshots
- [x] F3 SSE real-time payment status
- [x] F4 code splitting, bundle budget, Lighthouse CI >= 95
- [x] F5 cross-browser e2e journeys, axe on every page
- [x] F6 public demo (MSW, GitHub Pages), excluded from normal builds
- [x] A1 serving default by shifted eval, registry, PSI metric and alert, shadow mode (D45)
- [x] A2 LLM layer: fake and ollama providers, pydantic output, retries, timeout, cache, accounting (D46)
- [x] A3 RAG Ops Copilot, hybrid retrieval, 40-question eval, notebook, endpoint, panel
- [x] A4 grounded chargeback evidence pack
- [x] A5 read-only investigation agent, proposals, 15-scenario eval
- [x] A6 red-team suite (ai/tests/test_redteam.py, D60)
- [x] A7 AI observability (ai/llm/observability.py, /metrics, /llm/traces, D60)
- [x] A8 evals as gates, eval-ollama script, ai/README report
- [~] Wrap up: superseded by Q12 (still open)

## Finish round (Q0-Q12), supersedes the open A6-A8, B4, B5 above

- [x] Q0 green main: Firefox refund e2e (page crash after Refund), then 10x full e2e across 3 browsers with zero failures; remove diagnostics (e2e-stability run 48630382895: 10x x 3 browsers, 0 failures; diagnostics removed in c2d7423)
- [x] Q1 zero-flake: flake-guard CI job (backend+frontend 5x shuffled) passed in CI; local flake narrowed to the cold-cache first run (D58 update), never seen on Linux
- [x] Q2 quality gates (D58): DONE and enforced: ESLint complexity/depth/params/lines/cycles, jscpd, knip, ruff, vulture, frontend coverage 90%, ai coverage 95%. MET: backend coverage 98.56/90.54 against 98/90 (gate raised); explicit `any` 32 -> 0 (ratchet 0). CI confirmed green on 3185a83 (ci run 49525526121). `mypy --strict` on ai/ now 0 errors and a CI gate (D65)
- [x] Q3 mutation testing (was B4), scoped, incremental, >= 90%, CI gate (run 49576483409: 95.13 %, every module >= 90 %; docs/sde3/mutation.md)
- [x] Q4 security (D59): key scopes + rotation with overlap, inbound and outbound webhook secret rotation, audit log in the same transaction, nonce CSP, gitleaks job (added, not yet seen green in CI); each with tests in adminSecurity/webhookSecretRotation/webhookSignature/openapi
- [x] Q5 AI finish (real numbers: ai/reports/ollama_2026-12-15_llama3.1-latest.json, D64): A6, A7 done; A8 gate + eval-ollama.py done, llama3.1 run D64 and qwen2.5 comparison D68 finished, README numbers in
- [~] Q6 Razorpay adapter and 19 contract tests exist (fixtures documented-shape, not recorded); live run needs owner keys; wiring behind the gateway interface is quality-round Phase 2
- [ ] Q7 deployment (needs owner: hosting + Atlas M0 secrets)
- [x] Q8 load levels + next bottleneck measured (docs/scaling.md); MongoDB is next, API replicas option added
- [ ] Q9 game day + postmortem
- [x] Q10 docs/DESIGN.md (claims link to code and tests), CI link check scripts/check-doc-links.mjs
- [~] Q11 refactor pass: measured only, no further refactor (D66: 36 functions over a stricter bar in 28 files; limits already CI-enforced at zero violations)
- [ ] Q12 wrap up and final report

### Needs owner

- Q6: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET (test mode) in .env
- Q7: hosting account and Atlas M0 connection strings as GitHub secrets
- Pages is still not enabled on the repository (demo link not live)

## Quality round 2 (autopilot brief, Phases 0-9)

See [docs/quality/progress.md](docs/quality/progress.md).
