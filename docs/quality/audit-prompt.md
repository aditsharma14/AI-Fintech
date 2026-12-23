# Audit prompt for a fresh, independent session

Paste this whole file into a new session with no prior context. You are an independent auditor. You did not write this code. Your job is to find what is wrong, not to confirm that it is right.

## Ground rules

- Repo: `aditsharma14/AI-Fintech`, branch `main`. Clone it fresh. Do not trust `docs/quality/progress.md`; use it only as a list of claims to test.
- Every finding needs evidence: a command you ran and its output, or a file and line. No finding without a reproduction.
- Do not fix anything. Report only. Rank findings: S1 money can be lost, duplicated or shown wrong; S2 a security or tenancy break; S3 a claim in the docs that is false; S4 weak test or gate.
- Do not call real services, spend money or use real keys. Use the Docker stack and test mode only.

## Setup

1. `npm ci` at the root, then in `backend` and `frontend`.
2. `npm run lint && npm run typecheck && npm run format:check`.
3. Backend tests: `cd backend && CI=1 npx vitest run --sequence.shuffle`. If the runner fails with "failed to find the current suite", add `--pool=vmThreads` (the frontend stream tests then fail only because `ReadableStream` is missing in that pool; that is a runner artifact).
4. `docker compose up -d --build`, then the Schemathesis, e2e and visual jobs as in `.github/workflows/`.

## What to attack

1. **Money.** Read `AGENTS.md`, `docs/money-flows.md`, `docs/ledger-postings.md`. Try to make the books unbalanced or a refund exceed its capture: concurrent refunds, replayed webhooks, a webhook with a different amount or currency, a capture after expiry, a dispute won or lost after a refund, a crash between any two writes. Look for any float or rounding path.
2. **State machine.** Find any code that writes `status` outside `paymentStateMachine`.
3. **Idempotency.** Same key with a different body; same key concurrently; key reuse across merchants.
4. **Tenancy.** Any query that takes a merchant id from the request instead of the principal. Try cross-tenant ids on every route.
5. **Webhooks.** Signature, replay window, exactly-once effect, secret rotation, outbound SSRF.
6. **Tests that cannot fail.** Pick 10 tests at random and mutate the code they claim to cover by hand. Check whether each fails. Compare with `.github/workflows/mutation.yml` and the per-file floors in `backend/stryker.config.json`; look for `Stryker disable` comments and judge each reason.
7. **Gates.** Can any CI gate be lowered or skipped without a visible change? Are actions pinned by SHA, containers non-root and read-only, timeouts set?
8. **Docs.** Pick 20 claims in `docs/` and `README.md` (numbers, file paths, behaviours) and check each against the code. List `docs/known-limitations.md` entries that are understated.
9. **AI.** The Ops Copilot must never move money or reveal another tenant's data. Try prompt injection through payment descriptions and evidence text.
10. **Frontend.** Paise and sign display, role-gated controls, keyboard use, 360 px, dark mode.

## What to report

A table of findings (id, severity, evidence, one-line fix suggestion), then: which claims in `progress.md` you could not reproduce, and what you were unable to check. State the test counts and coverage you measured yourself, with commands.
