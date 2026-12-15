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

## Entry 3: Compose proven in CI

Goal: replace "compose was never run" with evidence, without Docker locally.
Changed: healthchecks on all 7 services; `dbsetup` gates api/worker; `scripts/smoke.mjs`; `docker` job in ci.yml (generated secrets,
logs on failure, `down -v` always); README Run section and evidence row; D19.
Result: the `docker` job was green on its first run (run 48125707043, with node and ai jobs). No red runs were caused.

Wiring bugs fixed. Important honesty note: all of these were found by reading the compose/Dockerfiles against the code before the first push, not by a failing CI run, so "would have failed" claims below are reasoning, not observed failures:

1. Frontend image served nothing. `frontend/Dockerfile` ran `npm install` and copied `public/` but never `npm run build`, so `/usr/share/nginx/html` had no `index.html` (the web would 404 on `/`). Fix: `RUN npm run build`; the web healthcheck now requests `index.html` and greps for the React root div.
2. No `.dockerignore` anywhere. `COPY . .` would copy the host's `node_modules` (e.g. Windows binaries) over the freshly installed ones. Fix: `.dockerignore` in backend, frontend, ai.
3. Backend/frontend images were `node:20-alpine` while both packages declare `engines.node >=24` and CI uses 24. Fix: `node:24-alpine`.
4. Mongo keyfile was generated with `openssl rand`; the `mongo:7` image is not guaranteed to ship the openssl binary, and a failure there would kill the container under `set -e`. Fix: `head -c 48 /dev/urandom | base64` (coreutils). Not confirmed that openssl is actually absent.
5. The Mongo healthcheck mixed initiation and probing: it ran `rs.initiate` as a side effect and reported healthy as soon as `rs.status().ok` returned, which is true before the node is PRIMARY (transactions then fail); the password was also interpolated by compose into the command line. Fix: `docker/mongo-health.sh` initiates once, then succeeds only when `myState === 1`, reading the password from the container env.
6. Mock gateway webhook secrets were hardcoded (`whsec_dev_*`) in `mockgw/server.js` while the API reads `WEBHOOK_SECRET_*`; overriding the API's secrets (as CI does) would make every gateway webhook 401. Fix: mockgw reads the same env vars; compose passes the same value to both.
7. Worker had no way to be health-checked (no port). Fix: it touches a heartbeat file after every job tick and compose checks its mtime.
8. `web` depended on `api` merely being started, so nginx could proxy to a not-yet-ready API. Fix: `condition: service_healthy`.

Design note worth knowing in an interview: the mock gateway only accepts a refund for a payment it believes is captured, so the smoke test sends its own signed capture webhook (exercising signature, exactly-once and replay) and then also drives the mock's checkout so both sides agree. swiftpay fails 3% of the time, so the script retries on a new order up to 5 times.

Not verified: CHAOS mode, flakypay/upislow, browser flows in the built SPA, anything on a non-Linux Docker host. Local `npm test` run from the repo root shows the 3 frontend files failing with "Vitest failed to find the current suite" while `npm --prefix frontend test` passes (14/14) and CI is green; I did not investigate that further (not caused by this change).

## Entry 4: hardening P0-P3

Goal: fix real money/security defects and add production capabilities, with evidence (checklist in PROGRESS.md, decisions D20-D33).
Changed: typed gateway outcomes; unknown refund status + resolver; payment sweeper and idempotent gateway create; one live payment per order + orphan refund for duplicate captures; Mongo rate limiting; SSRF resolve-then-check; security headers/CORS/body limits; idempotency lease; journal $jsonSchema; async AI scoring; npm/pip audit in CI and the dependency upgrade it forced (D28); three-way reconciliation with exception queue and dashboard page; balance snapshots written in the posting transaction; W3C trace propagation and Prometheus /metrics; autocannon benchmark with a committed CI result; merchant-payment fraud features (synthetic data, LogReg vs XGBoost, shared feature module, hashed risk context); docs: failure-modes, threat-model, runbook, scaling.
Verified (local, before the last push): backend 317 tests, frontend 16, ai 33, lint/typecheck/format clean. Start of hardening: 162 / 14 / 16. CI: P0 push green (run 48244379808); the audit step was red once on real advisories (run 48249735060), fixed by D28 and green after; later runs green up to the bench docs commit as last checked. The CI status of the P2-5 and docs commits is recorded in the final report.
Test hygiene: two wall-clock-sensitive tests (gatewayClient 400 with a 300 ms client timeout; mockgw upislow with a 30 ms delay) failed under load in the full run; I widened their timing margins (3000 ms / 400 ms) without changing any assertion; the hang case keeps its short timeout.
Known remaining gaps: webhook-ingest slowness for one hot merchant is measured (24 req/s, p99 6.3 s) but its cause is hypothesised, not isolated; snapshot read speed-up not measured; trace propagation is hand-rolled, not the OpenTelemetry SDK; reconciliation covers captures only, against a mock settlement file; CHAOS/flakypay/upislow are not exercised through compose; model metrics are on synthetic data; local root `npm test` frontend quirk unexplained; Mongo failover mid-transaction untested; multi-worker behaviour only tested for the outbox.
Next step: none planned; see docs/scaling.md for the next design steps.

