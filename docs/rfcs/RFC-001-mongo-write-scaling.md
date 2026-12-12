# RFC-001: Scaling Writes Past One MongoDB Primary

- **Status**: Proposed
- **Date**: 2026-12-12
- **Context**: `docs/scaling.md` (Q8) measured 3 API replicas saturating a single MongoDB 7 replica set (`185 %` of a core on a 4-vCPU VM at `128` connections: `250 req/s` payment creation, `133 req/s` webhook capture, `531 req/s` balance reads). Beyond vertical sizing of the single primary, multi-document capture/refund transactions (`payments`, `orders`, `journalentries`, `balancedeltas`, `outboxevents`) hit single-primary CPU, oplog, and wiredTiger cache limits.

## Problem

AEGIS Lite stores all merchants in one MongoDB 7 replica set (`rs0`). Every capture executes a snapshot-isolated majority-write transaction (`backend/src/db/transaction.js`) touching up to 5 collections (`payments`, `orders`, `journalentries`, `balancedeltas`, `outboxevents`). At 3 API replicas (`43 %` CPU each), MongoDB is already the bottleneck (`185 %` CPU). Beyond ~800–1,500 sustained capture txn/s on dedicated hardware (estimated from ~1.8 ms/txn single-primary NVMe budget across 5 writes + journal fsync + oplog), a single primary cannot scale writes horizontally.

## Goals / Non-Goals

- **Goals**:
  - Scale write throughput linearly past one MongoDB primary while preserving **Rule 2** (atomic per-entry double-entry balance + DB `$jsonSchema` validator) and **Rule 6** (state + ledger + outbox in one transaction).
  - Keep `merchantId` tenancy strict (Rule 7) and single-merchant balance reads `< 20 ms` p99.
  - Handle Zipf-skewed hot merchants (1% of merchants generating 40–60% of traffic) without stalling the rest of the shard.
- **Non-Goals**:
  - Cross-merchant atomic transactions (merchants never share orders, payments, or journal balances).
  - Re-architecting to SQL/Postgres (see `docs/decisions.md` D1; sharded Mongo keeps the existing Mongoose/aggregation stack).

## Options Considered (With Numbers)

| Option                                                                                                                   | Write Throughput Ceiling                                                  | Cross-Shard Txn Risk                                              | Hot-Merchant Isolation                                               | Est. Infra Cost (Monthly) | Complexity |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------- | ---------- |
| **A. Dedicated Mongo primary + Redis for rate limits/idempotency**                                                       | ~1,200 capture/s (8 vCPU NVMe)                                            | None (1 shard)                                                    | Still shares 1 primary                                               | ~$280 (M30 + Redis)       | Low        |
| **B. Hashed sharding on `{ merchantId: "hashed" }` across N shards**                                                     | ~1,000 × N capture/s                                                      | Zero for merchant-scoped ops; `webhook_events` needs lookup index | **Weak**: 1 hot merchant stays pinned to 1 shard                     | ~$600–$900 (3 shards M30) | Medium     |
| **C. Compound zone/compound key `{ merchantId: 1, bucket: 1 }` + per-merchant shard routing + async hot-merchant queue** | ~1,000 × N capture/s; hot merchant burst absorbed in N logical partitions | Zero if `bucket` is derived from `orderId` or entity id           | **Strong**: hot merchant spreads across shards or serializes cleanly | ~$700–$1,000              | High       |

### Quantified Trade-Offs

1. **Option A** removes `ratelimits` and `idempotency` writes (~30% of non-ledger write IOPS in `backend/src/middleware/rateLimit.js` and `idempotency.js`) from MongoDB immediately, buying ~1.4x headroom, **but hits a hard single-primary ceiling**.
2. **Option B (`{ merchantId: "hashed" }`)** co-locates a merchant's `orders`, `payments`, `refunds`, `journalentries`, `balancesnapshots`, `balancedeltas`, and `outboxevents` on **one shard**. Every ACID transaction in `settlementService`, `refundService`, and `ledgerRepo` stays single-shard (no 2PC overhead, 0% distributed txn abort tax). However, a single whale merchant (>1,000 txn/s) can saturate its home shard.
3. **Option C (compound `{ merchantId: 1, shardBucket: 1 }` with `bucket = hash(orderId) % K` for whale merchants, `K = 1` default)** splits a whale merchant's `orders`/`payments`/`journalentries`/`balancedeltas` across `K` shards. Cost: `sumsByAccount(merchantId)` (`backend/src/repositories/ledgerRepo.js`) fans out to `K` shards (e.g., `K = 8` adds ~4–8 ms scatter-gather latency to `GET /ledger/balances`, acceptable vs `< 20 ms` target). Note: `Payment` unique index `{ gateway: 1, gatewayPaymentId: 1 }` and `WebhookEvent` `{ gateway: 1, eventId: 1 }` are **not** prefixed by `merchantId` — MongoDB cannot enforce a global unique index on a non-shard-key field across shards without an auxiliary lookup collection (`gateway_payment_directory` sharded by `{ gateway: 1, gatewayPaymentId: 1 }`).

