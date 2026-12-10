# AGENTS.md: rules for AEGIS Lite (humans and AI agents)

AEGIS Lite is a payment orchestration platform (3 mock gateways, ledger, webhooks) built as a
portfolio project. Correctness and tests beat feature count. Read these rules before editing.

## Stack and constraints

- JavaScript only (ESM). No TypeScript files. Types via JSDoc, checked by `tsc --noEmit`
  (checkJs + strict). No `any`.
- Layout: `frontend/` (React + Vite, .jsx), `backend/` (Node + Express, API, worker, `mockgw/`),
  `ai/` (Python, Flask + notebooks). Each has its own package.json/requirements, tests, Dockerfile.
- Backend: Node 24 (`engines`), Express, MongoDB 7 (single-node replica set) via Mongoose, Zod, pino.
- Frontend: React + Vite, Tailwind, TanStack Query, React Router, React Hook Form + Zod.
- Tests: Vitest + supertest + fast-check (backend), Vitest + Testing Library (frontend),
  pytest (ai). Backend tests use mongodb-memory-server in replica-set mode. Never mock the DB.
- No paid services, no real gateways, no real card data. Never commit `.env` or secrets.
- Scripts must run in PowerShell and Git Bash (node scripts / cross-env, not bash-only).

## Non-negotiable rules

1. Money is integer paise stored as a safe-integer Number with a currency field. Never floats, never parseFloat.
2. Double-entry ledger: one `journalentries` document per entry, with its `lines` embedded (a posting is one atomic
   insert). Every entry balances (debits = credits), enforced by the database, not only in JS: the collection has a
   `$jsonSchema` + `$expr` validator that rejects unbalanced, non-integer or single-line entries (code 121; proved by
   `ledger.test.js > database-level guarantees > rejects an unbalanced insert even when the service is bypassed`). Posted entries are immutable: the app
   connects as a Mongo role that can only find/insert on the journal (`ledger.immutability.test.js > rejects update and
delete from the app user`), and Mongoose pre-hooks refuse update/delete as a second layer (`ledger.test.js > refuses update and delete through the model`)
   (`src/models/journalEntry.js`). Corrections are reversing entries (`ledgerService.reverse`; one reversal per entry via a
   unique index, `ledger.test.js > reverse`). Balances are derived from lines. Mechanism and limits: docs/decisions.md D3, D4.
3. Payment status changes ONLY through the state machine module (`paymentStateMachine.js`):
   created -> pending -> captured | failed; captured -> partially_refunded -> refunded;
   pending -> expired. Illegal transitions throw 409 INVALID_TRANSITION.
4. Every mutating endpoint accepts `Idempotency-Key`: same key + same body replays the stored
   response; same key + different body -> 422 IDEMPOTENCY_KEY_REUSED; in-flight -> 409.
5. Webhooks: HMAC-SHA256 signature + timestamp (reject older than 5 min), stored raw in
   `webhook_events` with a unique (gateway, eventId) index; processing is exactly-once in effect.
6. A state change + its ledger entry + an outbox row are written in ONE Mongo transaction
   (`session.withTransaction`). Concurrent updates use conditional atomic updates
   (`findOneAndUpdate` filtered on the expected status/version); a miss -> 409. See docs/decisions.md.
7. Tenancy: every collection has `merchantId`; it comes from the authenticated principal, never from
   body/query. Another merchant's resource -> 404.
8. Never store card numbers or CVV. The mock checkout yields a token only.
9. One response envelope: `{ success, data, error: { code, message }, meta }`. Errors only via
   AppError helpers and a single error-handler middleware.
10. Layering: routes -> services -> repositories. Routes do auth -> validate -> one service call -> respond.
11. Never log secrets, tokens, passwords, signatures or full webhook secrets.
12. Every file starts with a one-line comment stating its purpose. Comments explain why, not what.

## Workflow

- Tests first, then implementation. Never skip, loosen or delete a test to get green.
- Before every commit: `npm run lint && npm run typecheck && npm run format:check && npm test`.
- Small Conventional Commits, one logical change each. Never force-push or rewrite pushed history.
- Decisions that were not obvious go in `docs/decisions.md` (context, decision, why).
- Keep `PROGRESS.md` and `WORKLOG.md` current; they are how a resumed session finds its place.
- The AI service scores and answers read-only questions (Ops Copilot, later evidence packs and investigations).
  It never touches MongoDB, never captures, refunds or blocks a payment, and never takes an action: it can only
  propose, and a human approves. Express sends it a minimal bundle, re-validates every response and stores only
  what passes. If it is down, the payment continues with decision "review".
- Prefer boring, explicit code. Small functions, focused files.
