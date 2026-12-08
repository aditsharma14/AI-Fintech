# Decisions

Each entry: context, decision, why.

## D1. MongoDB replica set, in-memory for tests

Context: the stack is MERN and state + ledger + outbox must commit atomically; the dev machine has no Docker.
Decision: MongoDB 7 as a single-node replica set (needed for transactions); tests use
`MongoMemoryReplSet` (real mongod binary, no mocking). Compose and CI use the `mongo:7` image.
Why: transactions require a replica set; a real mongod exercises real transaction and index behaviour.

## D2. Three folders, one backend package

Context: backend, mock gateways and workers share libraries (crypto, money).
Decision: `backend/` is one npm package with `src/`, `mockgw/` and worker entry points; one Dockerfile,
different commands. Root package.json only holds shared lint/format/typecheck tooling.
Why: simpler than a workspace; fewer moving parts to explain.

## D3. Balance enforced by a Mongo collection validator, not only in JS

Context: rule 2 asks for DB-level balance enforcement, but MongoDB has no triggers.
Decision: the `journalentries` collection is created with an `$expr` validator (at least 2 lines and
sum of debit amounts equals sum of credit amounts, `validationAction: error`). A Mongoose validator and
the service check the same rule first for readable errors. A raw `insertOne` that skips the service still fails (code 121).
Why: closest MongoDB equivalent of a constraint trigger; the DB rejects the write, not just our code.

## D4. Immutability through a restricted Mongo role

Context: no UPDATE/DELETE triggers exist in MongoDB.
Decision: the app connects as a user whose role grants only find/insert/createIndex on the journal
collection (full CRUD on others, derived from registered models in `src/db/appRole.js`). Mongoose
also throws on update/delete hooks. `ledger.immutability.test.js` proves update/delete/drop fail with
code 13 on a real auth-enabled replica set. Limitation: an admin can still change data; the nightly
invariant script (`scripts/check-ledger-invariants.js`) recomputes balances and reports mismatches.

## D5. bcryptjs instead of native bcrypt

Context: native `bcrypt` needs build tooling on Windows. Decision: `bcryptjs` (same algorithm, pure JS).
Why: installs everywhere; cost factor is configurable (4 in tests, 10 by default).

## D6. Reversals are one-shot and not themselves reversible

Context: reversing a reversal would silently re-create the original posting. Decision: a unique partial
index on `reversalOf` allows one reversal per entry; reversing a reversal returns 409. To redo a
posting, post a new entry. Why: simple audit trail and concurrency-safe via the index.

## D7. Compose uses a `dbsetup` one-shot service

Context: the restricted role must be created by an admin before the app starts. Decision: mongod runs with a
keyfile and admin user; `dbsetup` runs `scripts/setup-db.js` (validator + role + app user), then api starts.
Note: compose could not be run on the dev machine (no Docker); only the Node paths are tested.