## Decision

Adopt a **two-phase path**:

1. **Immediate (Stage 1, Option A)**: Offload `ratelimits` and `idempotency` leases to Redis, and move `webhook_events` dedupe + `gateway_payment_directory` lookup to dedicated indexed collections while keeping Mongo on dedicated compute (expected ~1.4–2.5x throughput vs shared 4-vCPU baseline).
2. **Horizontal Sharding (Stage 2, Option B → C)**:
   - Shard `orders`, `payments`, `refunds`, `journalentries`, `balancesnapshots`, `balancedeltas`, `outboxevents`, and `auditlogs` by `{ merchantId: "hashed" }` (all queries and transactions already include `merchantId`, Rule 7).
   - Add a **hot-merchant isolation tier**: merchants above a sustained 200 txn/s threshold (`tier = 'enterprise'`) get `K = 8` sub-buckets (`{ merchantId: 1, bucket: 1 }`) or dedicated Mongo zones (`sh.addTagRange`), while keeping `balancesnapshots` folded per `(merchantId, bucket, account)` and summed on read (`sumsByAccount`).
   - Keep `webhook_events` sharded by `{ gateway: 1, eventId: 1 }` (preserves exact unique dedupe index!), and add a lightweight `gateway_payment_index` sharded by `{ gateway: 1, gatewayPaymentId: 1 } -> merchantId` so inbound webhooks resolve `merchantId` before opening the merchant-scoped transaction.

## Rollout

1. **Canary**: Deploy Redis rate-limit/idempotency behind `RL_BACKEND=redis|mongo` flag (default `mongo`, 10% → 100% API traffic).
2. **Pre-sharding**: Backfill `gateway_payment_index` and verify 100% lookup parity in shadow mode (`webhookService` logs mismatches without failing).
3. **Shard enablement**: Enable sharding on staging cluster (3 shards), run S10 Zipf multi-merchant load test at 3x target RPS, validate zero cross-shard txns (`mongos` `metrics.commands.count` / profiler).
4. **Production**: Enable sharding per collection during low-traffic window; monitor chunk balancer and `aegis_txn_retries_total`.

## Rollback

- Stage 1: Flip `RL_BACKEND=mongo` (stateless; worst case 1 window of missed rate-limit counts).
- Stage 2: Before chunk migration starts, sharded collections on 1 shard behave identically to a replica set; once chunks split across >1 shard, rollback is **forward-fix or draining back to 1 shard** via `removeShard` (cannot unshard in-place in Mongo 7 without dump/restore or shard drain). Keep `removeShard` runbook tested in staging.

## Migration

See **RFC-003** for expand-migrate-contract steps adding `merchantId` lookup indexes and `gateway_payment_index` without downtime.

## Risks & Mitigations

- **Global uniqueness loss on `{ gateway, gatewayPaymentId }`**: Mitigated by sharding `gateway_payment_index` on `{ gateway: 1, gatewayPaymentId: 1 }` (unique enforced by shard key) and resolving `merchantId` before transaction start.
- **Ledger invariant script (`checkInvariants`) memory**: Currently loads all `JournalEntry` docs into Node memory (`backend/src/services/ledgerInvariants.js`). At >10M entries across shards, replace full-collection `.toArray()` with a per-shard cursor / incremental daily range check.
- **Hot-merchant jumbo chunks**: Mitigated by `{ merchantId: "hashed" }` for general distribution plus `bucket` sub-keying / dedicated zone for whale merchants.

## How We'd Know It Worked

- S10 multi-merchant Zipf benchmark sustains `>= 3x` single-shard capture RPS with `p99 < 250 ms` and `aegis_txn_retries_total / aegis_txn_attempts_total < 0.02`.
- `mongos` profiler confirms 0 distributed (2PC) transactions on `capture`, `refund`, and `ledger_post`.
- `checkInvariants()` passes with 0 violations post-load and post-chunk-migration.
