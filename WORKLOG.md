# Worklog

## Entry 1: M0 repo setup

Goal: scaffold the three-folder repo (frontend/, backend/, ai/), tooling, docs, CI, health endpoint.

Changed: root lint/typecheck/format tooling, AGENTS.md rules, MongoDB-replica-set decision, compose
file and Dockerfiles, CI workflow, `GET /api/v1/health` with envelope, errors, logger.

Verified: lint, typecheck, format:check clean; backend tests 2 passed (health + 404 envelope);
mongodb-memory-server replica set starts locally (7.0.24).

Next: M1 auth and merchants.
