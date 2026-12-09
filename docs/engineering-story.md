# Engineering story

Three problems, told as symptom, hypothesis, evidence, fix, result and next step. Numbers come from committed files (`bench/results/`) and tests named below; where a number comes from one CI runner it says so.

## 1. Webhook ingest slows to a crawl on one busy merchant (S1)

**Symptom.** The load test of the webhook endpoint showed 24 requests/s, p99 6281 ms and 8 errors on the CI runner. Adding merchants made no difference to the story: a single hot merchant was slow.

**Hypothesis.** Every posting updates the merchant's balance snapshot document inside the transaction. Two concurrent postings for one merchant write the same document, one gets a write conflict and the driver re-runs its whole transaction. Retries, not CPU, would be the cost.

**Evidence.** The wrapper `withCountedTransaction` counts attempts and retries per transaction name (`aegis_txn_attempts_total`, `aegis_txn_retries_total`). `backend/scripts/bench-contention.js` posts concurrently with `BALANCE_SNAPSHOTS=on|off`:

| Case                        | Postings/s | p99     | Retries per posting |
| --------------------------- | ---------- | ------- | ------------------- |
| One merchant, snapshots on  | 141        | 1386 ms | 2.96                |
| One merchant, snapshots off | 798        | n/a     | 0                   |
| 50 merchants, snapshots on  | 845        | n/a     | 0                   |

Turning the snapshot off removed the retries and 5.7 times the throughput came back; spreading over 50 merchants did the same. That pins it on the single hot document, not on the ledger insert itself (`bench/results/contention-before-local.json`).

**Fix.** A posting now appends a `balance_deltas` document (one insert, no shared document). The `balance-checkpoint` job, every second, folds deltas into snapshots with claim-first folding so any number of workers apply each delta exactly once. A read is the snapshot plus unfolded deltas inside a snapshot-isolated transaction, so it is correct at any moment. The invariant checker counts unfolded deltas. A deterministic regression test (`postingContention`) shows a competing posting retried 25 times before the change and 0 after.

**Result.** Microbenchmark, one hot merchant: 487 postings/s, p99 55 ms, 0 retries (`contention-after-local.json`). Full-stack webhook ingest on the CI runner: 24 to 67 requests/s, p99 6281 ms to 465 ms, errors 8 to 0 (`bench/results/2026-12-09T10-43-58-624Z-github-actions-snapshots-on.json`). Reading a balance at 100k lines: 7.7 ms from snapshot plus deltas against 332.7 ms for a full scan (`balance-read-local.json`). Caveat: the CI runs landed on different CPU models, so compare the shape (retries, p99), not the exact requests/s.

**Next.** Fold lag is now an alert (30 s). Check the fold job at higher postings rates; its batch size is untuned. Run the bench on one fixed runner type to get comparable before/after numbers.

## 2. A refund that times out must not look like a refund that failed (P0)

**Symptom.** The gateway client turned every failure into one 502. A refund call that timed out was handled like a rejection: the reservation was released and the ledger reversed, although the gateway may have refunded the customer. The merchant would have been out of pocket twice.

**Hypothesis.** The outcome of a call is not binary. A 4xx is a definite "no"; a timeout, network error or 5xx means unknown, and only a definite no may undo local state.

**Evidence.** Tests written first, each failing against the old code: a timeout after the gateway processed the refund keeps the reservation and answers 202; a timeout before the gateway acted is retried with the same reference; a definite rejection releases the reservation; a process dying between reserving and calling the gateway is recovered by a worker (`refunds`, `gatewayClient > gateway outcomes`).

**Fix.** `GatewayError.outcome` is `rejected` or `unknown`. An unknown refund is stored as `unknown` with its reservation kept; the `refundResolver` asks the gateway by our reference, re-sends once if it has no record (the gateway dedupes by reference), and releases the reservation only on a definite rejection. The same typing drives payment creation (`created` stays until the sweeper looks the payment up by reference). Decision D20.

**Result.** The tests above pass; the chaos run (flaky and slow gateways, duplicated and reordered webhooks) ends with balanced books and no unexpected recon exceptions. The trade-off is explicit: money can stay reserved for the resolver interval plus staleness, about 45 s, instead of ever being released early.

**Next.** A real process kill at the exact instant between the gateway acting and our write is only covered in halves (transaction atomicity and poller recovery are tested; the kill is not). A merchant-visible "refund pending" explanation in the API docs.

## 3. What happens to the books when the primary steps down (S3)

**Symptom.** None in production, which was the problem: failover was untested because the test replica set had one node, so "the driver retries" was a belief.

**Hypothesis.** With majority write concern, snapshot reads and the driver's transient-error retry, an election mid-load loses nothing and duplicates nothing, provided every transaction body can be run twice.

**Evidence.** `failover.test.js` runs a real 3-node replica set, steps the primary down during concurrent captures and refunds, then a second time, and asserts balanced ledger, one effect per capture and per idempotency key, valid final states and a changed primary at both elections. The first version asserted that someone noticed the election. CI run 48288322426 failed it: the driver absorbed the election with nothing client-visible and no counted retry, so "felt" depended on timing. Making the test wait for luck would have been the wrong repair.

**Fix.** The disruption is forced (D38): the test opens a transaction, writes in it, then steps the primary down and waits for a new one. That transaction is guaranteed to be hit; the test asserts it sees a transient error label, that `withCountedTransaction` re-runs it (retry counter at least 1) and that its write exists exactly once. The load and all invariants stay. The Mongo policy is explicit (D36: retryable reads and writes, 30 s server selection, majority write concern, snapshot read concern). Around it: three copies of every worker on shared data (`multiWorker`) and a compose chaos run (`scripts/chaos.mjs`, CI job `chaos`).

**Result.** Local: 10 consecutive passes of the failover test; CI run 48322648021 green. In the earlier local run, 0 client-visible failures and 8 driver-absorbed transaction retries. The chaos run created 58 of 60 payments directly, captured 52, resolved 26 refunds, and all invariants held with 0 recon exceptions.

**Next.** The failover test uses a stand-in gateway and a single API process; run it with several API replicas. Measure client-visible latency during an election (it is bounded by the 120 s driver retry window, not measured here). Add `promtool test rules` cases so the alerts are known to fire.
