# Plan

## Layout

- backend/: Express API (`src/routes -> services -> repositories`), `src/lib` (money, errors,
  envelope, crypto, logger), `src/middleware`, `src/models` (Mongoose), `src/workers` (outbox
  dispatcher, payment poller), `mockgw/` (3 fake gateways + checkout), `scripts/` (invariant check).
- frontend/: React + Vite dashboard.
- ai/: Flask `/score` service, notebooks for PaySim fraud EDA and model.

## Collections (all carry merchantId)

merchants, users, refreshtokens, apikeys, accounts, journalentries (embedded lines), orders, payments
(with status history), refunds, idempotencykeys, webhookevents, outboxevents, webhookdeliveries.

## Endpoints (/api/v1)

GET /health; POST /auth/{register,login,refresh,logout}; /api-keys; POST|GET /orders;
POST /orders/:id/payments; GET /payments(/:id); POST /payments/:id/refunds; GET /ledger/*;
POST /webhooks/:gateway; GET /webhook-deliveries; PUT /webhook-endpoint.

## Order of work

M0 tooling -> M1 auth -> M2 ledger -> M3 payments + state machine + idempotency -> M4 mockgw ->
M5 webhooks + poller -> M6 refunds -> M7 outbox -> M8 web -> M8.5 AI -> M9 docs.
