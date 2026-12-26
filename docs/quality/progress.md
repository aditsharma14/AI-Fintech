# Quality round 2: progress (resume here)

Brief: the nine-phase autopilot brief (money correctness, Razorpay test mode, security and concurrency, reliability, frontend, AI limits, gates, docs, audit). Rules: AGENTS.md; test first with the failing run saved in `evidence/`; no invented numbers; no paid services or owner-only actions (those go to [../OWNER-TASKS.md](../OWNER-TASKS.md)).

Local quirk: a single backend test file cannot be run alone on this machine ("failed to find the runner"); run the full suite (`cd backend && npx vitest run`, about 75 s). Every doc under `docs/` is part of the Copilot corpus; run `node scripts/test-ai.mjs` after doc changes (see D70).

## Phase 0 baseline

- [x] before.md written (measurements, gaps, stale ticks, README claim table)
- [x] PROGRESS.md stale ticks corrected; README stale counts corrected

## Phase 1 money correctness

- [x] Late capture after expiry: ADR D69, books and auto-refunds, one refund per payment (unique partial index). Failing run `evidence/p1-late-capture-FAILING.txt`, passing run `evidence/p1-late-capture-PASSING.txt`.
- [~] Refund reconciliation: missing, duplicate, wrong amount, fee, partial exist (`reconciliationRefunds.test.js`); wrong currency and late refund NOT done
- [x] Fees and tax: rounding rule ADR D72 and `fees.test.js` (properties); fee on orphan refunds stated as not modelled
- [x] Disputes opened/won/lost: D71, `disputes.test.js` (12 tests), lost-dispute settlement in `reconciliationRefunds.test.js`. Failing runs in evidence/. No API route to list disputes yet.
- [x] Model-based test `money.model.test.js`: two tenants, expiry, late capture, refunds, disputes, replayed and reordered webhooks; the WHOLE ledger of each tenant is compared with an independent model after every command; non-vacuity guard; failing seeds saved to `test/fixtures/money-failing-seeds.json` and replayed. Proof it can fail: two injected bugs caught (`evidence/p1-model-MUTANT1-*.txt`, `MUTANT2-*.txt`). Crashes mid-step are NOT in this model (see next item).
- [ ] Crash tests between every pair of steps (capture, refund, settlement)

## Phase 3 security and concurrency

- [x] Route-walking policy test (`routePolicy.test.js`, D73): auth or stated reason, permission, rate limit, Idempotency-Key and strict body on writes. It found: 12 writes without Idempotency-Key, no rate limit on the authenticated API, none on refresh/logout, non-strict API-key body, and `authenticate` running twice on `/payments`. All fixed. Failing run `evidence/p3-route-policy-FAILING.txt`.
- [x] Secret-returning writes accept an Idempotency-Key without storing the secret (`idempotencySecrets.test.js`)
- [x] Per-merchant API rate limit and refresh/logout limit, with tests (`rateLimit.test.js`)
- [x] Operator objects ($ne, $in, $gt, $where) in every declared body and query field are 400; malformed `:id` is 4xx never 5xx (`routeInjection.test.js`, 57 tests). No defect found: this is a proof, run `evidence/p3-injection-PASSING-first-complete-run.txt`.
- [x] Cross-tenant on all 13 `:id` routes with A's real ids and an unchanged-snapshot check (`crossTenant.test.js`); a dropped `merchantId` filter is caught (`evidence/p3-cross-tenant-MUTANT-no-merchant-filter.txt`). No defect found.
- [x] Role x route and single-scope-key x route matrix (`permissionMatrix.test.js`, 292 tests). No defect found.
- [x] Actor re-checked inside the transaction for refunds and every audited admin action (D74, `actorRecheck.test.js`): revoked/expired/other-merchant key, demoted and removed user. Failing run `evidence/p3-actor-recheck-FAILING.txt`.
- [x] Races, 50 runs each (`races.test.js`, `actorRecheck.test.js`): double refund, refund vs dispute, capture vs expiry, key revoked while refunding. Run 4 (`evidence/p3-races-run4.txt`): capture vs expiry captured 18 / expired 32; refund vs dispute refund-first 32 / dispute-first 18; revoke race refund won 36 / lost 14. A first version of two races only ever exercised ONE order (0 of 50), so a staggered start and a both-orders assertion were added. 'Member removed mid-request' is covered as a removed or demoted user (there is no membership API).
- [ ] Leases: heartbeat, claim token, retry limit, stale worker cannot write
- [ ] Webhook secret encrypted at rest; rotation exists (D59); no-secret-in-logs test

## Phases 2, 4 to 9

Not started. Order of work: finish Phase 3, then 2, 4, 7, 6, 5, 8, 9.

