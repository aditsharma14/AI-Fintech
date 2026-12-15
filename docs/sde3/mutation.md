# Mutation testing: results and the survivors that remain (Q3, S7)

Stryker 10 with the vitest runner, run by [`.github/workflows/mutation.yml`](../../.github/workflows/mutation.yml) on Linux (weekly and on demand; `fresh=true` ignores the incremental cache). Eight modules are mutated: ledger, payment state machine, refund, settlement, idempotency, webhook, ssrf and rate limit. The workflow fails when the overall score is under 90 % **or any single file is** ([`scripts/check-mutation-scores.mjs`](../../scripts/check-mutation-scores.mjs)).

## Before and after

| Module                 | Baseline (run 48720099203) | 8d01f1c (run 49505619139) | Final (run 49513867856, 582507f) |
| ---------------------- | -------------------------- | ------------------------- | -------------------------------- |
| ssrf.js                | 45.6 %                     | 78.3 %                    | **90.95 %**                      |
| rateLimit.js           | 51.2 %                     | 97.7 %                    | **100 %**                        |
| paymentStateMachine.js | 52.4 %                     | 65.1 %                    | **91.11 %**                      |
| webhookService.js      | 70.0 %                     | 88.7 %                    | **95.38 %**                      |
| ledgerService.js       | 71.7 %                     | 89.7 %                    | **97.83 %**                      |
| refundService.js       | 71.8 %                     | 82.9 %                    | **94.83 %**                      |
| idempotency.js         | 80.3 %                     | 92.4 %                    | **92.42 %**                      |
| settlementService.js   | 89.6 %                     | 90.9 %                    | **90.91 %**                      |
| **All files**          | **63.70 %**                | **84.46 %**               | **93.93 %**                      |

(The 8d01f1c column is run 49505619139; run 49513519865 on 21a81a9 scored 87.59 % before the static-mutant comments.)

## What changed the score

- New tests that assert wording, boundaries and bookkeeping rather than status codes: `rateLimitUnit`, `idempotencyUnit`, `ssrfBoundaries`, `ssrfFetch` (the network is faked), `ledgerUnit`, `ledgerMessages`, `refundUnit`, `refundMessages`, `webhookUnit`, `webhookMessages`, `paymentStateMachineUnit` (the legal pairs written out as a literal, not read from `TRANSITIONS`, which made the old test a tautology).
- 66 static mutants (module-level tables and arrow expressions) are disabled with a scoped `// Stryker disable <mutator>` comment, because the Stryker vitest runner does not reload modules per mutant. Hand-mutating them makes the plain suite fail, so they are pinned; see D63 and its addendum. That is a measurement choice: without it the overall score was 87.59 %.

## Survivors that remain (56)

None of these is individually proven equivalent. Probable kinds, not checked one by one: error or log wording that no test asserts (`StringLiteral`), `finally { session.endSession() }` blocks (releasing a session is not observable from outside), defensive branches that cannot be reached (`if (!result) throw ...` after a transaction that always sets it, the webhook backoff cap of 1 hour which attempt 10 never reaches because that attempt is already `dead`), optional chaining on values that are never null, and regex anchors in the ssrf IPv6 parser whose alternatives reject the same inputs.

