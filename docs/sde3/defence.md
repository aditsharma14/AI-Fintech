# Staff-Engineer Defence Pack (40 Questions on AEGIS Lite)

Questions a principal/staff interviewer will ask about **this** repository, each grounded in the exact `file::symbol` and test that proves it, plus the honest weak spot.
Items marked **`[MUST KNOW COLD]`** are the core invariants and design calls the owner must explain smoothly without notes.

---

## 1. Ledger, Money & Database Guarantees

### Q1. Why MongoDB 7 (replica set) instead of Postgres? `[MUST KNOW COLD]`

- **Code**: `backend/src/db/transaction.js::withCountedTransaction`, `backend/src/db/connect.js::connectDb`, `docs/decisions.md` (D1).
- **Test**: `backend/test/failover.test.js` (`MongoMemoryReplSet` 3-node primary step-down).
- **Answer**: The project stack is MERN, and Rule 6 requires state change + ledger entry + outbox row in one ACID transaction. MongoDB 7 multi-document transactions (only available on a replica set) give snapshot reads and majority-write durability (`TRANSACTION_OPTIONS`), while embedding ledger `lines` in one `journalentries` document lets a single document write enforce `debits == credits` atomically.
- **Weak spot**: Single-primary write ceiling (~`133` capture req/s on 4 shared vCPUs in Q8) and no native SQL triggers or cross-shard unique secondary indexes (`RFC-001`).

### Q2. How does the database enforce double-entry balance even if application code is bypassed? `[MUST KNOW COLD]`

- **Code**: `backend/src/db/journalValidator.js::JOURNAL_VALIDATOR`, `applyJournalValidator`, `backend/src/models/journalEntry.js` (`lines` validator).
- **Test**: `backend/test/ledger.test.js` (`database-level guarantees > rejects an unbalanced insert even when the service is bypassed`).
- **Answer**: Every entry is one document with embedded `lines` (`autoCreate: false`). Before the collection accepts inserts, `setup-db.js` / `connectDb` applies a Mongo `$jsonSchema` + `$expr` validator (`validationAction: 'error'`) requiring `>= 2` lines, safe-integer paise amounts (`> 0`), and `sum(debit) === sum(credit)`. Bypassing Mongoose with `collection.insertOne` fails with Mongo error `121`.
- **Weak spot**: Uses `Number` (`long`/`double`/`int` in BSON); amounts above `Number.MAX_SAFE_INTEGER` (₹90T+) cannot be represented without switching to `Decimal128`/BigInt.

### Q3. How are posted journal entries kept immutable without database `UPDATE`/`DELETE` triggers? `[MUST KNOW COLD]`

- **Code**: `backend/src/db/appRole.js`, `backend/src/models/journalEntry.js` (Mongoose pre-hooks on `updateOne`/`deleteOne`/etc.).
- **Test**: `backend/test/ledger.immutability.test.js` (`rejects update and delete from the app user`), `backend/test/ledger.test.js` (`refuses update and delete through the model`).
- **Answer**: Two layers: (1) Mongoose pre-hooks reject update/delete queries in-process; (2) in production/Compose (`D4`), the API and worker connect as `aegisapp`, whose custom Mongo role grants only `find`/`insert`/`createIndex` on `journalentries` (raw updates/deletes/drops fail with Mongo error `13` Unauthorized).
- **Weak spot**: A MongoDB `root`/admin user can still mutate `journalentries`; detection relies on `scripts/check-ledger-invariants.js` (`ledgerInvariants.js::checkInvariants`).

### Q4. How do you correct a wrong ledger posting, and how do you prevent double-reversal under concurrency?

- **Code**: `backend/src/services/ledgerService.js::reverse`, `backend/src/models/journalEntry.js` (unique partial index on `reversalOf`).
- **Test**: `backend/test/ledger.test.js` (`reverse`).
- **Answer**: `ledgerService.reverse` swaps `debit` ↔ `credit` on every line and inserts a new entry with `reversalOf: original._id`. A unique partial index `{ reversalOf: 1 }` (`partialFilterExpression: { reversalOf: { $type: 'objectId' } }`) guarantees at most one reversal per entry in the database; a concurrent second reversal fails with duplicate key (`409`), and reversing a reversal is explicitly rejected (`409`).
- **Weak spot**: To redo a posting after a reversal, the caller must post a fresh entry; no automatic "reversal + replacement" chain helper exists.

### Q5. How are balance reads O(accounts) instead of O(all journal lines) without causing write contention on hot merchants? `[MUST KNOW COLD]`

- **Code**: `backend/src/repositories/ledgerRepo.js::createInSession`, `sumsByAccount`, `backend/src/services/balanceCheckpoint.js::foldDeltas`.
- **Test**: `backend/test/postingContention.test.js`, `backend/test/balanceSnapshots.test.js`.
- **Answer**: Early snapshots (`D30`) upserted the same `BalanceSnapshot` document inside every capture transaction, causing 2.96 write-conflict retries/posting under contention (`docs/runbook.md`). D34 switched the hot path (`createInSession`) to append one uncontended `BalanceDelta` per entry, folded every 1s by `foldDeltas()` into `BalanceSnapshot`. `sumsByAccount` reads `BalanceSnapshot + BalanceDelta(folded: false)` inside one `snapshot`-isolation transaction so concurrent folds neither hide nor double-count a delta.
- **Weak spot**: Read-your-writes still pays a `snapshot` transaction (`7.7 ms` vs `332.7 ms` scan at 100k lines); if the worker dies for minutes, unfolded deltas accumulate and slow reads (`BalanceFoldLag` alert).

