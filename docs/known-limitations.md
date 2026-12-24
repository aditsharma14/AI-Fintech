# Known limitations

What this system does not do, why, what that risks, and what to do about it today. Each entry has the same three parts, and `backend/test/docsConsistency.test.js` fails if one is missing. Nothing here is hidden elsewhere: the [README](../README.md) points to this page.

## The ledger can be edited by a database administrator

**Reason:** Immutability comes from a restricted MongoDB role and a collection validator (D3, D4), not from cryptography. Whoever holds admin credentials can still change a document.
**Risk:** A malicious or careless admin could alter history without the application noticing at that moment.
**Workaround:** The nightly `npm --prefix backend run check:ledger` (`backend/scripts/check-ledger-invariants.js`) re-proves that every entry balances and every balance matches its entries, so tampering is detected, not prevented. Keep admin credentials out of the application's environment.

## Idempotency leases trust the process clock

**Reason:** A crashed request's idempotency key becomes retryable after a lease expires, measured on the API host's clock (`backend/src/repositories/idempotencyRepo.js`).
**Risk:** Large clock skew between hosts could let a retry take over a key early, or keep it blocked longer than intended. Skew is not tested.
**Workaround:** Run hosts with NTP. The lease is 60 seconds, so only skew of that order matters; see `docs/failure-modes.md`.

## Webhooks are at-least-once and unordered

**Reason:** Gateways, and this system toward merchants, retry until acknowledged; that is the only way not to lose events.
**Risk:** A merchant can receive the same event twice, or two events out of order.
**Workaround:** Merchants must de-duplicate by event id (the `x-aegis-event-id` header) and treat each event as a hint to fetch current state. Our own handling is exactly-once in effect (`backend/test/crashPairs.test.js`).

## A stuck "received" gateway webhook is not retried by us, and nothing alerts on its age

**Reason:** Inbound events are retried by the gateway redelivering them; our worker retries only events we deferred (`retryDueEvents` in `backend/src/services/webhookService.js`). The poison-webhook drill (`docs/postmortems/2026-12-drills-phase-4.md`) found this gap.
**Risk:** An event that crashed mid-processing and is never redelivered stays unprocessed until the payment poller finds the payment.
**Workaround:** The payment poller and sweeper reach the same end state from the gateway's own records. Watch `docs/runbooks/WebhookLatencyFastBurn.md` and count events in `received` older than a few minutes by hand.

## Only the outbox uses a claim token; other workers rely on state checks

**Reason:** D78 fenced the outbox dispatcher, where a stalled worker could overwrite a newer outcome. The refund resolver, the payment sweeper and the gateway-command sync were left on conditional updates (`backend/src/workers/refundResolver.js`, `backend/src/workers/paymentSweeper.js`, `backend/src/workers/gatewayCommandReconciler.js`).
**Risk:** A worker that stalls past its lease and then wakes up repeats a call the gateway already deduplicates by our reference; the state checks stop a wrong write, but there is no explicit fence.
**Workaround:** Run one worker replica (the default). The gateway calls are idempotent by reference, so a repeat is harmless.

## Not every writing route re-checks its actor inside the transaction

**Reason:** D74 re-checks the credential inside the transaction for refunds and access changes (`backend/src/services/actorGuard.js`). Order and payment creation, reconciliation resolve and investigation decision still rely on the check made at the start of the request.
**Risk:** A credential revoked during the few milliseconds of such a request can still complete that one action.
**Workaround:** Revocation is immediate for every later request. These actions move no money by themselves (a payment waits for the gateway; resolve and decide are bookkeeping).

## Path parameters are checked by the handlers, not by a schema

**Reason:** Bodies and queries are validated by strict schemas; ids in the path are checked where they are used.
**Risk:** A future route could forget the check. Today an invalid id is a 4xx, never a 5xx (Schemathesis finds none).
**Workaround:** `backend/test/routeInjection.test.js` and the route-policy walker fail a route whose input is not covered.

## Reconciliation is proved against a mock settlement format only

**Reason:** No real gateway format is available without real accounts. The mock gateway builds files with payments, refund lines and chargeback lines (`backend/mockgw/settlement.js`).
**Risk:** A real gateway's file may differ in shape, timing, or rounding.
**Workaround:** The reader is one small adapter to rewrite; the rules and the postings stay. Razorpay has no settlement or dispute adapter yet (`docs/razorpay.md`).

## The Razorpay adapter has never been run against Razorpay

**Reason:** No Razorpay account or key exists for this project, and the project must not use real money (D80).
**Risk:** Real responses may differ from the documented shapes the fixtures follow.
**Workaround:** Everything is marked "never run against Razorpay". The adapter is off by default and refuses live keys at startup. The steps to try it with a test key are in `docs/OWNER-TASKS.md`.

## The fraud model is trained on synthetic data

**Reason:** No real merchant payments are available. The model learns rules from our own generator (`ai/fraud/merchant.py`).
**Risk:** Its metrics prove it recovers the generator's rules, not that it catches real fraud. On an attack it never saw, it catches a small share (`ai/README.md`).
**Workaround:** Scoring is advisory and runs off the request path: it can never block a payment, move money or change a status (`backend/test/aiSafety.test.js`). Every place that shows a fraud number says "synthetic".

## Payments are not routed by gateway health, and payouts are simulated

**Reason:** The merchant picks the gateway; settlement uses a mock file instead of a bank.
**Risk:** A failing gateway needs a human to switch.
**Workaround:** Watch `docs/slo.md` alerts and create payments on another gateway.

