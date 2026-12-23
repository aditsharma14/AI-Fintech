# Failure drills, Phase 4 (2026-12-23)

Three drills run as automated tests, so they can be re-run on every change. Each section says what was injected, what happened, and what is still not covered. Where a drill found nothing, it says so.

Other Phase 4 evidence: the database outage mapping (D75), startup and shutdown (D76) and the backup and restore drill (D77) each have their own tests and saved runs. The earlier hand-run drills are in [2026-12-game-day-1.md](2026-12-game-day-1.md).

## Drill 1: a worker stalls past its lease (found a real defect)

Test: `backend/test/outboxLease.test.js`. Saved runs: `docs/quality/evidence/p3-stale-worker-outbox-FAILING.txt` and `p3-stale-worker-outbox-PASSING.txt`.

**Injected.** Worker A claims an outbox event and its send hangs (a paused VM, a long GC pause). The 60 s lease runs out. Worker B claims the same event and delivers it. A wakes up, its send fails, and it records the failure.

**What happened before the fix.** A overwrote the status. With the retry limit reached the event changed from `delivered` to `dead`. The merchant had the event, but our records said the delivery failed and the dashboard would show a dead letter that was in fact delivered. The failing run shows `expected 'dead' to be 'delivered'`.

**Impact had this reached production.** No money moved wrongly: the outbox only notifies merchants. The harm is a wrong delivery record, a wrong attempt count and a pointless "redeliver" that sends the merchant a duplicate.

**Fix (D78).** Each claim now writes a random `claimToken` on the row. A worker records its outcome with a filter on that token and on `status: pending`. A worker that lost its claim writes nothing and the dispatcher counts it as `lost`.

**Also checked, no defect.** A process that dies after the request left but before the outcome is recorded sends the same event again, with the same event id and `x-aegis-event-id` header. Delivery is therefore at least once, and a receiver can drop the duplicate by id. This is stated in the README limitations.

**Not covered.** There is no heartbeat that extends a lease. The send is capped at 5 s, so the lease of 60 s is a bound, not a guess, but a stalled process can still lose its claim, which is the case the token handles. The same token pattern is not yet on the refund resolver, the payment sweeper and the gateway-command sync. Their writes are guarded by state checks (a refund that is no longer `pending` is not touched), but that is not the same proof. It goes on the known-limitations list in Phase 8.

## Drill 2: the database connection is lost while the API keeps running (no defect)

Test: `backend/test/databaseGone.test.js`. Saved run: `docs/quality/evidence/p4-database-gone-PASSING-first-run.txt`. The mutant run `p4-database-gone-MUTANT-no-outage-names.txt` shows the test fails when the outage mapping is removed (`expected 500 to be 503`), so it is not vacuous.

**Injected.** `mongoose.disconnect()` in a running app, then a read, a write with an Idempotency-Key, `/ready` and `/health`.

**What happened.** Reads and writes answered 503 with `Retry-After: 5` and the standard error body. `/ready` answered 503, `/health` stayed 200. After reconnecting, the next read worked, the retried write with the same key succeeded once, and the ledger invariants were clean. The first run passed, so nothing needed fixing; the change from the earlier step (D75) is what makes it pass.

**Not covered.** This is a clean disconnect on a single in-memory server. A network partition, a primary that steps down in the middle of a transaction and a half-open socket are covered only by the earlier game day (`01-kill-mongo-primary`), not by this test.

## Drill 3: a webhook that crashes the handler on every delivery (no defect)

Test: `backend/test/poisonWebhook.test.js`. Saved run: `docs/quality/evidence/p4-poison-webhook-run1.txt`.

**Injected.** The capture step throws on one payment, every time, for the webhook and for the poller.

**What happened.** Three deliveries each answered 5xx and left nothing behind: the payment stayed `pending` and had no journal entry. A second, healthy payment captured normally in the meantime. The poller hit the same bug, did not crash, and left the payment `pending`. After the bug was switched off the poller captured it, with exactly two journal entries, and when the gateway finally redelivered the original event it applied nothing a second time. Ledger invariants were clean throughout.

**Not covered, and a real gap.** A poisoned event stays in `received` until the gateway sends it again. Nothing in our own worker retries a `received` event. We rely on the gateway's retries and on the poller, so the payment is not lost, but the event row itself can sit in `received` for a long time and no alert watches for that. This is on the known-issues list as "no age alert for stuck `received` webhook events".