### Q6. Why integer paise instead of `Decimal128` or floats, and how are fee + GST rounding errors handled?

- **Code**: `backend/src/lib/money.js::paiseSchema`, `backend/src/lib/fees.js::computeFees`, `backend/src/services/settlementService.js::capture`.
- **Test**: `backend/test/ledger.property.test.js`.
- **Answer**: Rule 1 mandates integer paise (`Number.isSafeInteger`, `>= 1`) so arithmetic never suffers IEEE-754 binary float drift. `computeFees` calculates integer 2% fee + 18% GST on the fee (`Math.round`), and `capture` posts two balanced entries (gross to `customer_clearing`, then `merchant_balance` vs `fees_expense` + `gst_on_fees` + `gateway_receivable`) whose debits equal credits per entry.
- **Weak spot**: `Math.round` per payment vs per-invoice batch rounding can differ by 1 paisa across 100 micro-payments if a real gateway bills GST on aggregated monthly fees.

### Q7. How does `checkInvariants()` catch silent corruption or snapshot drift?

- **Code**: `backend/src/services/ledgerInvariants.js::checkInvariants`, `backend/scripts/check-ledger-invariants.js`.
- **Test**: `backend/test/balanceSnapshots.test.js` (`the invariant checker…`).
- **Answer**: Reads raw Mongo collections (`JournalEntry.collection.find({})`, `BalanceSnapshot.collection`, `BalanceDelta.collection`), bypassing Mongoose hooks. It verifies every entry has `>= 2` valid integer lines with `debit === credit`, `reversalOf` targets exist, trial balance per `merchantId` nets to `0`, and `BalanceSnapshot + unfolded BalanceDelta` equals the journal truth per `(merchantId, account, side)`.
- **Weak spot**: `.find({}).toArray()` loads the entire journal into Node heap — fine at portfolio scale, OOM at millions of rows (`RFC-001`).

---

## 2. State Machine, Concurrency & Crash Recovery

### Q8. How do you guarantee illegal payment state transitions and double-updates never occur under concurrency? `[MUST KNOW COLD]`

- **Code**: `backend/src/services/paymentStateMachine.js::TRANSITIONS`, `assertTransition`, `transition`, `applyTransition`.
- **Test**: `backend/test/paymentStateMachine.test.js`, `backend/test/postingContention.test.js`.
- **Answer**: `TRANSITIONS` is the sole transition table; `transition()` runs `paymentRepo.conditionalUpdate` filtering on `{ _id, merchantId, status: current.status, version: current.version }` and atomically increments `version` inside the Mongo transaction. Under snapshot isolation, a concurrent writer either hits a `TransientTransactionError` write-conflict and retries (then misses the `{ status, version }` filter and throws `409 CONCURRENT_UPDATE`) or misses immediately.
- **Weak spot**: Any direct `Payment.updateOne` outside `paymentStateMachine.js` (e.g., `riskScorer` setting `riskScore`, or settlement updating `settledNet`) must avoid touching `status`; enforced by convention + code review, not DB schema.

### Q9. What happens if the process crashes AFTER creating a `Payment` in MongoDB (`created`) and BEFORE/DURING the outbound gateway `createPayment` call? `[MUST KNOW COLD]`

- **Code**: `backend/src/services/paymentService.js::createPayment`, `backend/src/services/gatewayCommands.js::recordIntent`, `backend/src/workers/paymentSweeper.js::resolveCreatedPayments`.
- **Test**: `backend/test/captureCrash.test.js`, `backend/test/gatewayCommands.test.js`.
- **Answer**: `createPayment` first commits the `Payment(status='created')` + `GatewayCommand(type='create_payment', status='intent')` in one transaction, then calls the gateway outside the transaction. On a definite 4xx rejection (`GatewayError('rejected')`), it transitions `created -> failed`. On crash or timeout (`GatewayError('unknown')`), the payment stays `created`; after `60 s`, `paymentSweeper` queries `gatewayClient.findPayment` by our `paymentId` reference: `found -> pending`, `not_found -> failed`.
- **Weak spot**: A customer who timed out on creation waits up to `60s + 15s` (sweeper cutoff + poll interval) before the order's active-payment slot frees up (`created` blocks retries).

### Q10. What happens if the worker or API dies mid-refund (after reserving balance, or during the gateway refund call)? `[MUST KNOW COLD]`

- **Code**: `backend/src/services/refundService.js::reserveRefundIn`, `requestRefund`, `backend/src/workers/refundResolver.js::resolveRefunds`, `resolveOne`.
- **Test**: `backend/test/refunds.test.js` (`ambiguous gateway outcomes and crash windows`), `backend/test/gatewayCommands.test.js`.
- **Answer**: `reserveRefund` atomically increments `payment.refundPending` (guarded by `refundedAmount + refundPending + amount <= amount`), creates `Refund(status='pending')`, records `GatewayCommand('create_refund', 'intent')`, and posts `Dr merchant_balance / Cr refunds_payable` before calling the gateway. If the process crashes or the gateway times out (`unknown`), the reservation stays locked (never releasing money the gateway might have sent!). After `30 s`, `refundResolver` asks `getRefundStatus` by `refundId`: if `processed`, it settles; if `not_found`, it re-sends `createRefund` with the exact same `reference = refundId` (gateway dedupes by reference); only on definite 4xx `rejected` does `cancelReservation` reverse the ledger entry.
- **Weak spot**: An unreachable gateway holds `refundPending` indefinitely until recovered (~`45 s` min lag even on quick recovery) and relies on the gateway honoring idempotent `reference`.

