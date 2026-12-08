# Payment state machine

Source of truth: `backend/src/services/paymentStateMachine.js` (the `TRANSITIONS` table). Nothing else
writes `payment.status`; every change goes through `transition()`, which writes the new status, the ledger
entry and the outbox row in one Mongo transaction.

| From               | Allowed next                                   |
| ------------------ | ---------------------------------------------- |
| created            | pending                                        |
| pending            | captured, failed, expired                      |
| captured           | partially_refunded, refunded                   |
| partially_refunded | partially_refunded (another partial), refunded |
| failed             | (terminal)                                     |
| expired            | (terminal)                                     |
| refunded           | (terminal)                                     |

Anything else throws `409 INVALID_TRANSITION`. `paymentStateMachine.test.js` checks all 49 (from, to) pairs.

## Concurrency

`transition()` reads the payment, validates the move, then updates with a filter on the status AND
`version` it read (`findOneAndUpdate`), bumping `version`. If another writer got there first the filter
misses and the caller gets `409 CONCURRENT_UPDATE` (or Mongo retries the transaction on a write conflict).
Exactly one of N concurrent callers wins; see decisions D8.
