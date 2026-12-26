# Decision index

Every architecture decision record in [decisions.md](decisions.md), one line each. The test `backend/test/docsConsistency.test.js` fails if this table and the headings there disagree, so it cannot go stale.

| ID  | Decision                                                                                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------------------- |
| D1  | MongoDB replica set, in-memory for tests                                                                                        |
| D2  | Three folders, one backend package                                                                                              |
| D3  | Balance enforced by a Mongo collection validator, not only in JS                                                                |
| D4  | Immutability through a restricted Mongo role                                                                                    |
| D5  | bcryptjs instead of native bcrypt (superseded by D61)                                                                           |
| D6  | Reversals are one-shot and not themselves reversible                                                                            |
| D7  | Compose uses a `dbsetup` one-shot service                                                                                       |
| D8  | Optimistic concurrency instead of SELECT ... FOR UPDATE                                                                         |
| D9  | Self-transition for repeated partial refunds, `captured -> refunded` for a full refund                                          |
| D10 | Gateway failure at payment creation                                                                                             |
| D11 | Gateway client injected into createApp                                                                                          |
| D12 | Fees and the posting set                                                                                                        |
| D13 | Webhook processing: claim-then-apply inside one transaction                                                                     |
| D14 | Early or unknown events are deferred, not dropped                                                                               |
| D15 | Refund reservation                                                                                                              |
| D16 | Outbox delivery semantics                                                                                                       |
| D17 | AI is advisory and fail-open                                                                                                    |
| D18 | Notebooks fall back to a synthetic stand-in                                                                                     |
| D19 | Compose is proven in CI, not locally                                                                                            |
| D20 | Ambiguous gateway outcomes: reject is definite, everything else is unknown                                                      |
| D21 | One active payment per order; late captures become orphan refunds                                                               |
| D22 | Rate limiting in Mongo, fixed windows                                                                                           |
| D23 | SSRF: resolve-then-check at save time and pin the check to the connection                                                       |
| D24 | Security headers and CORS without helmet or cors packages                                                                       |
| D25 | Idempotency lease                                                                                                               |
| D26 | AI scoring runs in the worker, not in the request                                                                               |
| D27 | Dependency audits in CI                                                                                                         |
| D28 | Backend dependency upgrade to clear audit findings                                                                              |
| D29 | Reconciliation: three-way match, exceptions as data                                                                             |
| D30 | Balance snapshots written in the posting transaction                                                                            |
| D31 | Observability without the OpenTelemetry SDK                                                                                     |
| D32 | Benchmark in CI, with the limits stated                                                                                         |
| D33 | Merchant-payment fraud features on synthetic data                                                                               |
| D34 | Balance snapshots become append-only deltas folded by a checkpoint                                                              |
| D35 | Evaluation honesty for the fraud model                                                                                          |
| D36 | Failure proofs, explicit Mongo policy, and what "failover in CI" means here                                                     |
| D37 | Reconciliation covers refunds, chargebacks and partial payouts                                                                  |
| D38 | Failover test forces the disruption instead of hoping for it                                                                    |
| D39 | Playwright and axe-core for the browser e2e                                                                                     |
| D40 | Keep the hand-rolled trace propagation; do not adopt the OpenTelemetry SDK yet                                                  |
| D41 | Alert rules are checked three ways                                                                                              |
| D42 | The vitest "failed to find the current suite" flake: not reproduced, so no fix is claimed                                       |
| D43 | Outbound gateway calls are durable commands                                                                                     |
| D44 | OpenAPI generated from Zod, contract-checked on every test response; ajv as a dev dependency                                    |
| D45 | Serve the model that wins under shift; registry, drift and shadow mode                                                          |
| D46 | LLM layer: fake by default, Ollama locally, no new dependency                                                                   |
| D47 | Ops Copilot: hybrid retrieval over docs/, answers must cite, refusal is a first-class result                                    |
| D48 | Agentic investigation over a bundle, read-only by construction, proposals need a human                                          |
| D49 | Public demo: MSW in the browser, demo code kept out of normal builds, seed checked against the OpenAPI document                 |
| D50 | Design system: CSS variable tokens, two themes, a small kit, contrast tested                                                    |
| D51 | Responsive checks run against the demo build, assertions instead of pixel baselines                                             |
| D52 | Live payment status over SSE from a Mongo change stream                                                                         |
| D53 | Route-level code splitting, bundle budget, Lighthouse CI (F4)                                                                   |
| D54 | Cross-browser e2e journeys and how they get their fixtures (F5)                                                                 |
| D55 | Chargeback evidence packs are drafted from numbered facts and filtered twice (A4)                                               |
| D56 | Browser e2e runs against a healthy gateway; CI runners are pinned (Q0, Q1)                                                      |
| D57 | No `<section aria-labelledby>` around the evidence panel (Q0)                                                                   |
| D58 | Quality gates, and which parts are ratchets (Q2)                                                                                |
| D59 | Key scopes, rotation with an overlap, admin audit log in the same transaction, nonce CSP (Q4)                                   |
| D60 | AI observability and red team (A6, A7)                                                                                          |
| D61 | Native bcrypt, HS256 kept, access tokens revocable per session (P0 review)                                                      |
| D62 | Refresh-token reuse grace window (10 s)                                                                                         |
| D63 | Stryker ignores static mutants; survivors are killed with boundary tests                                                        |
| D64 | Serving retriever and model (A8, Q5)                                                                                            |
| D65 | mypy --strict on ai/ is a gate; `Any` where the data is JSON or numpy (Q2)                                                      |
| D66 | No further refactor pass beyond the lint-enforced limits (Q11)                                                                  |
| D67 | A refused resume token restarts live from "ready", not from "now" (S12)                                                         |
| D68 | Serving model stays llama3.1; qwen2.5 measured and not adopted (R2)                                                             |
| D69 | A capture that arrives after expiry is booked and auto-refunded (quality round, Phase 1)                                        |
| D70 | Copilot refusal threshold raised from 0.3 to 0.35 (quality round, Phase 0)                                                      |
| D71 | Disputes are first-class: opened, won, lost (quality round, Phase 1)                                                            |
| D72 | Fee and GST rounding rule (quality round, Phase 1)                                                                              |
| D73 | Every route carries its policy, proved by walking the router (quality round, Phase 3)                                           |
| D74 | The actor behind a money or access change is re-checked inside its transaction (quality round, Phase 3)                         |
| D75 | Database outages are 503 with Retry-After, with a readiness probe and a request deadline                                        |
| D76 | Startup fails clearly; the API and the worker shut down gracefully                                                              |
| D77 | Backup and restore is a tested drill that must leave the ledger balanced                                                        |
| D78 | Outbox outcomes are written through a claim token                                                                               |
| D79 | Webhook signing secrets are encrypted at rest                                                                                   |
| D80 | Razorpay test mode is wired behind the gateway interface, off by default                                                        |
| D81 | CI and container policy is enforced by a test                                                                                   |
| D82 | Coverage gate covers all of src, with a floor per layer                                                                         |
| D83 | The AI stays advisory, and that is a test                                                                                       |
| D84 | One capture check for every path, and a mismatch is held, not expired                                                           |
| D85 | A refund the gateway processed must match ours in amount and currency                                                           |
| D86 | Every path that changes money state applies the same gateway-fact checks                                                        |
| D87 | Team invitations and password resets are single-use hashed tokens, and mail is printed, not sent                                |
| D88 | Resolving a reconciliation exception needs a note, and the new screens are read from the API, not around it                     |
| D89 | A hold ends with an explicit, audited human outcome, and a held thing leaves every automatic queue                              |
| D90 | Every gateway event against every state has a row, and money the gateway moved is booked or raised                              |
| D91 | A refund the gateway made is booked at its own figures, once per id, or stays in review                                         |
| D92 | One booking per gateway refund id, enforced where refunds settle; what "recorded elsewhere" leaves refundable                   |
| D93 | A "recorded elsewhere" answer holds only while the refund cannot be booked here, and a person books only figures they have read |