## Test-environment notes (this Windows machine)

- `npx vitest run` sometimes reports "failed to find the runner" for every file; re-running works. Single-file runs always fail. Piping the output into `head` also breaks it. Use a redirect to a file.
- Many full runs in a row exhaust Windows ephemeral ports (`EADDRINUSE`); wait about 90 s. One such run was discarded, not counted as evidence.
- Under load, one run each showed `refunds.test.js > 50 concurrent refunds ... refunded` failing (8000 paise left pending) and `investigations.test.js` ECONNRESET; both passed on re-run. Not understood: if it recurs on CI it is a real finding.

## Phase 4 (in progress)

- Done: 503 + Retry-After mapping, `/ready`, request deadline (D75). Evidence: `evidence/p4-unavailable-*.txt`.
- Done: clear startup failure, graceful shutdown for API and worker scheduler (D76). Evidence: `evidence/p4-shutdown-*.txt`. Note: a run that overlapped my own manual node processes failed 8 tests and was discarded; the clean rerun passed 1187.
- Done: backup/restore drill (D77, `evidence/p4-backup-*.txt`, `docs/runbooks/BackupRestore.md`).
- Done: three failure drills with postmortem `docs/postmortems/2026-12-drills-phase-4.md` (stale outbox worker: defect fixed, D78; database gone: no defect; poison webhook: no defect, one gap noted).
- Phase 4 complete except: the claim-token pattern is only on the outbox; refund resolver, payment sweeper and gateway-command sync still rely on state checks (Phase 3 leftover).

## Phase 3 leftovers closed (2026-12-23)

- Outbox claim token fences stale workers (D78). Refund resolver, payment sweeper and gateway-command sync still rely on state checks, not a token: listed for Phase 8 known limitations.
- Webhook signing secrets encrypted at rest with rotation (D79, `evidence/p3-secrets-at-rest-*.txt`, `docs/runbooks/SecretsRotation.md`). New required production env var `SECRETS_ENCRYPTION_KEY`: owner must set it on Render (added to `docs/OWNER-TASKS.md`).
- No secrets in logs proven by a real child process at trace level, with a mutant that logs a login body being caught (`evidence/p3-no-secrets-in-logs-*.txt`).
- Still open in Phase 3: path params are not schema-validated (only proven 4xx); order and payment creation, reconciliation resolve and investigation decision are not actor-rechecked.

## Phase 2 done (2026-12-23)

- Razorpay test mode wired behind the gateway interface, off by default, live keys refused at startup (D80). `backend/test/razorpayWiring.test.js`, evidence `p2-razorpay-wiring-*.txt`. NEVER RUN AGAINST RAZORPAY: fixtures are documented shapes, not recordings. Owner steps added to `docs/OWNER-TASKS.md`.
- Remaining order: Phase 7 (gates), 6 (AI), 5 (frontend), 8 (docs), 9 (audit prompt). Phase 1 still open: crash tests between every pair of steps (capture, refund, settlement), refund reconciliation wrong currency and late refund.

## Phase 7 in progress

- Done: workflow and container policy test (D81): timeouts, SHA pins, permissions, Dependabot, CodeQL workflow, Trivy workflow, non-root read-only containers (verified with a local `docker compose up`).
- To check in CI after push: first runs of `codeql` and `image-scan` (a red first run is a real finding to fix).
- Still open in Phase 7: coverage floors for middleware, routes, repositories, workers; per-file Stryker floors for reconciliation, dispute and payment services; Schemathesis with no 5xx.

## Phase 6 done (2026-12-23)

- AI safety matrix, exact data flow (`docs/ai-data-flow.md`), foreign ids scrubbed from AI text, synthetic-label test, UI label (D83).
- Phase 7 additions: coverage gate over all src (D82), Schemathesis in CI (found: compose api had no AI_URL, so Copilot, investigations and evidence packs were 503 in the stack; fixed). Stryker floors for new files: the local dry run timed out twice while other work was running; add the files to `backend/stryker.config.json` and let the scheduled mutation workflow measure them.

## Phase 1 crash pairs (backend/test/crashPairs.test.js)

Dies after each of the 5 write steps in capture and each of the 4 in refund settlement; 9 tests. No defect found: all passed on the first run (`evidence/p1-crash-pairs-PASSING.txt`). The injection is proven live because each test first asserts the webhook answered 5xx and the books are unchanged. Settlement here means refund settlement (settlementService); there is no separate payout batch.

## Phase 5: strict JSDoc checking of the frontend

