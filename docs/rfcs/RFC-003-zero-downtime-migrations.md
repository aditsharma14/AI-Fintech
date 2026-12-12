# RFC-003: Zero-Downtime Schema and Data Migrations for Ledger and Payments

- **Status**: Proposed
- **Date**: 2026-12-12
- **Context**: AEGIS Lite enforces strict immutability and DB-level validation on `journalentries` (`$jsonSchema` + `$expr` in `backend/src/db/journalValidator.js`, restricted `aegisapp` Mongo role in `appRole.js`, D3/D4) and partial unique indexes on `payments` (`{ orderId: 1 }` active-payment guard, `{ gateway: 1, gatewayPaymentId: 1 }`). Any naive migration that locks collections, rewrites `journalentries`, or drops/recreates indexes synchronously will break zero-downtime deploys or violate Rule 2.

## Problem

1. **Rolling deploys mean N-1 and N run concurrently**: During a deploy, old API/worker pods (schema `vN`) and new pods (`vN+1`) read and write the same MongoDB replica set simultaneously.
2. **Immutable ledger cannot be `updateMany`'d**: The app user cannot update `journalentries` (code 13), and modifying historical entries violates auditability (Rule 2 / D4).
3. **Validator & index pitfalls**: Tightening `$jsonSchema` on `journalentries` before `vN+1` rolls out breaks `vN` writers (Mongo error 121); creating a unique index foreground-blocks or fails if duplicates exist; dropping an index while `vN` queries rely on it triggers collection scans and p99 spikes.

## Goals / Non-Goals

- **Goals**:
  - Standardize **Expand → Migrate → Contract** for all schema, index, and `$jsonSchema` validator changes across `payments`, `journalentries`, and sibling collections.
  - Guarantee rollback safety at every step until the final **Contract** phase.
  - Keep migration jobs idempotent, resumable, and throttled (`batchSize`, sleep) so `aegis_txn_retries_total` stays `< 2%` during backfills.
- **Non-Goals**:
  - Multi-version backward compatibility forever (Contract phase completes within 1–2 releases).
  - Automated destructive schema changes inside application startup (`connectDb` keeps `autoIndex: false, autoCreate: false`).

## Options Considered (With Numbers)

| Option                                                                       | Downtime     | Rollback Window                | Blast Radius on `journalentries`             | Migration Duration (1M docs)                      |
| ---------------------------------------------------------------------------- | ------------ | ------------------------------ | -------------------------------------------- | ------------------------------------------------- |
| **A. Maintenance window + blocking `setup-db.js`**                           | 5–30 min     | Restore from snapshot          | High (risks validator lock/outage)           | ~2–5 min (offline)                                |
| **B. In-place Mongoose `autoIndex` on startup**                              | 0–60s stalls | Fragile (`vN` vs `vN+1` fight) | Breaks `aegisapp` least-privilege role       | Unbounded                                         |
| **C. Expand-Migrate-Contract with versioned `dbsetup` + throttled backfill** | **0 ms**     | **Full** until Contract        | **Zero** (append-only / additive validators) | ~15–25 min online at 1,000 docs/s, `< 5%` CPU tax |

### Quantified Trade-Offs

- **Throttling budget**: On an M30 primary (~1,200 write IOPS budget), an unthrottled `bulkWrite` backfill consumes 100% IOPS and spikes live `capture` p99 (`> 2 s`). Throttling backfill batches to `500 docs` every `250 ms` (`~2,000 docs/s` on non-journal collections, or `500 docs/s` if generating compensating entries) keeps primary CPU `< 15%` overhead and completes 1M documents in ~8–33 minutes online.
- **Journal immutability constraint**: Because `journalentries` cannot be mutated (`D4`), adding a required field to `journalentries` must treat historical documents as legacy (`schemaVersion: 1`, optional in `$jsonSchema` `oneOf`) OR append compensating/summary records rather than rewriting posted entries.

## Decision

Mandate **Expand → Migrate → Contract** across 4 discrete PR/deploy stages:

### Phase 1: Expand (Additive DB + Dual-Write Code)

1. **Indexes**: Build new indexes with `setup-db.js` (`background` / Mongo 7 rolling index build, `commitQuorum: 'majority'`). Never drop old indexes yet.
2. **Validator (`journalentries`)**: Relax or use `oneOf` (`schemaVersion: 1` legacy shape OR `schemaVersion: 2` new shape) with `validationLevel: 'moderate'` initially so existing docs pass, while new writes conform to `v2`.
3. **Code (`vN+1`)**: Deploy dual-write / fallback-read code (reads new field with fallback to old field/computation; writes both if renaming). Ensure `vN` can ignore unknown additive fields (Mongoose `strict: true` ignores unknown fields on read by default).

### Phase 2: Migrate (Idempotent Throttled Backfill)

1. Run an idempotent backfill script (`scripts/migrations/NNN-<name>.mjs`) using keyset pagination (`_id > lastId`, checkpointed in a `migrations` collection) and conditional updates (`{ _id: doc._id, newField: { $exists: false } }`).
2. For `journalentries` (if a semantic correction is ever required): never `updateOne`; post balanced **reversing + replacement entries** via `ledgerService.reverse` + `createEntry`, or rebuild derived `balancesnapshots` from the journal (`setup-db.js` rebuild path).
3. Verify parity with a read-only verifier script (`countDocuments({ newField: { $exists: false } }) === 0` + `checkInvariants()`).

### Phase 3: Tighten Validator & Cut Over Reads

1. Deploy code reading **only** the new field/index.
2. Update `$jsonSchema` (`collMod`) to `validationAction: 'error'` enforcing `v2` on new inserts (`moderate` or `strict` once parity = 100%).

### Phase 4: Contract (Cleanup, Next Release)

1. Remove dual-write paths from app code.
2. Drop superseded indexes (`dropIndex`) and deprecated fields (`$unset` in throttled batches, never on `journalentries`).

## Rollout

- Every migration PR includes: (a) an idempotent `up` script + `verify` check, (b) a MongoMemoryReplSet integration test simulating `vN` + `vN+1` mixed writes, and (c) explicit phase tag (`[expand]`, `[migrate]`, `[contract]`) in PR title.

## Rollback

- **During Phase 1–2**: Roll back application deploy to `vN`; additive fields/indexes are harmlessly ignored by `vN`. Pause backfill script (keyset checkpoint allows safe resume).
- **During Phase 3**: Revert app to Phase 1/2 dual-read build; relax `collMod` validator back to `oneOf(v1, v2)`.
- **Point of no return**: Phase 4 (`dropIndex` / removing dual-write). Only run Phase 4 after >= 48 hours of clean production metrics.

## Migration (Concrete Example: `payments.settledNet` & `ledger` `schemaVersion`)

- `payments.settledNet` (added in D37) demonstrates the safe pattern: default `0`, reader treats missing `settledNet` as `0`, backfill only needed for partial-payout historical rows.
- Any future currency-precision change (e.g., sub-paise) would add `minorUnitScale` (`v2`) via `oneOf` in `journalValidator.js`, dual-read in `ledgerService`, and never mutate existing `v1` paise entries.

## Risks & Mitigations

- **Duplicate key failure on new unique index**: Pre-check duplicates with an aggregation before `createIndex`; use partial filter expressions where legacy rows may be null (as done in `Payment` `{ gateway, gatewayPaymentId }`).
- **Replica set lag during heavy backfill**: Backfill checks `replSetGetStatus` optime lag every 10 batches and pauses if secondary lag exceeds `5 s`.

## How We'd Know It Worked

- Zero `121` (DocumentValidationFailure) or `11000` (DuplicateKey) spikes during rolling deploys.
- `ApiLatencyP99` stays `< 2 s` and `TransactionRetryRatio < 0.05` throughout Phase 2 backfills.
- `checkInvariants()` passes before, during, and after every phase.
