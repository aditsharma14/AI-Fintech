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