| File                            | Line | Mutator               | Replacement                      |
| ------------------------------- | ---- | --------------------- | -------------------------------- |
| lib/ssrf.js                     | 45   | Regex                 | `/(\d+\.\d+\.\d+\.\d)$/`         |
| lib/ssrf.js                     | 45   | Regex                 | `/(\d+\.\d+\.\d+\.\d+)/`         |
| lib/ssrf.js                     | 45   | Regex                 | `/(\d+\.\d+\.\d\.\d+)$/`         |
| lib/ssrf.js                     | 45   | Regex                 | `/(\d+\.\d\.\d+\.\d+)$/`         |
| lib/ssrf.js                     | 52   | ArrayDeclaration      | `["Stryker was here"]`           |
| lib/ssrf.js                     | 53   | ArrayDeclaration      | `["Stryker was here"]`           |
| lib/ssrf.js                     | 53   | ArrayDeclaration      | `["Stryker was here"]`           |
| lib/ssrf.js                     | 53   | ConditionalExpression | `false`                          |
| lib/ssrf.js                     | 54   | ConditionalExpression | `false`                          |
| lib/ssrf.js                     | 55   | StringLiteral         | `""`                             |
| lib/ssrf.js                     | 74   | ConditionalExpression | `true`                           |
| lib/ssrf.js                     | 76   | ConditionalExpression | `true`                           |
| lib/ssrf.js                     | 76   | ConditionalExpression | `true`                           |
| lib/ssrf.js                     | 128  | Regex                 | `/\[\|\]$/g`                     |
| lib/ssrf.js                     | 128  | Regex                 | `/^\[\|\]/g`                     |
| lib/ssrf.js                     | 168  | Regex                 | `/\[\|\]$/g`                     |
| lib/ssrf.js                     | 168  | Regex                 | `/^\[\|\]/g`                     |
| lib/ssrf.js                     | 192  | ConditionalExpression | `false`                          |
| lib/ssrf.js                     | 192  | ConditionalExpression | `true`                           |
| lib/ssrf.js                     | 192  | EqualityOperator      | `status < 100`                   |
| lib/ssrf.js                     | 192  | EqualityOperator      | `status > 100`                   |
| lib/ssrf.js                     | 195  | StringLiteral         | `""`                             |
| middleware/idempotency.js       | 34   | StringLiteral         | `""`                             |
| middleware/idempotency.js       | 37   | StringLiteral         | `""`                             |
| middleware/idempotency.js       | 46   | StringLiteral         | `""`                             |
| middleware/idempotency.js       | 69   | StringLiteral         | `""`                             |
| middleware/idempotency.js       | 72   | StringLiteral         | `""`                             |
| services/ledgerService.js       | 53   | OptionalChaining      | `parsed.error.issues[0].message` |
| services/ledgerService.js       | 53   | StringLiteral         | `""`                             |
| services/ledgerService.js       | 147  | ConditionalExpression | `true`                           |
| services/paymentStateMachine.js | 61   | StringLiteral         | `""`                             |
| services/paymentStateMachine.js | 64   | ConditionalExpression | `false`                          |
| services/paymentStateMachine.js | 64   | StringLiteral         | `""`                             |
| services/paymentStateMachine.js | 66   | BlockStatement        | `{}`                             |
| services/refundService.js       | 21   | StringLiteral         | `""`                             |
| services/refundService.js       | 24   | ConditionalExpression | `false`                          |
| services/refundService.js       | 24   | StringLiteral         | `""`                             |
| services/refundService.js       | 163  | StringLiteral         | `""`                             |
| services/refundService.js       | 175  | ObjectLiteral         | `{}`                             |
| services/refundService.js       | 179  | BlockStatement        | `{}`                             |
| services/settlementService.js   | 20   | StringLiteral         | `""`                             |
| services/settlementService.js   | 58   | ObjectLiteral         | `{}`                             |
| services/settlementService.js   | 59   | StringLiteral         | `""`                             |
| services/settlementService.js   | 68   | StringLiteral         | ````                             |
| services/settlementService.js   | 70   | StringLiteral         | `""`                             |
| services/settlementService.js   | 75   | StringLiteral         | ````                             |
| services/settlementService.js   | 79   | LogicalOperator       | `p.refundPending && 0`           |
| services/webhookService.js      | 38   | StringLiteral         | `""`                             |
| services/webhookService.js      | 67   | StringLiteral         | `""`                             |
| services/webhookService.js      | 83   | StringLiteral         | `""`                             |
| services/webhookService.js      | 84   | StringLiteral         | `""`                             |
| services/webhookService.js      | 103  | BlockStatement        | `{}`                             |
| services/webhookService.js      | 112  | ConditionalExpression | `false`                          |
| services/webhookService.js      | 112  | OptionalChaining      | `event.gatewayPaymentId`         |
| services/webhookService.js      | 114  | ConditionalExpression | `true`                           |
| services/webhookService.js      | 137  | OptionalChaining      | `order.status`                   |

Regenerate with `node scripts/check-mutation-scores.mjs` on the downloaded `stryker-report` artifact; the per-mutant list is in its `mutation/mutation.json`.