`tsconfig.frontend.json` (strict, checkJs) is part of `npm run typecheck` and CI. First run: 81 errors (`evidence/p5-frontend-typecheck-FAILING.txt`), now 0. It found one real bug: `demo/start.js` passed `onUnhandledRequest`, which msw 3 does not have (it is `onUnhandledFrame`), so the setting was silently ignored. Limit: API response objects are typed as `Record<string, any>` in page callbacks, not generated from the OpenAPI spec.

## Phase 5 gates added

- `e2e/a11y.demo.js`: axe, **any** impact, zero violations on 13 pages (8, then 5 added in audit round 1) x light/dark x 1280/360 px. First run failed 32/32 on one rule (`region`: the demo banner sat outside a landmark); fixed by making it an `<aside>`. Evidence: `p5-axe-zero-FAILING.txt`, `p5-axe-zero-PASSING.txt`.
- `e2e/keyboard.demo.js`: skip link first and working, every tab stop named and with a visible focus ring, phone menu opens with Enter and closes with Escape. Passed after fixing the probe (a date input's picker button sits in the browser's shadow tree; that was a probe artifact, not an app defect: `p5-keyboard-FAILING-probe-artifact.txt`).
- `e2e/visual.demo.js` + `e2e/run-visual.sh`: 52 Linux baselines in `e2e/visual-baselines` (32 before audit round 1; all regenerated because the navigation gained links, and 5 pages added), generated and verified in the pinned Playwright image (`mcr.microsoft.com/playwright:v1.65.2-noble`); a second run in a fresh container matched; a one-line CSS change fails it (`p5-visual-regression-CATCHES-CHANGE.txt`). CI job `visual` runs it in the same image. Baselines are Linux-only; the test skips elsewhere.
- `frontend/test/viewerPermissions.test.jsx`: the viewer role sees no refund form, evidence button or endpoint form.

## Phase 7 mutation, round 1 result (run 51349949181, honest)

First full run over the new scope scored 84.16 % overall; under the 90 floor: secretBox 72.9, shutdown 67.7, idempotency 76.5, actorGuard 81.3, disputeService 82.3, paymentService 69.7, reconciliationService 74.6, webhookService 85.8, outboxDispatcher 74.5, scheduler 81.1. Not lowered: tests are being added for the survivors (secretBoxUnit, shutdownMutants, actorGuardUnit, idempotencyMutants, outboxDispatcherMutants so far).

## Defect found by Schemathesis (CI run 51349944571), fixed test-first

`POST /copilot/ask` with `{"question": "00\u001f"}` returned 503. Cause: Express trimmed with JavaScript `trim()` and accepted it; the AI service strips with Python `strip()` (which also removes `\x1c-\x1f` and NEL), saw 2 characters, answered 400, and we mapped any AI failure to 503. Two validators disagreed. Fix: the schema also measures with Python's strip rule, so the request is a 400 before the AI is asked. Evidence: `p7-copilot-validation-FAILING.txt` / `-PASSING.txt`, test `copilotValidation.test.js`. Reproduced locally with the CI seed 97147717815173231578717644993450210695 against the compose stack.

## Phase 8 docs

New: `docs/architecture.md` (diagrams, parts, guarantees), `docs/money-flows.md` (worked postings, fee numbers recomputed by a test), `docs/decisions-index.md` (all 83 decisions, kept in step by a test), `docs/known-limitations.md` (14 entries, each with reason, risk, workaround; structure enforced by a test), a threat-model table for D73 to D83, a founder-readable "In one minute" at the top of the README. `backend/test/docsConsistency.test.js` (66 checks) failed first (`evidence/p8-docs-test-FAILING.txt`) and found real drift, now fixed: `docs/state-machine.md` omitted `created -> failed`; `ledger-postings.md` said a capture after `failed` is never applied (it is auto-refunded when the order was paid); the game-day postmortem cited a runbook file that never existed; the README said webhook secrets are stored plain (they are encrypted, D79) and that the author has no local Docker. `scripts/check-doc-links.mjs` now walks `docs/` recursively plus `ai/README.md` (45 files, was 19). AI suite re-run after the doc changes: 134 passed, 96.14 % coverage.

## Final state before audit (commit 9441725)

