# What each AI call sends

The AI service is advisory. It never holds money, never changes a payment status and never sees another merchant's data. This page lists exactly what leaves the API for each AI call. `backend/test/aiSafety.test.js` pins the field lists and checks that no email, merchant id, token, IP address, device id, card token or password is ever sent, so this page cannot drift from the code without a test failing.

All calls go to `AI_URL` with the shared internal token in `x-internal-token` and a trace id header. A reply that does not match its schema, an error, a timeout or a down service all become "no answer" (a 503 for the Copilot, investigations and evidence packs; a neutral `review` score for scoring).

## Risk score (`POST /score`), sent by the worker after a payment exists

Ten fields, all numbers, booleans or short codes: `amount` (paise), `currency`, `gateway`, `hourOfDay`, `attemptsLastHour`, `merchantVelocity1h`, `tokenVelocity1h`, `ipVelocity1h`, `newDevice`, `amountToMedianRatio`. The velocity and device values are counts computed from salted hashes of the customer's IP, device id and card token; the hashes and the raw values are not sent. The model is trained on synthetic data.

## Ops Copilot (`POST /copilot/ask`)

One field: `question`, the text the operator typed. The assistant answers from this repository's `docs/` folder only. Do not type customer data into it.

## Investigation (`POST /investigate`) and evidence pack (`POST /evidence-pack`)

One `bundle` for one payment of the calling merchant (the evidence pack also sends `reason`). The bundle holds: the subject, the payment (id, status, amount, refunded and pending amounts, gateway, gateway payment id, age, status history), its refunds (id, status, amount, age), ledger entry ids and idempotency keys, webhook events (id, type, status, note, attempts, age), merchant webhook deliveries (id, type, status, attempts), reconciliation exceptions and gateway commands for those references. It never contains raw webhook bodies, the merchant's email or name, any token or secret, or the hashed risk context. Every query is filtered by the merchant from the login, not from the request.

## What the API does with the answer

- Scores are validated; anything unexpected becomes the neutral `review` result. A `block` score is stored on the payment as advice and changes nothing.
- Copilot sentences and evidence claims are kept only if every id they cite was in what we sent or retrieved. Record ids (24 hex characters) written into the AI's free text that were not in the bundle are replaced by `[unknown id]`, so a hostile model cannot point a person at another merchant's record.
- An investigation proposal is one of five non-executing actions (`none`, `wait_and_recheck`, `escalate_to_gateway`, `retry_outbox_delivery`, `review_recon_exception`) and a person's approval records the decision and runs nothing. No AI answer can create a refund, a ledger entry or a status change.

## What is proven and what is not

Proven by `aiSafety.test.js`: for an AI that is down, answers 500, answers non-JSON, answers the wrong shape, or answers hostile (a `block` score, citations and targets belonging to another merchant, ids in its text), the merchant's payments, refunds, ledger entries and balances are identical afterwards, the other merchant's are too, the ledger invariants hold and no foreign id appears in any response.

Not proven: what a real language model does with a real prompt (the tests stand in for the service); the measured quality numbers are in `ai/README.md` and rest on synthetic data or a small hand-labelled question set.