## Webhook signing secrets are encrypted with one key held in the environment

**Reason:** The secret must be readable to sign outbound webhooks, so it is encrypted (AES-256-GCM) rather than hashed (D79, `backend/src/lib/secretBox.js`).
**Risk:** Whoever has both the database and the environment key can read the secrets. There is no key-management service.
**Workaround:** Rotate with `backend/scripts/reencrypt-secrets.js`, following `docs/runbooks/SecretsRotation.md`; keep the key only in the host's secret store.

## Backups are logical dumps, not point-in-time

**Reason:** A free-tier setup has no continuous backup. `backend/scripts/backup.js` exports every collection, and a restore refuses a non-empty database and rejects documents the validator forbids (D77).
**Risk:** Data written after the last dump is lost in a disaster; a restore needs an empty database.
**Workaround:** Dump on a schedule you can accept losing, and run the drill in `docs/runbooks/BackupRestore.md`, which proves the restored ledger balances.

## Frontend response types are loose

**Reason:** The frontend is type-checked strictly (JSDoc, `tsconfig.frontend.json`), but API response objects inside page callbacks are typed as records, not generated from the OpenAPI document.
**Risk:** A renamed response field would not be caught by the type checker; the page and e2e tests catch it instead.
**Workaround:** `backend/test/openapi.test.js` pins the documented shapes, and the browser journeys run against the real stack.

## Visual baselines are Linux-only and come from the demo build

**Reason:** Pixels depend on fonts and the operating system, so baselines are generated in a pinned Linux image (`e2e/run-visual.sh`) from the demo build, which uses simulated data.
**Risk:** A visual change that only appears with live data, or on another OS, is not caught by this check.
**Workaround:** The e2e journeys and the axe check run against the live stack; regenerate baselines only on purpose, with the same script.

## Reconciliation files carry no currency

- **Reason:** the settlement file format (`SettlementRow`) has amounts but no currency column.
- **Risk:** a settlement in another currency would be compared by amount only.
- **Workaround:** every capture, refund and dispute is already currency-checked when it arrives (`docs/money-state-paths.md`); reconcile one gateway account per currency.

## Mail is printed to the API log, not sent

- **Reason:** there is no mail provider (it needs an account; see `docs/OWNER-TASKS.md`). Invitation and password-reset messages go through the console mailer.
- **Risk:** anyone who can read the API log can read a live invitation or reset link. Production refuses to start with it unless `DEMO_CONSOLE_MAIL=true`, so it cannot happen by accident, but there is then no way to send mail at all. In the public demo the forgot-password page shows the link itself; that is demo-only.
- **Workaround:** read the link from `docker compose logs api`. Do not run this configuration with real users until a provider is wired to the outbox mailer.

## Forgot password may differ in timing between known and unknown addresses

- **Reason:** the answer body is identical, but the known-address path writes a reset record and queues mail; the unknown path does not. Response time has not been measured or equalised.
- **Risk:** a patient attacker with precise timing might learn which addresses have accounts.
- **Workaround:** the endpoint is rate limited per IP. Not mitigated beyond that.

## A role change or removal signs the person out

- **Reason:** sessions are ended so that a stale role cannot be used (D87). There is no in-place refresh of the role.
- **Risk:** a person mid-task is sent to the sign-in page.
- **Workaround:** none needed; sign in again.

## Team management is small

- **Reason:** invitations are for developer or viewer only; an owner cannot be invited, only promoted. There is no resend (invite again to replace), no email verification and no way to change an account's email.
- **Risk:** a mistyped address means a link nobody can use until it expires or is revoked.
- **Workaround:** revoke the invitation and send a new one.

## Disputes are read-only in the product

- **Reason:** disputes arrive from the gateway and close from the gateway. There is no screen or endpoint to accept, contest or attach evidence.
- **Risk:** a merchant must use the gateway dashboard to answer a dispute.
- **Workaround:** the page shows what is held and what is still refundable; the evidence pack can be drafted from the payment.

## A gateway event for a payment we cannot find has no owner

- **Reason:** an event whose payment is unknown has no merchant, so no merchant can see an exception for it. After 10 attempts it ends as a `dead` row in `webhook_events`. A dead event for a known merchant does open an exception (`docs/held-states.md`).
- **Risk:** an event for a payment that never reached our database is only visible to an operator reading the collection or the dead-event metric.
- **Workaround:** none in the product; this needs an operator screen, which is not built.

## A fee the gateway keeps on a payment refunded outside the system is not booked

**Reason:** When a person closes a held capture as "the customer was refunded at the gateway" and a correct capture later arrives, the books show nothing for that payment (decision A, owner-approved: `docs/OWNER-TASKS.md`). The money's trail is the `capture_after_manual_refund` exception and its note.
**Risk:** If the gateway keeps a fee on that payment, our ledger does not carry it, and the settlement file will raise `missing_in_ledger` for it. That exception is real, not a bug in the file.
**Workaround:** Resolve that `missing_in_ledger` exception with a note naming the payment and the exception that explains it.

## A "failed" event on a payment we already captured only changes the log

**Reason:** `payment.failed` moves no money at the gateway, so for a captured, partly refunded or refunded payment it is answered `already_applied` and nothing else happens (`docs/gateway-event-matrix.md`).
**Risk:** If the gateway really did fail a charge we booked as captured, our books are ahead of the gateway until the settlement file shows the difference.
**Workaround:** The settlement reconciliation (`missing_in_settlement`) is what catches it.
