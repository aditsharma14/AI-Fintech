# Architecture

AEGIS Lite moves money for merchants: it takes a payment from a gateway, keeps a double-entry ledger of who owns what, refunds it, and proves at the end of the day that the gateway, the ledger and the bank agree. This page shows the parts, who talks to whom, and where the guarantees come from.

```mermaid
flowchart LR
  Browser["Merchant browser (React SPA)"] -->|HTTPS| Web["web: nginx, serves the SPA, proxies /api"]
  Web --> Api["api: Express 5, one process per replica"]
  Api -->|"state + ledger + outbox in ONE transaction"| Mongo[("MongoDB replica set")]
  Worker["worker: scheduler of background jobs"] --> Mongo
  Gateway["Payment gateway (mock, or Razorpay test mode)"] -->|"signed webhooks"| Api
  Api -->|"create payment, create refund"| Gateway
  Worker -->|"poll, resolve, reconcile"| Gateway
  Worker -->|"signed webhooks, retried"| Merchant["Merchant's endpoint"]
  Api -.->|"advisory only: score, copilot, investigate, evidence"| Ai["ai: Flask service"]
  Worker -.->|"risk scoring"| Ai
```

Solid arrows move money or change state. Dotted arrows are advice: if the AI service is down, wrong or hostile, nothing about a payment changes (`docs/ai-data-flow.md`, `backend/test/aiSafety.test.js`).

## The parts

| Part     | Folder                                       | What it does                                                                                                                                                                       |
| -------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API      | `backend/src/routes`                         | Authenticates, authorises, validates, then calls a service. Every route carries its policy, proved by walking the router (D73).                                                    |
| Services | `backend/src/services`                       | The rules: the payment state machine, the ledger, refunds, disputes, settlement, reconciliation. The only place money logic lives.                                                 |
| Repos    | `backend/src/repositories`                   | The only place that talks to Mongo collections.                                                                                                                                    |
| Worker   | `backend/src/workers`                        | Nine jobs on timers: payment poller and sweeper, refund resolver, gateway-command sync, webhook retry, outbox dispatcher, hourly reconciliation, balance checkpoint, risk scoring. |
| Gateways | `mockgw`, `backend/src/lib/gatewayClient.js` | A mock gateway with settlement files, and the adapter interface Razorpay plugs into (D80).                                                                                         |
| AI       | `ai`                                         | Fraud score, Ops Copilot (retrieval over these docs), investigator, evidence packs. Advisory.                                                                                      |
| Frontend | `frontend/src`                               | The merchant dashboard. Also built as a public demo with simulated data.                                                                                                           |

## What makes it safe

1. **One transaction per money event.** A payment's new status, its ledger entries and its outbox row are written together (`backend/src/services/paymentStateMachine.js`). A crash between any two steps leaves nothing half-applied: `backend/test/crashPairs.test.js` dies after every write step in capture and refund settlement and checks the books.
2. **The ledger refuses to be wrong.** Every journal entry must balance; the database itself rejects one that does not (a collection validator, D3), and a checker (`npm --prefix backend run check:ledger`) re-proves the invariants.
3. **Status changes only through the state machine.** The legal moves are one table (`docs/state-machine.md`), proved against the code by `backend/test/docsConsistency.test.js`.
4. **Webhooks are verified, stored raw, and applied once.** The signature is checked before anything is written; the event id is unique, so a redelivery does nothing; an event that arrives too early is deferred and retried.
5. **Idempotency-Key on every mutating call.** The same key and body replays the stored answer; the same key with another body is refused; a crashed request's lease expires and one retry takes over.
6. **Tenancy comes from the credential only.** The merchant id is read from the authenticated principal, never from the request, and the actor behind a money or access change is re-checked inside the transaction (D74).
7. **Failure is announced, not guessed.** MongoDB down gives 503 with `Retry-After`; `GET /ready` tells a load balancer; the API and the worker drain on SIGTERM; startup refuses to run with a bad config (D75, D76).

## How a payment travels

```mermaid
sequenceDiagram
  participant M as Merchant
  participant A as API
  participant G as Gateway
  participant W as Worker
  participant DB as MongoDB
  M->>A: POST /orders, POST /orders/:id/payments (Idempotency-Key)
  A->>DB: payment "created" + intent to call the gateway (one transaction)
  A->>G: create payment
  G-->>A: gateway id + checkout URL
  A->>DB: transition created to pending
  G->>A: webhook payment.captured (signed)
  A->>DB: verify, store raw event, then ONE transaction: status captured + 2 ledger entries + outbox row
  W->>DB: claim outbox row (claim token)
  W->>M: signed webhook payment.captured (retried with backoff, then dead-lettered)
  Note over A,W: If the webhook never comes, the poller and the sweeper find the payment and capture it the same way.
```

The money side of each step, with example postings, is in [money-flows.md](money-flows.md).

## Where to read next

- [money-flows.md](money-flows.md): the postings, with numbers.
- [decisions-index.md](decisions-index.md): every decision and why.
- [threat-model.md](threat-model.md): what an attacker can try and what stops them.
- [failure-modes.md](failure-modes.md) and [runbook.md](runbook.md): what breaks and what to do.
- [known-limitations.md](known-limitations.md): what is not solved, honestly.