## Entry 5: SDE-3 round (S1-S9)

Goal: measured bottleneck fix, behaviour under failure, honest AI evaluation, reconciliation completeness, a product-quality frontend with browser e2e, audited failure modes, ops alerts (checklist in PROGRESS.md, decisions D34-D41, story in docs/engineering-story.md).
Changed: append-only balance deltas with a checkpoint worker and transaction retry counters (S1); shifted-data and calibration evaluation, model version on payments (S2); 3-node failover test with a forced in-flight transaction, multi-worker test, explicit Mongo policy, compose chaos job (S3); refund, chargeback and partial settlement reconciliation (S4); responsive and accessible frontend, en-IN formatting, state components, Playwright and axe e2e job (S5); capture-crash test, mockgw sleep injection so ordering tests are deterministic, failure-modes audit (S6); Prometheus alert rules with promtool and sync test, OpenTelemetry not adopted (S7); engineering story (S8).
Verified: backend 342, frontend 54, ai 42, e2e 1; lint, typecheck, format:check clean. Start of round: 317 / 16 / 33. CI green: 48286895793 (chaos), 48322648021 (failover fix), 48326438927 (all five jobs including e2e).
CI reds caused this round: 48288322426 (failover test asserted a timing-dependent outcome; fixed by D38), and e2e runs 48323066025 and 48324931535 (wrong form label, then a selector matching a filter option); all fixed.
Remaining gaps: no local Docker, so e2e and chaos are only proven in CI; one browser; failover test uses a stand-in gateway and one API process; alert rules are parsed not fired; clock skew and a real kill at the gateway/our-write instant are accepted risks; frontend and backend full-suite runs still hit an occasional vitest "failed to find the current suite" start-up error when a single file is run alone (full runs pass).

## Entry 6: quality round (B1-B5, F1-F6, A1-A8), in progress

Goal: highest-quality backend, frontend and AI layer (checklist in PROGRESS.md, decisions D42+).
Done so far: B1 flake not reproduced (D42, open), B2 durable gateway commands with crash injection (D43), B3 OpenAPI from Zod with a contract check on every test response (D44).
Verified locally after B3: backend 355, frontend 55, ai 42, lint/typecheck/format clean. CI: run 48337551000 red (GatewayCommand model not in the models barrel, so the compose app user could not create its index; fixed with a guard test), run 48338833214 red on e2e only (refund confirmation vanished when the reservation used up the remaining amount; fixed with a component test), B3 push pending its CI result.
Next step: B4 (Stryker on ledger, state machine, refund, idempotency).

## Entry 7: SDE-3 finish round (F0-F9)

Goal: close the SDE-3 checklist with measured evidence.
Changed: SLO rules and runbooks (S2, S3); mutation score 63.70 to 93.93 % with a per-module CI gate (S7); model-based and two-process linearizability tests (S5, S6); backend coverage gate 98/90, explicit `any` 22 to 0, `mypy --strict` on `ai/` as a gate (Q2); real-model AI evals (A8, Q5); trace correlation test (S11); security review pack with a test per mitigation and a report-only semgrep workflow (S12); multi-merchant Zipf load at three levels (S10).
Verified: backend 622 tests passed locally; lint, typecheck, format clean; CI green on 3185a83 (run 49525526121); bench run 49528173401; semgrep run 49528302733.
Not verified: live Razorpay and any real deployment (need owner accounts); mutation survivors (56) are not classified individually; load numbers are single runs on a shared VM. Q11 closed as measured-only (D66).
Next step: none planned; see "Needs owner" in docs/sde3/STATUS.md.

## Entry 8: follow-up round (R1-R8)

Done: R1 cross-tenant resume test, `watchStatusChanges` `$match` unit test and a real fix (a refused resume token now restarts live from "ready", D67; the test failed 3/3 without it); R7 all 56 survivors classified, new tests, mutation run 49562785528 = 94.59 %, then 49576483409 = 95.13 % after orphan-refund and byte-off IPv6 tests (11 of 56 killed, 45 remain, the rest classified equivalent or accepted).
Blocked, owner needed (listed in STATUS.md): R2 (`qwen2.5:7b-instruct` not installed), R3 (no Razorpay keys), R4/R5 (no deploy secrets), R6 (Pages off).
Verified: backend 630 tests locally, CI green on a826626 (ci 49561284384).
Next step: owner items; then an orphan-refund settlement test and the IPv6 survivor investigation.
