# AEGIS Lite design

Every claim below links to the code that implements it and the test that proves it. `scripts/check-doc-links.mjs` runs in CI and fails if a link points at a missing file. Judgment calls and their trade-offs are in [decisions.md](decisions.md).

## 1. Money is an append-only double-entry ledger

- Each business event posts one balanced journal entry; the sum of debits equals the sum of credits per entry. Code: [ledgerService.js](../backend/src/services/ledgerService.js), invariants in [ledgerInvariants.js](../backend/src/services/ledgerInvariants.js). Tests: [ledger.test.js](../backend/test/ledger.test.js), randomised in [ledger.property.test.js](../backend/test/ledger.property.test.js).
- Entries are immutable: update and delete are refused by the model layer. Test: [ledger.immutability.test.js](../backend/test/ledger.immutability.test.js).
- Amounts are integer paise, never floats. Code: [money.js](../backend/src/lib/money.js).
- Concurrent postings to one account cannot break balances. Test: [postingContention.test.js](../backend/test/postingContention.test.js). Chart of accounts and postings: [ledger-postings.md](ledger-postings.md).

## 2. Payments follow an explicit state machine

- Only listed transitions are legal, each applied with an optimistic guard. Code: [paymentStateMachine.js](../backend/src/services/paymentStateMachine.js). Tests: [paymentStateMachine.test.js](../backend/test/paymentStateMachine.test.js). Diagram: [state-machine.md](state-machine.md).
- A payment is created, polled and swept so that a lost webhook or a crash cannot leave it stuck. Code: [paymentPoller.js](../backend/src/workers/paymentPoller.js), [paymentSweeper.js](../backend/src/workers/paymentSweeper.js). Tests: [poller.test.js](../backend/test/poller.test.js), [captureCrash.test.js](../backend/test/captureCrash.test.js).

## 3. Writes are idempotent and outbound calls are durable

- A repeated request with the same `Idempotency-Key` replays the first response; a different body under the same key is rejected. Code: [idempotency.js](../backend/src/middleware/idempotency.js). Test: [idempotency.test.js](../backend/test/idempotency.test.js).
- Outbound gateway calls are written as durable commands first and resolved after a crash. Code: [gatewayCommands.js](../backend/src/services/gatewayCommands.js), [gatewayCommandReconciler.js](../backend/src/workers/gatewayCommandReconciler.js). Test: [gatewayCommands.test.js](../backend/test/gatewayCommands.test.js).
- Merchant webhooks go through a transactional outbox with retry and a dead state. Code: [outboxDispatcher.js](../backend/src/workers/outboxDispatcher.js). Test: [outbox.test.js](../backend/test/outbox.test.js).
- Refunds reserve the amount before the gateway call, so two refunds cannot exceed the payment. Code: [refundService.js](../backend/src/services/refundService.js). Test: [refunds.test.js](../backend/test/refunds.test.js).

## 4. Inbound webhooks are verified and deduplicated

- HMAC-signed with a timestamp window; two secrets are accepted during rotation. Code: [webhookSignature.js](../backend/src/lib/webhookSignature.js), [webhookService.js](../backend/src/services/webhookService.js). Tests: [webhookSignature.test.js](../backend/test/webhookSignature.test.js), [webhookSecretRotation.test.js](../backend/test/webhookSecretRotation.test.js), [webhooks.test.js](../backend/test/webhooks.test.js).

## 5. Security boundaries

- Merchant webhook URLs cannot reach private networks (SSRF). Code: [ssrf.js](../backend/src/lib/ssrf.js). Tests: [ssrf.test.js](../backend/test/ssrf.test.js), [webhookEndpointSsrf.test.js](../backend/test/webhookEndpointSsrf.test.js).
- API keys have scopes, expiry and rotation with overlap; every admin action writes an audit entry in the same transaction. Code: [apiKeyService.js](../backend/src/services/apiKeyService.js), [auditService.js](../backend/src/services/auditService.js). Test: [adminSecurity.test.js](../backend/test/adminSecurity.test.js).
- Rate limiting and a nonce-based CSP. Code: [rateLimit.js](../backend/src/middleware/rateLimit.js), [csp.js](../backend/src/lib/csp.js). Tests: [rateLimit.test.js](../backend/test/rateLimit.test.js), [openapi.test.js](../backend/test/openapi.test.js). Threats: [threat-model.md](threat-model.md).

## 6. Reconciliation finds what the happy path missed

- Settlement files are matched to payments and refunds; differences become exceptions. Code: [reconciliationService.js](../backend/src/services/reconciliationService.js), [settlementService.js](../backend/src/services/settlementService.js). Tests: [reconciliation.test.js](../backend/test/reconciliation.test.js), [settlementFile.test.js](../backend/test/settlementFile.test.js).

## 7. The AI layer advises; deterministic code decides

- Model output is schema-validated, retried and traced per call. Code: [client.py](../ai/llm/client.py), [observability.py](../ai/llm/observability.py). Tests: [test_llm.py](../ai/tests/test_llm.py), [test_llm_observability.py](../ai/tests/test_llm_observability.py).
- The investigation agent has read-only tools, an allow-list, a step budget, and its evidence and proposal targets are checked against what it observed. Code: [loop.py](../ai/agent/loop.py), [tools.py](../ai/agent/tools.py). Tests: [test_agent.py](../ai/tests/test_agent.py).
- Copilot answers and evidence-pack claims must cite retrieved or numbered facts, and numbers must appear in the cited facts. Code: [copilot.py](../ai/rag/copilot.py), [pack.py](../ai/evidence/pack.py). Tests: [test_rag.py](../ai/tests/test_rag.py), [test_evidence.py](../ai/tests/test_evidence.py).
- Untrusted text cannot close prompt tags, and a compromised model cannot widen what the guards allow. Code: [sanitize.py](../ai/llm/sanitize.py). Test: [test_redteam.py](../ai/tests/test_redteam.py) (D60 in [decisions.md](decisions.md)).
- The backend calls the AI service with a timeout and degrades when it is down. Code: [aiClient.js](../backend/src/lib/aiClient.js). Test: [ai.test.js](../backend/test/ai.test.js).

## 8. Operations

- Metrics, alert rules and traces: [metricsService.js](../backend/src/services/metricsService.js), [observability.test.js](../backend/test/observability.test.js), [alertRules.test.js](../backend/test/alertRules.test.js). Runbook: [runbook.md](runbook.md). Failure modes: [failure-modes.md](failure-modes.md). Capacity: [scaling.md](scaling.md).
- Several workers can run at once without double-processing. Test: [multiWorker.test.js](../backend/test/multiWorker.test.js).