### Q11. How do you prevent two concurrent refund requests from over-refunding a payment? `[MUST KNOW COLD]`

- **Code**: `backend/src/services/refundService.js::reserveRefundIn`, `backend/src/repositories/paymentRepo.js::reserveRefundCapacity`.
- **Test**: `backend/test/refunds.test.js`.
- **Answer**: Capacity is claimed inside a transaction via an atomic `findOneAndUpdate` whose filter enforces `status ∈ ['captured', 'partially_refunded']` and `$expr: { $lte: [{ $add: ['$refundedAmount', '$refundPending', amount] }, '$amount'] }`, incrementing `refundPending` by `amount`. Snapshot isolation ensures concurrent callers serialize on that document; losers miss the filter or abort and return `400 REFUND_EXCEEDS_CAPTURED` or `409`.
- **Weak spot**: `Refund` creation + `refundPending` reservation do not bump `payment.version`, while `applyRefundProcessed` _does_ bump `version` via `paymentStateMachine.transition`; under snapshot isolation this is safe because both write the same `Payment` doc.

### Q12. How do you prevent double-charging a customer if an expired UPI payment is paid late while the user already retried and paid on a second attempt? `[MUST KNOW COLD]`

- **Code**: `backend/src/models/payment.js` (partial unique index `{ orderId: 1 }`), `backend/src/services/webhookService.js::onCaptured`, `backend/src/services/refundService.js::reserveOrphanRefundIn`.
- **Test**: `backend/test/webhooks.test.js` (`D21` orphan auto-refund tests).
- **Answer**: A partial unique index on `payments.orderId` allows at most one active/paid payment (`status ∈ [created, pending, captured, partially_refunded, refunded]`), returning `409 ORDER_HAS_ACTIVE_PAYMENT` on concurrent attempts. If attempt #1 reaches terminal `failed`/`expired`, attempt #2 may capture and mark the order `paid` (`orderRepo.markPaid` conditional). If a late `payment.captured` webhook arrives for attempt #1 while `order.status === 'paid'`, `onCaptured` keeps attempt #1 terminal (`failed`/`expired`) and atomically books `Dr gateway_receivable / Cr refunds_payable` plus an `orphan: true` `Refund` for `refundResolver` to return the duplicate charge.
- **Weak spot**: Orphan refunds are not reflected in `payment.refundedAmount` or payment status (`D21`), so merchants only see them via refunds/ledger/webhook notes.

### Q13. How does `Idempotency-Key` survive a process crash while avoiding stale replays or duplicate execution?

- **Code**: `backend/src/middleware/idempotency.js::idempotent`, `resolveDuplicate`, `runAsOwner`.
- **Test**: `backend/test/idempotency.test.js`.
- **Answer**: `repo.begin` inserts an `in_progress` lease (`lockedUntil = now + 60s`, random `lockToken` owner). `fingerprint()` hashes `method + path + canonicalJson(body)`: same key + different body → `422 IDEMPOTENCY_KEY_REUSED`. While lease is active → `409 IDEMPOTENCY_IN_PROGRESS`. If the original worker crashed, after 60s one retry atomically wins `takeOver()` (`lockedUntil < now`), and `runAsOwner` persists the non-5xx outcome _before_ calling `res.json()` (5xx releases the key so the client can retry).
- **Weak spot**: Handlers taking `> 60 s` (beyond the lease) could allow a concurrent retry (`D25`); effect-level guards (unique active payment per order, unique journal `idempotencyKey`) remain the backstop.

### Q14. What happens if MongoDB steps down its primary in the middle of a `withCountedTransaction` commit?

- **Code**: `backend/src/db/transaction.js::TRANSACTION_OPTIONS`, `withCountedTransaction`.
- **Test**: `backend/test/failover.test.js`, `backend/test/transactionRetries.test.js`, `backend/test/mongoPolicy.test.js`.
- **Answer**: Every transaction uses `readConcern: 'snapshot'` and `writeConcern: { w: 'majority' }`. Majority commit guarantees an acknowledged write is never rolled back by an election. If the primary steps down mid-callback (`TransientTransactionError`) or commit answer is lost (`UnknownTransactionCommitResult`), the Mongo driver retries inside `withTransaction` for up to `120 s`, incrementing `aegis_txn_retries_total`. Callbacks reset in-memory accumulators on each attempt.
- **Weak spot**: Retries only handle errors inside the driver's 120s window and assume all side effects inside the callback are Mongo writes (never external HTTP calls inside a transaction!).

### Q15. Can two worker processes run concurrently without double-processing outbox events, balance folds, or reconciliations?

