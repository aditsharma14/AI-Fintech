# Money flows with example postings

All amounts are integer paise (₹1 = 100 paise); there is no floating-point money anywhere. Every posting is one balanced journal entry (debits equal credits) and is written in the same database transaction as the state change that caused it. The full account list and the rules are in [ledger-postings.md](ledger-postings.md); this page follows one payment through its life with real numbers.

**Fee rule** (`backend/src/lib/fees.js`, D72): the fee is 2 % of the amount, rounded half up; GST is 18 % of the fee, rounded half up; both integer math.

## Worked amounts

| Example           | Numbers                                    |
| ----------------- | ------------------------------------------ |
| ₹1,000.00 payment | A = 100000, F = 2000, G = 360, net = 97640 |
| ₹499.00 payment   | A = 49900, F = 998, G = 180, net = 48722   |

(`backend/test/docsConsistency.test.js` recomputes F and G from the code and fails if these lines are wrong.)

## 1. Capture: the customer paid ₹1,000.00

```mermaid
flowchart LR
  CC["customer pays gateway"] --> GR["gateway_receivable +100000"]
  GR --> CL["customer_clearing"]
  CL --> MB["merchant_balance +100000"]
  GR --> FEE["fees 2000 + GST 360 stay with the gateway"]
```

Two entries, one transaction, together with `pending -> captured` and the outbox row:

| Entry (key)            | Account            | Debit  | Credit |
| ---------------------- | ------------------ | ------ | ------ |
| `capture:<paymentId>`  | gateway_receivable | 100000 |        |
|                        | customer_clearing  |        | 100000 |
| `allocate:<paymentId>` | customer_clearing  | 100000 |        |
|                        | fees_expense       | 2000   |        |
|                        | gst_on_fees        | 360    |        |
|                        | merchant_balance   |        | 100000 |
|                        | gateway_receivable |        | 2360   |

Afterwards: `merchant_balance` 100000, `gateway_receivable` 97640 (what the gateway still owes us), `customer_clearing` 0.

## 2. Partial refund of ₹300.00

Accepted at once, so the merchant cannot spend the money twice:

| Entry (key)                 | Account          | Debit | Credit |
| --------------------------- | ---------------- | ----- | ------ |
| `refund-reserve:<refundId>` | merchant_balance | 30000 |        |
|                             | refunds_payable  |       | 30000  |

When the gateway confirms (`refund.processed`), the payment becomes `partially_refunded`:

| Entry (key)                | Account            | Debit | Credit |
| -------------------------- | ------------------ | ----- | ------ |
| `refund-settle:<refundId>` | refunds_payable    | 30000 |        |
|                            | gateway_receivable |       | 30000  |

If the gateway rejects it, a reversing entry undoes the reservation. If the answer is lost, the resolver asks the gateway by our reference until it knows. A crash between any two of these steps rolls back whole (`backend/test/crashPairs.test.js`).

## 3. A capture that arrives after the payment expired (D69)

The customer was charged for an attempt we had given up on. The money is booked and given back in full; the merchant's balance is never touched:

| Step             | Account            | Debit  | Credit |
| ---------------- | ------------------ | ------ | ------ |
| capture arrives  | gateway_receivable | 100000 |        |
|                  | refunds_payable    |        | 100000 |
| gateway confirms | refunds_payable    | 100000 |        |
|                  | gateway_receivable |        | 100000 |

The payment keeps its terminal `expired` status. If another payment already paid the order, the same thing happens with the reason "duplicate capture on paid order".

## 4. A lost dispute of ₹400.00 (D71)

| Event            | Account            | Debit | Credit |
| ---------------- | ------------------ | ----- | ------ |
| `dispute.opened` | merchant_balance   | 40000 |        |
|                  | disputes_held      |       | 40000  |
| `dispute.lost`   | disputes_held      | 40000 |        |
|                  | gateway_receivable |       | 40000  |
| settlement line  | gateway_receivable | 40000 |        |
|                  | bank               |       | 40000  |

If the dispute is won, the hold returns to `merchant_balance` instead.

## 5. Settlement: the bank pays out

The gateway's file, our ledger and the bank statement are compared per payment. When they agree, one entry moves the payout:

| Entry (key)          | Account            | Debit | Credit |
| -------------------- | ------------------ | ----- | ------ |
| `settle:<paymentId>` | bank               | 97640 |        |
|                      | gateway_receivable |       | 97640  |

A partial payout books only the part paid (key `settle:<paymentId>:<date>`) and raises `partial_settlement`; a refund line books Dr gateway_receivable / Cr bank for the refund amount. Anything that does not match is an exception for a human with a reason code, never a silent adjustment. Replaying the same file changes nothing (`backend/test/reconciliationMutants.test.js`).

## The invariants these preserve

- Total debits equal total credits, per entry and per merchant.
- After capture: `merchant_balance - fees_expense - gst_on_fees == gateway_receivable`.
- After a payment and its refunds are settled, `gateway_receivable` for that payment nets to zero (`backend/test/reconciliationRefunds.test.js` proves it over random histories).
- No posting is ever edited or deleted; corrections are new, reversing entries.
