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

## Entry 4: hardening P0-P1 (in progress)

Goal: fix real money/security defects and add production capabilities (checklist in PROGRESS.md).
Changed: typed gateway outcomes; unknown refund status + resolver; payment sweeper and idempotent gateway create; one live payment per order + orphan refund for duplicate captures;
Mongo rate limiting; SSRF resolve-then-check; security headers/CORS/body limits; idempotency lease; journal $jsonSchema; async AI scoring; npm/pip audit in CI and the dependency upgrade it forced (D20-D28).
Verified: backend 286 tests, frontend 14, ai 16, smoke OK, lint/typecheck/format clean (local). CI: P0 push green (run 48244379808); the audit step was red once on real advisories (run 48249735060), fixed by D28, re-run pending confirmation.
Next step: confirm CI green for commit 9b25abf, then P2-1 reconciliation.
