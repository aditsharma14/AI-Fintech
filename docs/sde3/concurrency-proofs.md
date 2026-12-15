# Concurrency and correctness proofs (S5, S6)

What the tests below establish, and what they do not. Every claim names the test that backs it.

## S5: model-based test

[`backend/test/payments.model.test.js`](../../backend/test/payments.model.test.js) generates random sequences of commands (`capture`, `fail`, `reserve` a refund, `settle` a pending refund, `cancel` a reservation) against the real services and a small in-memory model written from [`docs/state-machine.md`](../state-machine.md). After **every** command the payment's `status`, `refundedAmount` and `refundPending` must equal the model's. At the end of each sequence the ledger must be balanced and `checkInvariants()` must be empty.

- The reserve command asks for random amounts and for exactly what is left, one paisa more and one paisa less, because those are the edges of the rule.
- Seed: fixed in CI (`20261215`) so a red run is reproducible; locally a new seed is printed and `FC_SEED=<n>` replays it. `FC_RUNS=<n>` changes the number of sequences (default 25; 450 sequences passed during development).
- The test has teeth: weakening the model's rule from `<=` to `<` makes it fail within 60 sequences (checked by hand).

**Not proven:** the model covers one payment per sequence and a fake gateway; it does not cover multi-merchant interleavings (S6 covers concurrency), gateway timeouts (`failover.test.js`, `reconciliation` tests) or webhook ordering across payments.

## S6: two real processes, linearizable histories

[`backend/test/concurrency.proof.test.js`](../../backend/test/concurrency.proof.test.js) starts **two separate Node processes** ([`concurrencyChild.mjs`](../../backend/test/helpers/concurrencyChild.mjs)) that connect to the same MongoDB replica set and, at the same moment, deliver webhooks (the same capture event twice, a second capture event, a conflicting `payment.failed`) and compete to reserve refunds on the same three payments. Each operation records its start, end and result. Per payment the history plus the final database state is checked by [`linearize.js`](../../backend/test/helpers/linearize.js), a Wing and Gong search: is there one order of the operations, consistent with real time, that the sequential rules accept with exactly the observed results?

Also asserted per round: the number of `Refund` rows equals the successful reservations, `refundPending` equals their sum and never exceeds the payment amount, the ledger is balanced and the invariant checker finds nothing.

- The checker itself is tested ([`linearize.test.js`](../../backend/test/linearize.test.js)): it accepts an overlapping read of either value and rejects a stale read and an order that two readers disagree about.
- Teeth: deleting the capacity condition from `reserveRefundCapacity` in `paymentRepo.js` makes the proof fail in round 1 (checked by hand).
- Each round the test asserts that operations of the two processes really overlap in time.

**Not proven:**

- Only the sequences it generates (4 rounds, 3 payments each, about 29 operations per round) have been checked. This finds races that show up at this size; it is not an exhaustive proof.
- Both processes talk to one MongoDB node set, so what is proven is the application's use of transactions and conditional updates, not MongoDB's own guarantees.
- Real-time ordering uses the clock of one machine (`performance.timeOrigin`); across machines it would need bounded clock skew.
- Settlement, outbox dispatch and the background workers are covered by the three-copies test in [`multiWorker.test.js`](../../backend/test/multiWorker.test.js) (same process), not by this proof.
- `CONC_ROUNDS=<n>` runs more rounds.