- **Code**: `backend/src/workers/outboxDispatcher.js::dispatchOutbox`, `backend/src/services/balanceCheckpoint.js::foldDeltas`, `backend/src/workers/runWorker.js`.
- **Test**: `backend/test/multiWorker.test.js`.
- **Answer**: `outboxDispatcher` claims one due event at a time via atomic `findOneAndUpdate` pushing `nextAttemptAt` forward by a `60 s` lease (`D16`); `foldDeltas` claims deltas transactionally (`folded: false -> true`); `reconcile` uses ledger `idempotencyKey` (`settle:<id>`).
- **Weak spot**: As noted in `docs/scaling.md` §2, `multiWorker.test.js` proves `outboxDispatcher` + `foldDeltas`, whereas `paymentPoller`, `paymentSweeper`, and `riskScorer` are not all stress-tested with two concurrent worker instances (e.g., `riskScorer` could score the same payment twice at the AI service before `setRisk`'s conditional `modifiedCount` guard deduplicates the DB write).

### Q16. How do stale `pending` payments expire if a customer abandons UPI checkout and the gateway never sends a webhook?

- **Code**: `backend/src/workers/paymentPoller.js::pollPendingPayments`.
- **Test**: `backend/test/poller.test.js`.
- **Answer**: Every `30 s`, `pollPendingPayments` queries `pending` payments, checks `gatewayClient.getStatus`, transitions confirmed outcomes (`captured`/`failed`), and expires payments past `expiresAt` (`pending -> expired` via `paymentStateMachine.transition`).
- **Weak spot**: Sequential loop over pending payments (`await` per payment) with no concurrency cap or sharded cursor; at thousands of pending UPI attempts, one 30s pass will overrun its interval.

---

## 3. Webhooks, Outbox & Reconciliation

### Q17. How are inbound webhooks guaranteed "exactly-once in effect" even under concurrent duplicates and restarts? `[MUST KNOW COLD]`

- **Code**: `backend/src/services/webhookService.js::receive`, `processEvent`, `backend/src/models/webhookEvent.js` (unique `{ gateway, eventId }`).
- **Test**: `backend/test/webhooks.test.js`, `scripts/gameday/03-webhook-flood-dup-ooo.mjs`.
- **Answer**: Step 1 inserts the raw payload into `webhook_events` under unique index `(gateway, eventId)`. Duplicates hit `11000` and fetch the existing event. Step 2 runs `processEvent(eventId)` inside ONE transaction whose _first write_ is `eventRepo.claim(eventId, session)` (conditional status update). Concurrent deliveries of the same event conflict on that claim document; only the winner commits the payment transition + ledger entries + outbox row + `finish` status, while losers see the event already processed and return `200` (`noop`).
- **Weak spot**: Relies on the gateway sending a stable `event.id`; if a gateway regenerates a new `event.id` for the same capture, `paymentStateMachine` (`pending -> captured` CAS + `capture:<id>` ledger idempotencyKey) still prevents double-capture and marks the second event `ignored: already_applied`.

### Q18. What happens when a `refund.processed` webhook arrives BEFORE `payment.captured` (out-of-order delivery)? `[MUST KNOW COLD]`

- **Code**: `backend/src/services/webhookService.js::dispatch`, `onRefundProcessed`, `retryDeferredFor`, `retryDueEvents`.
- **Test**: `backend/test/webhooks.test.js`, `scripts/gameday/03-webhook-flood-dup-ooo.mjs`.
- **Answer**: `dispatch` / `onRefundProcessed` returns `{ status: 'deferred', note: 'refund_before_capture' }` instead of dropping or rejecting the event (`D14`), scheduling exponential backoff (`5s * 2^(attempts-1)`, max 1h, dead after 10 attempts). As soon as `payment.captured` commits (`finalStatus === 'processed'`), `retryDeferredFor` immediately re-runs any `deferred` events matching that `gatewayPaymentId`; `retryDueEvents` (every 10s) catches stragglers.
- **Weak spot**: `retryDeferredFor` runs _after_ `processEvent`'s transaction commits; if the process crashes between commit and `retryDeferredFor`, the deferred refund waits up to `5–10 s` for the worker loop.

### Q19. How do you verify webhook signatures and rotate webhook secrets without dropping in-flight webhooks?

- **Code**: `backend/src/lib/webhookSignature.js::verifySignature`, `signHeader`, `backend/src/workers/outboxDispatcher.js::activeSecrets`, `backend/src/config.js` (`*_PREVIOUS`).
- **Test**: `backend/test/webhookSignature.test.js`, `backend/test/webhookSecretRotation.test.js`.
- **Answer**: Signatures cover `${unixTimestamp}.${rawBody}` (`express.raw` mounted _before_ `express.json()` in `app.js:68-73`), checked with timing-safe equality (`safeEqual`) within `±300 s` (`TOLERANCE_SECONDS`). During rotation (`Q4`), `activeSecrets` signs outbound webhooks with both `[new, old]` (`t=...,v1=...,v1=...`) and `verifySignature` accepts any valid `v1` against current or `*_PREVIOUS` secrets until the overlap expires.
- **Weak spot**: Game Day 1 Scenario 6 proved `webhookService.receive` logs a warning and returns `401` on stale/bad signatures without incrementing a dedicated Prometheus counter (`P003`).

### Q20. How does the transactional outbox guarantee merchant deliveries survive API crashes without duplicating active deliveries?

- **Code**: `backend/src/workers/outboxDispatcher.js::dispatchOutbox`, `deliverOne`, `backoffMs`, `backend/src/models/outboxEvent.js`.
- **Test**: `backend/test/outbox.test.js`, `scripts/gameday/05-outbox-backlog.mjs`.
- **Answer**: `paymentStateMachine.transition` inserts the `OutboxEvent` inside the _same_ Mongo transaction as the status change and ledger entry (`Rule 6`). Workers claim one due event via atomic `findOneAndUpdate` setting a `60 s` `nextAttemptAt` lease, deliver HTTP POST with `TIMEOUT_MS = 5s` and `redirect: 'manual'`, log every attempt, retry with exponential backoff up to `OUTBOX_MAX_ATTEMPTS = 6`, and move exhausted events to `dead` (manually redeliverable via `POST /webhook-deliveries/:id/redeliver`). Delivery is at-least-once.
- **Weak spot**: Ordering across events is not guaranteed (`D16`: `payment.refunded` could overtake `payment.captured` if `captured` hit one transient retry), so merchants must de-duplicate and check timestamps/versions.

### Q21. How do you prevent SSRF (including DNS rebinding and IPv6 tricks) on merchant webhook URLs?

- **Code**: `backend/src/lib/ssrf.js::isBlockedIp`, `assertPublicUrl`, `safeLookup`, `safeFetch`.
- **Test**: `backend/test/ssrf.test.js`, `backend/test/webhookEndpointSsrf.test.js`.
- **Answer**: Two-stage defense (`D23`): (1) At endpoint save time, `assertPublicUrl` requires `https://`, rejects embedded credentials, resolves DNS, and checks every returned IP against `isBlockedIp` (loopback, RFC1918, link-local `169.254/16`, CGNAT `100.64/10`, IPv6 ULA/mapped/NAT64/multicast). (2) At delivery time, `safeFetch` injects `safeLookup` on the TCP `connect` socket so DNS rebinding between save time and connect time is blocked on the actual resolved socket IP, with `redirect: 'manual'` and a 64 KB response cap.
- **Weak spot**: `safeFetch` creates a new connection per request (no HTTP keep-alive pool) and does not support corporate egress HTTP proxies (`D23`).

### Q22. How does three-way reconciliation work, and what happens if the same settlement file is processed twice?

- **Code**: `backend/src/services/reconciliationService.js::reconcile`, `settle`, `settleRefund`, `raise`.
- **Test**: `backend/test/reconciliation.test.js`, `backend/test/reconciliationRefunds.test.js`, `backend/test/settlementFile.test.js`.
- **Answer**: Matches three sources per `(gateway, date)`: gateway settlement rows, internal `payments`/`refunds`, and the bank statement (`D29`, `D37`). Discrepancies (`missing_in_settlement`, `missing_in_ledger`, `duplicate_row`, `amount_mismatch`, `fee_mismatch`, `partial_settlement`, `chargeback_unbooked`, `bank_total_mismatch`) are upserted idempotently as `ReconException`s. Payouts book `Dr bank / Cr gateway_receivable` keyed by `settle:<paymentId>` (or `:<date>` for partial payouts) with `ledgerRepo.findByKey` + conditional `settledNet` CAS, making reruns idempotent.
- **Weak spot**: Loads the entire daily settlement file into memory (`docs/scaling.md` §6) and requires a human/ops step to resolve `ReconException`s (`POST /reconciliation/exceptions/:id/resolve`).

### Q23. What happens during reconciliation on partial payouts or chargebacks?

- **Code**: `backend/src/services/reconciliationService.js::settle` (`settledNet`, `settledAt`), `chargeback_unbooked` handling.
- **Test**: `backend/test/reconciliationRefunds.test.js`, `backend/test/settlementFile.test.js`.
- **Answer**: `settle()` tracks cumulative `payment.settledNet` and only sets `settledAt` once `before + paid >= netAmount`, while raising `partial_settlement` so ops sees held reserves. Unmatched chargebacks raise `chargeback_unbooked` exceptions (with evidence-pack generation available for disputes).
- **Weak spot**: Chargebacks are flagged as exceptions rather than automatically debiting `merchant_balance` (no automated dispute reserve ledger state yet).

### Q24. Why can't a merchant override `merchantId` in a request body or read another merchant's resource?

- **Code**: `backend/src/middleware/auth.js::authenticate`, `backend/src/lib/requestContext.js::getPrincipal`, repository queries (`findById(merchantId, id)`).
- **Test**: `backend/test/auth.test.js` (`a body merchantId cannot override the token merchant`, `another merchant's key is 404`).
- **Answer**: `authenticate` derives `merchantId` solely from the verified JWT claims (`claims.merchantId`) or hashed API key lookup (`key.merchantId`), storing it on request context (`Rule 7`). Repositories always filter by `{ _id, merchantId }`, so another merchant's valid ID returns `404` (never `403`, avoiding existence oracle).
- **Weak spot**: Background workers (`paymentRepo.findByIdAnyMerchant`) operate cross-tenant by necessity; any new helper added there must carefully preserve `payment.merchantId` when writing ledger/outbox rows.

---

## 4. Security, Auth, Tenancy & Real-Time

### Q25. How did you eliminate the email-enumeration timing oracle on `login()`?

- **Code**: `backend/src/services/authService.js::login`, `dummyHash`.
- **Test**: `backend/test/auth.test.js` (`an unknown email costs one bcrypt compare, with the same response as a wrong password`).
- **Answer**: Previously (`P002`), an unknown email skipped `bcrypt.compare` and returned in `< 1 ms` vs `~80 ms` at cost 10. Commit `c58b330` caches one random throwaway hash per `BCRYPT_COST` (`dummyHash`) and always executes `bcrypt.compare(input.password, hash) && Boolean(user)`, returning the identical `401 Invalid email or password` in constant work.
- **Weak spot**: `findUserByEmail` still takes slightly different DB lookup time on hit vs miss (~0.2 ms), though `bcrypt` (~70–100 ms at cost 10) dominates by >100x.

### Q26. How do you revoke short-lived HS256 JWT access tokens immediately on logout or refresh-token replay? `[MUST KNOW COLD]`

- **Code**: `backend/src/services/authService.js::refresh`, `logout`, `assertSessionActive`, `backend/src/middleware/auth.js::authenticate`.
- **Test**: `backend/test/auth.test.js` (`logout also kills the access token already issued`, `a replayed refresh token revokes the access tokens of that session too`).
- **Answer**: Refresh tokens rotate on every use inside a `familyId`. If a rotated refresh token is replayed (theft signal), or on `logout`, `repo.revokeFamily(familyId, ACCESS_TOKEN_TTL_SECONDS)` writes a TTL-bounded revocation record. Every JWT request runs `assertSessionActive(claims.familyId)` — one indexed point read (`D61`) — killing all access tokens in that session immediately while leaving other sessions intact.
- **Weak spot**: Adds one MongoDB read on every JWT-authenticated API request (acceptable at current scale, candidate for Redis cache under S1).

### Q27. How are API key scopes, rotation overlaps, and admin audit logs enforced?

- **Code**: `backend/src/services/apiKeyService.js::createKey`, `rotateKey`, `authenticateKey`, `backend/src/services/auditService.js::audited`, `backend/src/middleware/auth.js::requirePermission`.
- **Test**: `backend/test/adminSecurity.test.js`.
- **Answer**: API keys are prefixed (`ak_...`), stored as SHA-256 hashes, capped to developer permissions intersected with explicit `scopes[]` (`requirePermission`), and rotated with a bounded overlap (`DEFAULT_OVERLAP_SECONDS = 24h`, `MAX_OVERLAP_SECONDS = 7d`). Every admin mutation runs inside `auditService.audited(actor, name, fn)` so the `AuditLog` entry commits in the **exact same Mongo transaction** as the key/webhook change (`D59`).
- **Weak spot**: API keys are SHA-256 hashed without per-key salt (fine for high-entropy `randomToken()` secrets, unlike low-entropy passwords).

### Q28. How does distributed rate limiting work across multiple API replicas without Redis?

- **Code**: `backend/src/middleware/rateLimit.js::rateLimit`, `hashPart`, `backend/src/config.js` (`RL_*`).
- **Test**: `backend/test/rateLimit.test.js`.
- **Answer**: Uses a shared `ratelimits` Mongo collection with atomic `findOneAndUpdate({ key, windowStart }, { $inc: { count: 1 } }, { upsert: true })` and a TTL index expiring old windows (`D22`). Email identifiers are truncated SHA-256 (`hashPart`) so PII isn't stored in rate-limit keys.
- **Weak spot**: Fixed windows allow up to 2x burst across a boundary, and every limited endpoint (login, register, webhooks) pays 1 Mongo write (`RFC-001` moves this to Redis).

### Q29. Why did `GET /api/v1/payments/stream` (SSE) flake under `--sequence.shuffle`, and how was it fixed?

- **Code**: `backend/src/routes/paymentStream.js::serveStream`, `backend/src/repositories/paymentRepo.js::watchStatusChanges`, `currentOperationTime`.
- **Test**: `backend/test/paymentStream.test.js` (`never misses a change made right after ready, even when the change stream attaches late`).
- **Answer**: Root cause (`38e800d`, P001): `Payment.watch(...)` attaches its server-side Mongo change-stream cursor asynchronously after listeners attach. On a contended box, the client received `event: ready`, updated `Payment`, and the update landed _before_ the cursor opened, causing `nextEvent()` to hang 30s. Fix: read `currentOperationTime()` (`hello` command) _before_ sending `ready` and pass `startAtOperationTime` to `watchStatusChanges` (when no `Last-Event-ID` resume token is present). Also caps open streams per merchant (`SSE_MAX_STREAMS_PER_MERCHANT`) and bounds stream lifetime (`SSE_MAX_AGE_MS`).
- **Weak spot**: A stream stays open up to `SSE_MAX_AGE_MS` (`600 s`) even if the user's session is revoked mid-stream (revocation is checked on connect/reconnect, not pushed to open streams).

### Q30. How do you ensure OpenAPI documentation cannot drift from the actual Express endpoints and responses?

- **Code**: `backend/src/routes/docs.js`, `backend/test/helpers/contract.js`, `backend/test/openapi.test.js`.
- **Test**: `backend/test/openapi.test.js`.
- **Answer**: OpenAPI 3.1 schemas are generated directly from the Zod validation schemas (`D44`), and supertest helpers validate test HTTP responses against the OpenAPI spec via `ajv` on every test run.
- **Weak spot**: Only routes exercised in tests with the contract helper are runtime-checked; new routes without contract test assertions could omit response fields unless covered.

---

## 5. AI Sidecar, MLOps, Scaling & Operations

### Q31. Why does the payment request path NOT call the AI service synchronously, and what happens if the AI service is down or compromised? `[MUST KNOW COLD]`

- **Code**: `backend/src/services/paymentService.js::createPayment`, `backend/src/workers/riskScorer.js::scorePayments`, `backend/src/lib/aiClient.js::FALLBACK`.
- **Test**: `backend/test/ai.test.js`, `scripts/gameday/04-ai-service-down.mjs`.
- **Answer**: `createPayment` sets `riskPending: true` and returns without waiting on AI (`D26`). `riskScorer` runs every `2 s` in the worker (`batch = 50`) using historical point-in-time features (`merchantFeatures`). Any timeout (`2000 ms`), 5xx, or Zod validation failure degrades to `FALLBACK` (`riskScore: null, decision: 'review', topReasons: ['ai_unavailable']`). The AI never touches MongoDB and even `decision: 'block'` is purely advisory (`D17`).
- **Weak spot**: A `2 s` scoring lag means an instantaneous high-velocity burst isn't flagged until after payment creation (intentional trade-off for latency & availability).

### Q32. Why did logistic regression beat XGBoost in the fraud model registry? `[MUST KNOW COLD]`

- **Code**: `ai/model/registry.json`, `ai/reports/merchant_fraud_eval.json`, `ai/fraud/merchant.py::generate_shifted`, `ai/fraud/evaluate.py`.
- **Test**: `ai/tests/test_honest_eval.py`, `ai/tests/test_merchant.py`.
- **Answer**: Under in-distribution evaluation, XGBoost looked better (`PR-AUC 0.827`, precision `0.667` vs logreg `0.805`, precision `0.162`). Under distribution shift (`generate_shifted` introducing new attack patterns, `D45`), XGBoost collapsed: `PR-AUC` dropped `0.252` (to `0.575`) and `recall_on_new_attack` was only `0.077` (`7.7%`), whereas logistic regression dropped only `0.081` (`PR-AUC 0.724`) and achieved `1.00` (`100%`) recall on the unseen attack pattern. The registry selects by shifted PR-AUC.
- **Weak spot**: All merchant-payment training/shifted metrics come from synthetic data (`fraud/merchant.py`, `D33`), and logreg's shifted calibration ECE is `0.304` (over-confident probabilities under base-rate shift from `1.9%` to `5.0%`).

### Q33. How do you detect feature drift in production and safely test candidate models?

- **Code**: `ai/fraud/drift.py::DriftMonitor`, `psi`, `ai/app.py` (shadow scoring + `/metrics`).
- **Test**: `ai/tests/test_mlops.py`.
- **Answer**: `DriftMonitor` maintains a sliding window of the last 500 inputs and computes Population Stability Index (`aegis_ai_feature_psi{feature}`) against the training reference distribution (`docker/alerts.yml` alerts at `> 0.25` for 15m). Meanwhile, `SHADOW_MODEL_PATH` (`candidate.joblib`, XGBoost) scores live requests in shadow mode without affecting responses, emitting `aegis_ai_shadow_disagreements_total`.
- **Weak spot**: `DriftMonitor` state is in-memory per AI worker process and resets on container restart.

### Q34. How do you stop the Ops Copilot and Evidence Pack LLM layers from hallucinating facts, numbers, or citations?

- **Code**: `ai/rag/copilot.py::Copilot`, `validate`, `ai/evidence/pack.py::facts_of`, `validate`, `backend/src/lib/aiClient.js::guardEvidence`.
- **Test**: `ai/tests/test_rag.py`, `ai/tests/test_evidence.py`, `backend/test/copilot.test.js`, `backend/test/evidencePacks.test.js`.
- **Answer**: Hybrid BM25 + retrieval supplies numbered chunks/facts. `validate()` enforces that every output sentence/claim cites at least one retrieved ID (`cites.length > 0`) and that numbers/tokens in the claim appear in the cited fact text; unsupported claims are dropped (`dropped` count) or trigger an explicit `"I don't know"` refusal (`D47`). In `aiClient.js`, Express **re-validates** (`guardEvidence`) against its own `knownIds` set so a compromised AI service cannot invent IDs (`D55`).
- **Weak spot**: Deterministic lexical/number checking cannot catch subtle paraphrased causal misattributions when the cited chunk happens to share keywords and numbers.

### Q35. How is the Investigation Agent prevented from mutating data or leaking prompt-injected instructions?

- **Code**: `ai/agent/loop.py::investigate`, `_finish`, `ai/agent/tools.py`, `ai/llm/sanitize.py::defang`.
- **Test**: `ai/tests/test_agent.py`, `ai/tests/test_redteam.py`.
- **Answer**: The agent only sees a read-only snapshot bundle passed from Express (`D48`), runs an allow-listed tool set within `MAX_STEPS`, and `_finish` verifies that cited evidence IDs and `proposal.targetId` were actually observed in tool trace outputs. Untrusted merchant/gateway strings pass through `sanitize.py::defang` (`D60`) so they cannot close XML/prompt delimiter tags or widen allow-lists.
- **Weak spot**: Even with `defang`, a poisoned string inside an observed bundle field could influence the free-text `summary` field (bounded to `800` chars, though never executed).

### Q36. What breaks first at 10x and 100x load, based on actual measurements? `[MUST KNOW COLD]`

- **Code**: `docs/scaling.md`, `bench/results/*-c128.json`, `bench/results/*-api3-c128.txt`, `backend/scripts/bench-contention.js`.
- **Test**: `bench/run.mjs` (CI `bench` workflow).
- **Answer**: On a 4-vCPU VM (`docs/scaling.md` Q8), scaling from 1 to 3 API replicas lifted `payment_create` from `133 -> 250 req/s` (`+88%`) and `webhook capture` from `83 -> 133 req/s` (`+60%`), shifting CPU saturation from the API (`82% -> 43%/replica`) to **MongoDB (`185%` of a core)**. Before D34, hot-merchant `BalanceSnapshot` updates caused ~3 retries/posting and `6281 ms` p99 (`24 req/s`). At 10x (~1,300+ capture/s), a single Mongo primary's multi-document transaction IOPS + `ratelimits` writes saturate first (`RFC-001`), followed by the single-process polling worker (`riskScorer`, `outboxDispatcher`).
- **Weak spot**: All benchmarks ran on a single shared 4-vCPU CI VM (not isolated Mongo hardware or multi-merchant Zipf traffic — addressed in `S10` and `RFC-001`).

### Q37. Why use a hand-rolled `AsyncLocalStorage` W3C `traceparent` module instead of the OpenTelemetry SDK?

- **Code**: `backend/src/lib/trace.js::tracing`, `runWithTrace`, `traceHeaders`, `docs/decisions.md` (D31, D40).
- **Test**: `backend/test/observability.test.js`.
- **Answer**: `trace.js` is ~37 lines with zero dependencies: it parses/generates W3C `traceparent`, propagates `traceId` across Express, pino logs, `gatewayClient`, `aiClient`, and worker jobs (`payment.traceId` / `outbox.traceId`) at negligible overhead (`D40`). Full OTel SDK was deferred because there is no collector/Jaeger backend in the stack yet.
- **Weak spot**: Without a collector or span timing export, latency breakdown across internal steps (`DB` vs `gateway` vs `serialization`) relies on log timestamps and HTTP histograms rather than distributed waterfall spans (`S11` addresses worker/AI `traceparent` preservation).

### Q38. How are Prometheus alert rules tested so they cannot rot silently?

- **Code**: `docker/alerts.yml`, `backend/test/alertRules.test.js`, `backend/src/services/metricsService.js::collectMetrics`, `backend/src/lib/metrics.js`.
- **Test**: `backend/test/alertRules.test.js` (+ `promtool check rules` in CI).
- **Answer**: `D41` enforces three-way verification: (1) `promtool` syntax/unit checks in CI, (2) `alertRules.test.js` asserting every alert has a valid `expr`/`for`, references only `aegis_*` metrics actually exported in `metrics.js` / `metricsService.js` / `ai/app.py`, and maps 1:1 with a row in `docs/runbook.md`, and (3) compose mounts the exact same `docker/alerts.yml` into Prometheus.
- **Weak spot**: `docker/alerts.yml` has no Alertmanager receiver configured in compose (`docs/runbook.md`), and prior to S2/S3 lacked multi-window SLO burn-rate alerts and individual runbook files.

### Q39. How are code complexity and quality ratchets enforced across JS and Python?

- **Code**: `eslint.config.js` (`complexity: 10`, `max-depth: 3`, `max-params: 4`, `max-lines-per-function: 60`, `import/no-cycle`), `tsconfig.json` (`checkJs`, `strict`), `ai/ruff.toml`, `scripts/check-no-any.mjs`, `scripts/check-doc-links.mjs`.
- **Test**: CI quality jobs (`npm run lint`, `npm run typecheck`, `npm run format:check`, `ruff`, `vulture`, `jscpd`, `knip`).
- **Answer**: Strict ESLint complexity/nesting/cycle rules and `tsc --noEmit` over JSDoc (`checkJs + strict`) keep functions small and side-effect boundaries clear (`D58`), while `check-doc-links.mjs` verifies every markdown link in `DESIGN.md` / `docs/*.md` points to real files and line numbers.
- **Weak spot**: `Q2` ratchets (`explicit any` count and backend branch coverage `82.8% -> 90%`, `mypy --strict` on `ai/`) are tracked as progressive gates rather than 0-error strict blocks yet (`PROGRESS.md`).

### Q40. How does the frontend SSE/API stay fast and safe in browsers without leaking secrets or stale cache?

- **Code**: `backend/src/middleware/securityHeaders.js`, `backend/src/lib/csp.js`, `backend/src/routes/paymentStream.js` (`cache-control: no-store, no-transform`), `frontend/` (`dist-demo` isolation via `scripts/check-no-demo.mjs`).
- **Test**: `backend/test/security.test.js`, `backend/test/paymentStream.test.js`, Playwright e2e + Lighthouse CI (`>= 95`, `D53`, `D54`).
- **Answer**: Refresh tokens stay in `HttpOnly; SameSite=Strict` cookies (never `localStorage`), access tokens live in memory, responses enforce nonce-based CSP (`D59`), and SSE streams set `cache-control: no-store, no-transform` + `x-accel-buffering: no` so Firefox/nginx neither cache nor buffer live payment frames.
- **Weak spot**: Nginx-served static SPA security headers are separated from API `securityHeaders` (`D24`), and GitHub Pages live demo link requires repo Pages activation (`PROGRESS.md`).