- Currency defect, found by reading the webhook code and fixed test-first: a `payment.captured` event in a non-INR currency with the right amount was booked as rupees. Now ignored as `anomaly:currency_mismatch` (`backend/test/currencyMismatch.test.js`; `evidence/p1-currency-mismatch-FAILING.txt` / `-PASSING.txt`). (An earlier version of this note said refund events carry no currency; that was wrong: the mock gateway sends one and the Razorpay refund entity has one. Corrected in audit round 1, D85.)
- Mutation gate defect: the floor step piped into `tee`, which hid the failing exit code, so run 51368290255 reported success with secretBox at 79.66 %. The step now uses `shell: bash` (pipefail). secretBox helpers became function declarations so Stryker can mutate and kill them; four equivalent or load-time mutants carry a Stryker-disable comment with the reason.
- **Mutation, run 51380054346 (success, floor enforced), per file:** secretBox 100, shutdown 96.88, ssrf 93.06, idempotency 96.04, rateLimit 95.45, actorGuard 96.88, disputeService 98.62, ledgerService 97.87, paymentService 98.68, paymentStateMachine 91.11, reconciliationService 91.75, refundService 92.00, settlementService 100, webhookService 98.48, outboxDispatcher 95.10, scheduler 97.06. All files 95.57.
- **CI run 51380052644 (success):** backend 1437 tests, frontend 144 tests, AI 134 tests (96.14 % coverage); backend coverage 97.89 % statements, 91.54 % branches, 99.04 % lines; Schemathesis 2101 generated, 2101 passed; e2e 18 and 32 passed. CodeQL 51380052690, semgrep 51380052676, demo 51380053039 green on the same commit. Latest scheduled runs: uptime 51319088665, e2e-stability 50775234533, image-scan 51358981201, slo 51365855752, all success.
- `docs/quality/audit-prompt.md` written for a fresh session.

## Not proven

- Razorpay: the adapter has never been run against Razorpay itself (no account, no keys); it is tested only against fixtures written from the documented shapes (not recordings). No real money or live keys.
- Mutation covers the 16 listed modules only; routes, models and the frontend are not mutation-tested.
- Visual baselines are Linux-only and cover 13 pages in 2 themes and 2 widths; no real-device or screen-reader test.
- The scheduled uptime and e2e-stability runs predate the last commit.
- Dependabot PRs (about 30) are untriaged; none merged.
- Local test-runner flake needed `--pool=vmThreads`; CI uses the default pool.
- Items in `docs/known-limitations.md` remain open by design.

## Audit round 1, item 5: screens and browser tests

- New real-stack journeys (`e2e/access.spec.js`, chromium and firefox run locally, 5 passed in each; webkit is not installed on this machine and runs only in CI): team invite, accept, role change, session end, removal and last owner; password change and reset from the console-mail link; disputes; orders, audit log, key scopes and rotation, and the required reconciliation note. Demo browser tests: `e2e/access.demo.js`.
- The first run found three real defects, fixed with the tests kept: a button whose accessible name did not contain its visible text on the team page (axe `label-content-name-mismatch`), the demo's reset link doing a full reload that wiped the in-memory API, and scope checkboxes smaller than 24 px and wider than a phone. The navigation overflowed at 768 px once it had 13 links, so it now collapses below 1024 px.
- A contract test found the frontend list of key scopes missing `apikeys:read`.

## Audit round 2

- **A1 (`unavailable.test.js:103`, 503 under CI):** not reproduced locally. The inference is a 300 ms budget around a real database call on a loaded runner; the "fast request" check now uses an app with a 30 s budget, so it tests "no timeout headers on a normal request", not CI speed. The 503 path itself is still tested with the tight budget.
- **A2 (recon resolve e2e):** the test missed the now-required note. It now fills it and clicks "Resolve with note".
- **A3 (password e2e, chromium only, CI only):** root cause found with extra diagnostics in the test (e2e-stability run 51533957703): the Email field held an empty string right after `fill`, with no request sent. Clicking "Forgot password?" changes the address bar before the new page is drawn, so under CI load in chromium the test filled the sign-in page's Email field and the page then swapped. It is a test race, not a product bug (a person types after the page appears). The step now waits for the "Forgot password" heading first (commit `957befd`). Earlier guesses, the per-IP password limit and the compose logs, were wrong or unneeded: the limit is still lifted for browser runs because three browsers register many accounts from one address, which is a separate reason. The request-and-field diagnostics stay in the test. After the fix, e2e-stability run 51540215042 had no chromium or webkit failure in 10 repetitions; its 30 firefox failures were all "Too many requests" because that workflow did not lift the per-IP password limit, now lifted (`54b4a0c`). A second stability run (51548022644) still lost the signed-in pages in firefox from repetition 14 on; the per-IP session limit (600 per 15 minutes) was the suspected cause and is now lifted for that workflow (hypothesis, not logged). Run 51553670809, with both limits lifted, passed all ten repetitions in the three browsers.
- **A4 (mutation ENOENT):** `moneyPaths.test.js` reads `docs/` outside the Stryker sandbox, so it is excluded from the Stryker run only (it kills no mutants); every money module stays in the mutate list and the floor stays at 90.
- **Items 5, 6, 10 (holds):** resolving a held capture or refund needs an explicit outcome and closes it in one audited transaction (`exceptionResolutionService`); held refunds leave the resolver queue; `docs/held-states.md` lists every waiting state with who ends it, the screen and the test (ADR D89). Evidence: `r6-held-*`.
- **Item 7 (dispute anomalies), 8 (reset links), 9 (console mailer in production):** evidence `r6-dispute-anomaly-*`, `r6-reset-links-*`, `r6-console-mail-prod-*`. The compose stack found a defect in item 8: the new unique index collided with the old plain one on an existing database and the API would not start. Evidence `r6-index-upgrade-*`; the unique index now has its own name because the app's database role cannot drop indexes.
- **Mutation after round 2:** the first run that actually executed mutants (run 51528444010) scored `settlementService` 80.35 % against the floor of 90; every other module was over it. `test/settlementHolds.test.js` pins what the holds record, log and roll back (the new tests passed on first run: they kill surviving mutants, they are not regression tests that failed first). The floor was not changed.
- Audit round 1 is closed out in `round-1-fixes.md`.
- Whole real-stack e2e run locally before pushing: 24 passed (chromium and firefox, per-IP auth limits lifted as CI does). WebKit is not installed here.

