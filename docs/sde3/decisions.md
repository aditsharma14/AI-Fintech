# SDE-3 Architecture & Engineering Decisions

Judgment calls made while adding SDE-3 evidence (context, decision, trade-off, alternatives rejected).
Earlier project decisions `D1..D61` are in [../decisions.md](../decisions.md).

## S1. Dual-mode game-day harness (local MongoMemoryReplSet + faultProxy alongside Toxiproxy compose)

- **Context**: S4 requires both `docker-compose.gameday.yml` (with Toxiproxy) and actually running all 6 scenarios locally, while the Windows dev host has no Docker daemon installed (`D19`).
- **Decision**: Ship `docker-compose.gameday.yml` with `ghcr.io/shopify/toxiproxy:2.9.0` for Linux/CI Docker runs, and build `scripts/gameday/lib/harness.mjs` + `faultProxy.mjs` to run the identical 6 scenarios locally against a real 3-node `MongoMemoryReplSet`, real `api`/`mockgw` HTTP servers, worker recovery functions, and HTTP fault proxies.
- **Trade-off**: Local mode exercises real Mongo transactions, primary step-downs, and HTTP blackhole/latency faults, but invokes worker recovery passes synchronously (`drainWorker`) rather than running the `worker` container's `setInterval` timers, and evaluates alert expressions directly in JS against `collectMetrics()` rather than via a live Prometheus scraper.
- **Alternatives rejected**: Skipping execution on Windows (fails S4 "Run them, then write postmortem" and leaves invariants unproven locally); mocking Mongo or HTTP clients (violates AGENTS.md "Never mock the DB").
