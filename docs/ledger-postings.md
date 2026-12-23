# Ledger postings

All amounts are integer paise. Every posting is one balanced journal entry (debits = credits), written
inside the same Mongo transaction as the payment state change and its outbox row. Accounts (per merchant):
`customer_clearing` (liability), `gateway_receivable` (asset), `merchant_balance` (liability),
`fees_expense` (expense), `gst_on_fees` (asset, input tax credit), `refunds_payable` (liability).

Fee model (`backend/src/lib/fees.js`): fee `F = round_half_up(A * 2%)`, GST `G = round_half_up(F * 18%)`, integer math only.

## Capture (payment `pending -> captured`), amount A

Entry 1, reference = paymentId, key `capture:<paymentId>`: the gateway confirmed the customer's money.

| Account            | Dr  | Cr  |
| ------------------ | --- | --- |
| gateway_receivable | A   |     |
| customer_clearing  |     | A   |

Entry 2, key `allocate:<paymentId>`: clear the funds to the merchant; the gateway keeps its fee and GST out of the receivable.

| Account            | Dr  | Cr    |
| ------------------ | --- | ----- |
| customer_clearing  | A   |       |
| fees_expense       | F   |       |
| gst_on_fees        | G   |       |
| merchant_balance   |     | A     |
| gateway_receivable |     | F + G |

After a capture: `customer_clearing = 0`, `merchant_balance = A`, `gateway_receivable = A - F - G`, and
`merchant_balance - fees_expense - gst_on_fees == gateway_receivable` (what we owe the merchant net of fees equals
what the gateway owes us). This invariant is asserted in tests.

## Refund reservation (API request), amount R

Entry key `refund-reserve:<refundId>`: the merchant's balance drops as soon as the refund is accepted, so it
cannot be paid out twice. `payment.refundPending += R` in the same transaction (guarded atomically so that
`refundedAmount + refundPending <= amount`).

| Account          | Dr  | Cr  |
| ---------------- | --- | --- |
| merchant_balance | R   |     |
| refunds_payable  |     | R   |

## Refund processed (gateway webhook `refund.processed`), amount R

Entry key `refund-settle:<refundId>`; payment moves to `partially_refunded` or `refunded`
(`refunded` once `refundedAmount == amount`). Fees are not returned by the gateway in this model.

| Account            | Dr  | Cr  |
| ------------------ | --- | --- |
| refunds_payable    | R   |     |
| gateway_receivable |     | R   |

## Refund failed at the gateway (API call error)

The reservation is undone with a reversing entry (`LedgerService.reverse`) and `refundPending -= R`.

## No posting

`pending -> failed`, `pending -> expired`, `created -> pending`: no money moved. They still write an outbox row.

## Anomalies (never silently posted)

A capture webhook with an amount that differs from the payment, or for a payment that is already `failed` while its order is not paid, is stored with status `ignored` and note `anomaly:*` for reconciliation. It is never applied. A capture for a `failed` payment whose order another payment already paid is booked and refunded in full, like a late capture (below).
A capture for an `expired` payment is booked and refunded in full (D69): Dr gateway_receivable / Cr refunds_payable A when it arrives, then Dr refunds_payable / Cr gateway_receivable A when the gateway confirms the refund; `merchant_balance` is never touched.

## Disputes (webhooks `dispute.opened|won|lost`), amount D (D71)

| Event  | Debit              | Credit               |
| ------ | ------------------ | -------------------- |
| opened | merchant_balance D | disputes_held D      |
| won    | disputes_held D    | merchant_balance D   |
| lost   | disputes_held D    | gateway_receivable D |

Example, payment 100,000, dispute 40,000 lost: merchant_balance 100,000 -> 60,000, disputes_held 0, gateway_receivable falls by 40,000 until the settlement file's chargeback line books Dr gateway_receivable / Cr bank 40,000.

## Settlement (reconciliation)

When the gateway's T+1 settlement file, our ledger and the bank statement agree on a capture, one entry moves the payout from the gateway to the bank,
using the net amount `A - F - G` (gross minus fee and GST):

| Account            | Dr    | Cr    |
| ------------------ | ----- | ----- |
| bank               | A-F-G |       |
| gateway_receivable |       | A-F-G |

After settlement `gateway_receivable` for that payment is zero (proved by `reconciliation.test.js`, including a fast-check property).

**Partial settlement.** If the gateway pays only part of a row (`paidNet` below the net amount), only the paid part is booked (key `settle:<paymentId>:<date>`), `payment.settledNet` accumulates, `settledAt` stays unset and a `partial_settlement` exception is raised. A later file that lists the remainder completes it. Re-running a file books nothing twice.

**Refund line (negative).** A refund the gateway processed appears as a negative row (`kind: 'refund'`, gross `-R`, no fee). Booking it (key `settle-refund:<refundId>`, reference = the payment) returns `gateway_receivable` to zero and reduces what the bank received:

| Account            | Dr  | Cr  |
| ------------------ | --- | --- |
| gateway_receivable | R   |     |
| bank               |     | R   |

**Chargeback line (negative).** A row of `kind: 'chargeback'` whose reference is the id of a LOST dispute of the same amount is booked (key `settle-dispute:<disputeId>`: Dr gateway_receivable / Cr bank). Any other chargeback row is money the gateway took back for a dispute that we have no record of (or one still open or won, or of another amount). That is never booked automatically: it raises `chargeback_unbooked` for a human, and the bank total still ties out because the bank really paid less. Rows for unknown payments or refunds raise `missing_in_ledger`; a refund we processed that the file omits raises `missing_in_settlement`. All of this is proved by `reconciliationRefunds.test.js`, including a fast-check property over random capture and refund histories.