## Audit round 5

- **Item 1 (refund made outside the app):** `refund_unknown` and `refund_repeated` take `book_external_refund` (recorded at the gateway's id and amount through the one refund path, within what the payment can still take, else 409 and the review stays open) or `not_refunded`. One gateway refund id books once (`REFUND_ALREADY_BOOKED`). Evidence `r9-external-refund-*` (13 of 13 failed first).
- **Item 2 (wrong amount booked):** `book_refund` books what the gateway moved and frees the rest; another currency is a 409. The exception and the screen carry both amounts and both currencies. The same rule is applied to a held refund through a new outcome `book_gateway_amount`, which the random test showed was missing.
- **Item 3 (random test):** `randomHistories.test.js` plays seeded histories against an independent record of the gateway (30 by default, about 15 s; `HISTORY_SEED` and `HISTORIES` replay or widen it, and the seed is printed on failure). It is excluded from the Stryker run for speed. 600 histories from seed 1000 and 700 earlier passed after the fixes (`r9-random-histories-600-PASSING.txt`); three deliberate breakages are caught (`r9-random-SABOTAGE-*`).
- **Defects found on the way, fixed with tests:** a refund booked after another one was still waiting overwrote the payment's reserved total with a stale read; a second gateway id under one of our refunds was hidden behind the hold of the first; a correct event that settled a held refund silently closed the hold for the other id.
- **Item 4 (walk, no fixes):** `walk/round-5-walk.md`, 17 reproduced findings ranked by harm, one that needs a repeated id, five suspected.
- **CI:** the demo smoke test read the payment list before it loaded (run 51604860464); it polls now.

## Audit round 6, batch A: money

- **Item 1 (one gateway refund booked twice):** reproduced by `r10MoneyOnce.test.js` (12 failures first, `evidence/r10-batch-a-FAILING.txt`). One booking per gateway refund id is now enforced in `applyRefundProcessed`, with a unique partial index behind it (ADR D92); our own request ends truthfully (`failed`, `duplicateOf`, reservation freed, no second ledger entry). Both orders and both at once are tested.
- **Item 2 (no truthful way to close):** `recorded_elsewhere` on refund_unknown, refund_repeated, refund_mismatch and capture_mismatch; what stays refundable afterwards is written in D92.
- **Item 3 (P1):** the review is keyed by payment as well as gateway id.
- **Item 4 (random test):** two payments per merchant, disputes, outside events that carry the id of one of our own refunds, misattributed ids, and a person deciding then the resolver (and the reverse). Sabotage: with the guard and the index removed the test fails with "gwr_… was booked 2 times" (`evidence/r10-random-SABOTAGE-no-one-booking-per-id.txt`).

## Audit round 6, batch B: misleading or stuck

- Batch A closed on commit `e45bd6e`: ci 51658801070, demo 51658801264, codeql 51658801160, slo 51658808799, mutation 51658819388, e2e-stability 51658813990 (all success). The first push of batch A (`e26fead`) failed the mutation floor on three files (89.84 %, 89.39 %, 89.95 %); `r10Pins.test.js` pins the new words, keys and branches and the floor stayed at 90.
- **R1:** the payment returns `reviewReason`; the banner and the 409 say the real reason (dispute, unknown refund, refund after release, repeated refund).
- **R2 and S1:** notes are written in rupees (`₹200.00`, `5.00 USD`); the dialog shows "We asked for" and "The gateway reported" beside the options.
- **R5:** each review carries `paymentId`; the row has a readable label and a link to the payment, each Resolve button names its row, and the dialog title names the item.
- **R3:** `RouteBoundary` keeps the header and menu when a page cannot load and offers Reload; the root has one too, and a failed chunk preload no longer ends in a blank page.
- Tests written first: `evidence/r10-batch-b-FAILING.txt` (8 backend and 6 frontend failures). Old tests that pinned paise in notes were updated to rupees, the contract R2 asked for.

## Audit round 6, batch C: duplicates and lost work

- Batch B closed on commit `5c1ffac`: ci 51666320218, demo 51666319928, codeql 51666320005, slo 51666354992, mutation 51666363904, e2e-stability 51666359368 (all success). Its first push (`b7d3bf4`) failed ci: the e2e test filled the field by a loose label that now also matched a Resolve button whose name carries the reference; the locator is exact now (run 51664272702).
- **R4 and R16:** the cause was not a missing disabled button. TanStack's `mutate` sets its pending state a moment later, so two quick clicks both passed. `useSubmission` refuses a second start synchronously and keeps one Idempotency-Key per submission: the same key for a retry of the same payload, a new one after a success or when the payload changes. Applied to orders, API keys, invitations and the resolve dialog.
- **R6:** the one-time API key and invitation link dialogs ignore Escape and the backdrop; only "I have copied it" closes them.
- **R7:** a lapsed session no longer throws the page away: a "Your session ended" dialog signs in again on top of it (the draft stays). A deep link asked for while signed out is returned to after sign-in.
- **R8:** a viewer sees no Resolve buttons, no API keys or Test checkout links, and a refusal for lack of permission has no "Try again".
- Tests first: `evidence/r10-batch-c-FAILING.txt` (9 of 13 failed).
- Local e2e (chromium) after the change: the access specs passed; the journey specs hit the per-IP register limit from repeated local runs ("Too many requests"), which CI lifts.

## Audit round 6, batch D: small

- Batch C closed on commit `8f3932b`: ci 51730921766, demo 51730921794, codeql 51730921773, slo 51731055047, mutation 51731066006, e2e-stability 51731060323 (all success).
- **R9:** a short reset or invitation token gets the same "not valid" answer as an unknown one (the schema accepts 1 to 200 characters).
- **R10:** after a failed submit, focus moves to the error alert instead of the page body.
- **R11:** the date inputs share the focus ring.
- **R12:** payment id, order and account links have a target of at least 24 px.
- **R13:** a 429 says how long to wait, from Retry-After ("Try again in about 3 minutes").
- **R14:** with no filters and no payments the page says "No payments yet." with links to Test checkout and API keys; with filters it still says "No payments found."
- **S2:** the skip link moves focus to the main region.
- Tests first: `evidence/r10-batch-d-FAILING.txt` (8 frontend and 2 backend failures). Two old tests that expected "No payments found." on an unfiltered empty list now expect the first-run text (the R14 contract).
- **Left recorded, not fixed:** R15 (console 404/401 noise from logged-out probes; harmless), R17 (a reload clears drafts; needs draft persistence, a separate design decision), S3 (duplicate-email enumeration; a security versus usability trade-off for the owner), S4 (composite reference clipping; largely covered by the readable label in R5), S5 (blank time on a slow network; not reproducible without a real slow network).
- The visual baselines of payments and orders (8 images) were regenerated in the pinned Playwright image after the larger tap targets (R12) changed their layout; ci run 51735642149 had failed on them.
- Batch D closed on commit `661eaef`: ci 51741832920, demo 51741832806, codeql 51741832827, slo 51741837896, mutation 51741853403, e2e-stability 51741845788 (all success). Two earlier pushes failed and were fixed: `1665b97` (visual baselines of payments and orders changed with the larger tap targets; regenerated in the pinned image in `d8a30f2`) and `d8a30f2` (the first-run hint repeats the nav links, so the e2e locators now go through the navigation). The ci e2e job of `661eaef` stalled for 30 minutes in the browser install step, was cancelled and its failed job rerun; it passed.
- Re-walk of every fixed row: `walk/round-6-rewalk.md` (one row per finding, test, commit, before and after shot). It found one new small gap, the payment link in a review (16 px high at 360 px), fixed with a test first in `e331fad` and `48f11ef`.
- Batch D closed (final code commit) on `48f11ef`: ci 51749145709, demo 51749145653, codeql 51749145617, slo 51749146163, mutation 51749154100, e2e-stability 51749150231 (all success). The earlier closing commit `661eaef` also had all six green (see above).

## Audit round 7

- **1, 2 (wrong clicks):** a report that contradicts a person's answer opens a review again and the note says who closed the last one, when and as what. Only an identical report after `recorded_elsewhere` stays quiet. `recorded_elsewhere` is refused with 409 `REFUND_COULD_BE_BOOKED` when the refund fits the payment; the review shows what is still refundable. Test: `backend/test/r11WrongClick.test.js`.
- **3 (random histories):** a `wrongClick` step and the invariant "a gateway report the books contradict has an open review, or a `recorded_elsewhere` for those exact figures". With the fix sabotaged the run fails (`evidence/r11-random-SABOTAGE-wrong-click-stays-silent.txt`). One run of 2,000 histories, seed 7000, passed (`evidence/r11-random-2000-PASSING.txt`). The first 2,000 run had found a real gap (a later report under the same reference overwrote the earlier answer); it is fixed with `earlier` snapshots.
- **4 (readable code):** the three services and the demo handlers are split by job. Lint now enforces 300 lines per file, 140 per line, 40 per function. **Not finished:** about 37 functions in 36 files are still over 40 lines and are held by a per-file ceiling in `eslint.config.js`, not fixed.
- **5 (types):** response types and path-parameter patterns are generated from the OpenAPI spec (`scripts/gen-api-types.mjs`, checked in CI). Audit and round references are removed from comments.
- **6 (planted bugs):** 40 planted, 32 caught, 8 missed; 7 of the 8 are now caught by whole-class tests, 1 is an equivalent mutant. Table: `planted-bugs-round-7.md`.
- **7 (Razorpay):** `docs/razorpay-setup.md` and `scripts/razorpay-flows.mjs` (not run: it needs the owner's test keys, see `docs/OWNER-TASKS.md`).
- No usage meter could be read in this session, so the stop at 23 points was not applied; the work was stopped by the brief's own end (all six workflows).
- **Closed on `15cee25`:** ci 51815715637, demo 51815715686, codeql 51815715669, semgrep 51815715659, slo 51815719612, mutation 51815715816, e2e-stability 51819441457 (all success).
- Two things went wrong on the way and were fixed: the first mutation run after the split found `reconciliation/shared.js`, `list.js`, `booking.js` and `webhook/refunds.js` under the 90 floor (pins in `backend/test/r11MutantPins.test.js`; the three mutants that cannot be told apart carry a Stryker disable with the reason; the score check now counts only files the config still mutates), and a pin matched another test's row under shuffled order (flake-guard, fixed in `73c37cd`).
- e2e-stability failed once on `15cee25` (run 51815723405: one Firefox test of 360, the Payments heading after a password-reset login, 10 s timeout; no artifact was kept) and passed on a rerun of the same commit. A flake that is not understood, not a fix: if it repeats, the test needs a trace on failure.

## Audit round 8

Four gaps reproduced on a captured payment of 50000, a failing test first for each (`backend/test/r12Capacity.test.js`, `r12Reports.test.js`). ADR: D93 in `docs/decisions.md`.

- **Gap 1:** `refund_mismatch` reviews now name their payment (and block refunds on it while open); open and resolved ones are backfilled at start (`db/reviewPayments.js`). `recorded_elsewhere` on them is judged after our own reservation is given back, and points to `book_gateway_amount`. Commit `69a9535`.
- **Gaps 2 and 3:** when capacity can come back (a refund of ours rejected or released, a dispute won, any person's answer on the payment), every `recorded_elsewhere` answer on that payment that fits now is opened again in the same transaction and refunds stop. A repeat report runs the same fit check. The only places capacity is freed are `releaseRefundCapacity` (called by `giveBackReservation`) and `dispute.won`. Commit `69a9535`.
- **Gap 4:** every distinct report about one gateway refund id stays on the open review (`reports`). Answering needs `seen`; a stale page gets 409 `REVIEW_CHANGED`. Booking with several reports needs `figures` (one of the reports). The page shows all reports and asks which to book. Commit `fd5b8a0`. The reconciliation page was split into `pages/reconciliation/` to stay inside the size limits.
- **Item 5 (random histories):** new steps for refund mismatches, "recorded elsewhere" reached for first, capacity held and coming back (a quiet refund rejected, a dispute won, a mismatch booked), changed figures while a review is open, and answers from a page that missed a report. After every step a refund request on a payment with a blocking review must be refused. New invariant: a gateway refund we were told of is booked, or covered by an open review that blocks refunds, or dismissed with `recorded_elsewhere` by a person who read its latest figures when it could not be booked and still cannot. `not_refunded` never covers (D93).
- **Each fix removed once** (`evidence/r12-random-SABOTAGE-*.txt`): nine fixes are found by the histories. The tenth, "a repeat report runs the fit check", is redundant inside the histories because the reopen hooks already open the review; it is pinned by two tests that fail without it (`evidence/r12-tests-SABOTAGE-repeat-report-skips-the-fit-check.txt`).
- **Passing run:** see `evidence/r12-random-PASSING.txt`. A first attempt at 2,000 histories in one process stopped after about an hour with an infrastructure error (`order.body.data` was null on creating an order; no invariant failure was reported); the run was repeated as four fresh processes of 500 (seeds 7000 to 8999).
- **A mistake on the way:** the sabotage runner counted failing histories from the vitest message, which is cut off when many fail; four rows first said "0 of 150" while the run had failed. Those were rerun with 60 histories.
- **Item 6 (Firefox password-reset timeout): not found.** e2e-stability now keeps traces and screenshots of failures as an artifact (`e2e-failures`) and a dispatch can repeat one test in one browser. The test ran 60 times (run 51847738527) and 100 times (run 51848890921) on Firefox, and the whole suite 10 times on Firefox (run 51848895840, 120 tests): all passed. One hypothesis, not shown: the test goes to `/login` right after clicking "Set new password", which can cancel the reset request before it reaches the server. No change was made to the test.

## Audit round 9

- **Item 1 (late capture after an outside refund): real, fixed.** A failed or expired payment with a gateway refund of 20000 reported (`refund_unknown`, open or answered `recorded_elsewhere`), then a late capture of 50000: the automatic full refund was reserved on top of the 20000. Failing test first (`backend/test/r13LateCapture.test.js`, 3 tests, all failed). The capture now opens one `capture_after_manual_refund` review that shows the capture and the outside refunds, and nothing is booked or refunded. The histories gained a `lateAfterOutside` step; with the hold removed 8 of 60 histories break the invariant (`evidence/r13-random-SABOTAGE-late-capture-after-outside-refund.txt`). Commit `c375d3a`; D93 amended.
- **A second bug, found by the long run (seed 9067):** the report sequence A, B, A dropped the second A (it was compared with all earlier reports, not the latest), so a page that had read 2 reports could book stale figures. Failing test first (`r12Reports.test.js`, "the gateway goes back to figures it reported earlier"); a repeat of the LATEST figures adds nothing, going back to older figures is a new report. Commit `d95b137`. **Disclosed:** the older test "the same figures again … add nothing" had its last report changed to repeat the latest figures (19000), which is what it always meant; the old wording also matched the wrong rule.
- **Item 2 (the stopped 2,000 run, null order body): not found.**
  - The runner now says status, error code and message when a call fails (`assertAnswered` in `test/helpers/testApp.js`; the API has no request id, so none is printed) and prints heap and rss every 100 histories. Commit `fbee744`.
  - Token expiry: ruled out, each history registers its own merchant and gets a fresh token (15 min). Rate limit: in the test environment the limits are 1,000,000. Memory: heap stayed 59 to 104 MB and rss about 320 MB over 1,000 histories. Lost connection: not seen; an earlier 60-history sabotage run did log one Mongoose "buffering timed out after 10000ms", which is unproven as the cause.
  - 1,000 histories in one process (seed 9000) passed apart from the A, B, A bug above. 2,000 histories in one process (seed 10000) passed in 1,455 s (`evidence/r13-histories-2000-single-process-PASSING.txt`). The original failure did not reproduce, so it stays "not found"; if it comes back the message now names the call that failed.
- **Item 7 (long functions): 47 functions in 36 files before, 0 after.** `LONG_FUNCTIONS` in `eslint.config.js` is empty. One commit per page or service, no existing test edited, no message, code or status changed. After the last split: backend 147 files, 1,927 tests passed; frontend 200 passed and the 8 known `paymentStream` failures of the local runner (the same 200 and 8 as before the first split); the five game-day scenarios run and report `ok`. Tests were run after each group of splits, not after every single commit; CI is the check per commit. No function was left whole.
  - Money paths first: `razorpay.js`, order routes, auth routes, team, webhook, evidence and investigation routes, `aiClient.js`, `app.js`, then the reconciliation, refund, payment detail, payments, disputes, orders, team, API keys, deliveries, investigations, ledger, copilot, checkout, audit and access pages, the table, overlay, layout and session dialog, the smoke script, the game-day harness and the five scenarios.
- **After item 7:** 1,000 histories on a new seed (11000) passed in one process (`evidence/r13-histories-1000-seed-11000-PASSING.txt`). The mutation run on `6264cca` (51927892210) scored 95.07 against 95.29 before (51913093252); the only file that moved was `webhook/payments.js`, 100 to 92.94, from the item-1 late-capture hold (new code with 6 surviving mutants), not from the splits. A test now pins them (`r13LateCapture.test.js`); the rerun on `8505704` (51930071907) scored 95.32. The first attempt at that run failed in Stryker's initial dry run with "timed out" (a runner stall, no test failed) and passed on a rerun of the failed job.
