# Who can change money state, and which checks each path applies

Audit round 1, item 4. "Money state" means a payment's status and amounts, a refund's status, a dispute, and the ledger. A gateway fact is an amount or currency the gateway reports. Every path that acts on one must compare it with ours, and a missing value counts as a mismatch. `backend/test/moneyPaths.test.js` fails when a source file starts writing money state and is not listed here.

## Files that write money state

| File                                               | What it writes                                            |
| -------------------------------------------------- | --------------------------------------------------------- |
| `backend/src/services/settlement/capture.js`       | capture and close (the only writer of a captured payment) |
| `backend/src/services/settlement/refundSettle.js`  | refund settlement (the one path every confirmation takes) |
| `backend/src/services/settlement/refundBooking.js` | a refund a person books, at the gateway's figures         |
| `backend/src/services/refundService.js`            | refund reservation and its cancellation                   |
| `backend/src/services/disputeService.js`           | dispute hold, release and loss                            |
| `backend/src/services/reconciliation/booking.js`   | payout, refund and chargeback postings from a file        |
| `backend/src/services/paymentService.js`           | created to pending or failed after our own gateway call   |
| `backend/src/workers/paymentSweeper.js`            | created to pending or failed for a call we lost           |

## Entry points and their checks

| Entry point                                        | Goes through                             | Amount                     | Currency | Missing is a mismatch | A mismatch is                                                                                                                         |
| -------------------------------------------------- | ---------------------------------------- | -------------------------- | -------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| webhook `payment.captured`                         | `settlement.captureMismatch` + capture   | yes                        | yes      | yes                   | held, `capture_mismatch` exception                                                                                                    |
| poller (gateway says captured)                     | `settlement.capture`                     | yes                        | yes      | yes                   | held, `capture_mismatch` exception                                                                                                    |
| webhook `refund.processed`                         | `settlement.applyRefundProcessed`        | yes                        | yes      | yes                   | not settled, `refund_mismatch` exception                                                                                              |
| refund resolver (gateway lookup)                   | `settlement.applyRefundProcessed`        | yes                        | yes      | yes                   | not settled, `refund_mismatch` exception                                                                                              |
| webhook `dispute.opened/won/lost`                  | `disputeService`                         | yes                        | yes      | yes                   | ignored, `anomaly:dispute_currency_mismatch` or `dispute_amount_mismatch`, and `chargeback_unbooked` in reconciliation if money moved |
| webhook `payment.failed`, poller failure or expiry | `settlement.close`                       | n/a                        | n/a      | n/a                   | no money moves                                                                                                                        |
| sweeper                                            | `transition` (created to pending/failed) | n/a                        | n/a      | n/a                   | no money moves; a later capture goes through the check                                                                                |
| reconciliation                                     | `reconciliation/*`                       | yes (file gross, fee, net) | no       | no                    | `amount_mismatch`, `fee_mismatch` exceptions                                                                                          |
| merchant refund request                            | `refundService.requestRefund`            | ours                       | ours     | n/a                   | rejected over the refundable amount (captured minus refunded, pending and disputed)                                                   |

## What is not covered

- Reconciliation files carry no currency, so a file in another currency would be compared by amount only (`docs/known-limitations.md`).
- A `payment.failed` for a payment held after a capture mismatch is applied like any other failure.