## The 56 survivors, classified (R7, 2026-12-15)

Source: Stryker report of run 49522511479 (56 survivors). Each was read against its source line, tests were written for 20 of them, and a fresh run (**49562785528**, commit f8149da) was compared with the old list. Result: **8 killed, 48 still survive, 2 new survivors** (`webhookService.js` 67, same defensive guard as before but on a shifted line; `ssrf.js` 145, the empty address passed to the lookup callback). Overall score 93.93 % to **94.59 %** (874 of 924 detected, 50 survivors). Per module: ssrf 91.84, paymentStateMachine 91.11, idempotency 92.42, refund 94.83, webhook 94.87, settlement 97.40, ledger 97.83, rateLimit 100.

"Equivalent" and "accepted" are my reading of the code, not something a test proves.

| Where                                                                                       | Mutants    | Outcome                        | Reason                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------- | ---------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ssrf.js` 45 (IPv4 tail regex)                                                              | 4          | 3 killed, 1 survives           | `ssrfIpv6.test.js`; the survivor is the regex with its `$` anchor removed, which only differs when text follows the tail                                                                                                                      |
| `ssrf.js` 52-55, 74, 76 (`::` expansion, fe80::/10, 2001:db8::/32)                          | 9          | **still survive, unexplained** | `ssrfIpv6.test.js` asserts the right answers for both edges of each range and passes, yet these mutants live. Likely cause is that the mutated code runs at module load or is shadowed by an earlier branch, but I did not verify that. Open. |
| `ssrf.js` 128, 168 (strip `[` `]`)                                                          | 4          | equivalent                     | the URL parser only yields brackets at the two ends of an IPv6 host                                                                                                                                                                           |
| `ssrf.js` 192 (empty-body statuses)                                                         | 4          | accepted                       | 1xx cannot reach this code; the rest were not examined further                                                                                                                                                                                |
| `ssrf.js` 195 (`'error'` event name)                                                        | 1          | accepted                       | socket error after the headers is not simulated                                                                                                                                                                                               |
| `idempotency.js` 34, 37, 46, 69, 72                                                         | 5          | accepted                       | error message wording; codes are asserted, sentences are not                                                                                                                                                                                  |
| `ledgerService.js` 53                                                                       | 2          | equivalent                     | a failed parse always has a first issue                                                                                                                                                                                                       |
| `ledgerService.js` 147                                                                      | 1          | accepted                       | not examined                                                                                                                                                                                                                                  |
| `paymentStateMachine.js` 61, `refundService.js` 21 and 163, `webhookService.js` 84          | 4          | accepted                       | transaction label strings, visible only in the retry counter metric                                                                                                                                                                           |
| `paymentStateMachine.js` 64, `refundService.js` 24, `webhookService.js` 67                  | 5 (+2 new) | equivalent                     | defensive "no result" guards after a write that cannot return nothing                                                                                                                                                                         |
| `paymentStateMachine.js` 66, `refundService.js` 179, `webhookService.js` 103 (`finally {}`) | 3          | accepted                       | skipping `endSession` leaks a session but changes no result a test sees                                                                                                                                                                       |
| `refundService.js` 175                                                                      | 1          | accepted                       | reason text of the reversal posting, not examined                                                                                                                                                                                             |
| `settlementService.js` 20, 58, 59, 75, 79                                                   | 5          | **killed**                     | `settlementMessages.test.js` (capture reason, gateway refund id stored, `already_settled`, refund reason, one of two pending refunds leaves the other pending)                                                                                |
| `settlementService.js` 68, 70                                                               | 2          | still survive                  | the orphan-refund branch (idempotency key, `'applied'` return) is not covered by the new test; needs an orphan refund case. Open.                                                                                                             |
| `webhookService.js` 38, 83, 112, 114, 137                                                   | 6          | accepted                       | unknown-gateway wording, the initial `'noop'` label, guards on the deferred-event path, not examined                                                                                                                                          |
| `ssrf.js` 145                                                                               | 1 new      | accepted                       | the empty address argument the callback receives; Node ignores it on error                                                                                                                                                                    |

Open follow-ups: why the nine IPv6 mutants survive, and an orphan-refund settlement test for lines 68 and 70.
