# Threat model (STRIDE)

Scope: the five attacker-reachable paths of AEGIS Lite. Each mitigation points at code and the test that proves it. Section "Accepted risks" lists what is deliberately not defended.

## 1. Gateway webhook (`POST /api/v1/webhooks/:gateway`)

| STRIDE          | Threat                                   | Mitigation                                                                      | Code / test                                                                                 |
| --------------- | ---------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Spoofing        | Forged event marks an order paid         | HMAC-SHA256 over the raw body, constant-time compare, 5-minute timestamp window | `src/lib/webhookSignature.js`; webhookSignature.test.js, webhooks > signature and timestamp |
| Tampering       | Body altered after signing; wrong amount | Signature covers body; amount mismatch is an anomaly, never applied             | webhooks > a body tampered after signing is 401; a capture with the wrong amount…           |
| Repudiation     | "we never got that event"                | Every event stored by id with status and attempts                               | webhooks.test.js (deferred events)                                                          |
| Info disclosure | Error bodies leak internals              | Uniform error envelope                                                          | security > malformed JSON is a 400 in the envelope                                          |
| DoS             | Flood or giant body                      | Per-gateway Mongo rate limit independent of signature; body limit               | rateLimit > webhooks; security > a webhook body over its limit is 413                       |
| EoP / replay    | Replay a valid event                     | Event-id dedupe: 5 sequential and 5 parallel copies have one effect             | webhooks > the same event delivered 5 times…                                                |

## 2. Auth (register, login, refresh)

| STRIDE          | Threat                      | Mitigation                                                                                                             | Code / test                                                  |
| --------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Spoofing        | Credential stuffing         | Per (email, IP) and per-IP limits, exact under concurrency; bcrypt; `X-Forwarded-For` honoured only with `TRUST_PROXY` | rateLimit.test.js (login)                                    |
| Tampering       | Stolen refresh token reused | Rotation with reuse detection                                                                                          | auth > rotates the refresh token and detects reuse           |
| Info disclosure | DB leak exposes passwords   | bcrypt hash only                                                                                                       | auth > stores a bcrypt hash, never the password              |
| Info disclosure | XSS reads refresh token     | httpOnly cookie                                                                                                        | auth > registers a merchant… sets an httpOnly refresh cookie |
| Repudiation     | Session abuse               | Logout revokes the refresh token                                                                                       | auth > logout revokes the refresh token                      |

## 3. API keys and tenancy

| STRIDE          | Threat                                          | Mitigation                                                            | Code / test                                                                           |
| --------------- | ----------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Spoofing        | Guessing keys                                   | Secret shown once, only hash stored                                   | auth > shows the key secret once and stores only a hash                               |
| EoP             | Key or viewer manages keys; cross-tenant access | Role checks; every repository query takes `merchantId` from the token | auth > API keys cannot manage keys; a viewer gets 403…; another merchant's key is 404 |
| Tampering       | Body `merchantId` override                      | Ignored                                                               | auth > a body merchantId cannot override the token merchant                           |
| Repudiation     | Retried payment/refund requests                 | Merchant-scoped Idempotency-Key                                       | idempotency > …the key is merchant-scoped                                             |
| Info disclosure | Raw card/IP stored                              | Only per-merchant salted hashes of risk context                       | riskFeatures > stores only salted hashes…                                             |

## 4. Merchant webhook endpoints (outbound, SSRF surface)

| STRIDE                      | Threat                                                          | Mitigation                                                                                                                     | Code / test                                                  |
| --------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| Tampering / Info disclosure | Merchant points endpoint at internal services or cloud metadata | https-only, resolve then check every address, connection pinned to the checked address (defeats DNS rebinding and IP literals) | `src/lib/ssrf.js`; ssrf.test.js; webhookEndpointSsrf.test.js |
| Spoofing                    | Receiver cannot trust events                                    | Signed deliveries, secret shown once                                                                                           | outbox > delivers a signed event…; shows the secret once     |
| DoS                         | Dead endpoint stalls dispatcher                                 | Backoff, dead letters, no overlap                                                                                              | outbox.test.js                                               |
| Info disclosure             | Secret leak                                                     | Only prefix shown after creation                                                                                               | outbox > shows the secret once, then only its prefix         |

## 5. Admin / operational surface (ledger, reconciliation, metrics, DB)

| STRIDE                | Threat                         | Mitigation                                                                                             | Code / test                                                                         |
| --------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Tampering             | Edit or delete journal entries | DB role without update/delete on `journal_entries`; `$jsonSchema` validator rejects unbalanced entries | ledger.immutability.test.js; smoke.mjs against the restricted user in CI            |
| Tampering             | Silent balance drift           | Snapshots checked against the journal                                                                  | balanceSnapshots > drift detection and repair                                       |
| Info disclosure       | `/metrics` scraped by anyone   | Bearer `METRICS_TOKEN` when set                                                                        | observability > requires the bearer token when METRICS_TOKEN is set                 |
| Info disclosure / EoP | Browser attacks                | Security headers, CORS allow-list, default none                                                        | security.test.js                                                                    |
| Repudiation           | Who changed a payment          | Append-only `history` on payments, trace ids on payments and outbox                                    | observability > payments and outbox events remember the trace…; state-machine tests |
| Supply chain          | Vulnerable dependencies        | `npm audit` and `pip-audit` in CI (D27)                                                                | `.github/workflows/ci.yml` node and ai jobs                                         |
| Fraud model abuse     | Adversary games advisory score | Score never blocks or approves a payment                                                               | ai > a "block" decision does NOT block the payment                                  |

## Controls added in the quality round (D73 to D83)

| Threat                                                        | Control                                                                                            | Proof                                                                       |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| A route ships without auth, permission, limit or validation   | Every route carries a policy tag; a test walks the whole router (D73)                              | `backend/test/routePolicy.test.js`                                          |
| Operator objects in a JSON body (`{"$ne": null}`)             | Strict schemas reject unknown and non-scalar fields with 400                                       | `backend/test/routeInjection.test.js`                                       |
| One merchant reads or changes another's data                  | Tenant comes only from the credential; every read and write is filtered by it                      | `backend/test/crossTenant.test.js`, `backend/test/permissionMatrix.test.js` |
| A revoked key or demoted user finishes a money change         | The actor is re-read inside the transaction (D74)                                                  | `backend/test/actorRecheck.test.js`                                         |
| A stalled worker overwrites a newer outcome                   | The outbox outcome is written through a claim token (D78)                                          | `backend/test/outboxLease.test.js`                                          |
| Webhook signing secrets leak from the database                | AES-256-GCM at rest, key in the environment, rotation with overlap (D79)                           | `backend/test/secretsAtRest.test.js`                                        |
| Secrets or passwords written to logs                          | A child process logs real traffic and the output is searched for every secret                      | `backend/test/noSecretsInLogs.test.js`                                      |
| A secret returned once is replayed from the idempotency store | Responses carrying a secret are never stored; the replay is refused                                | `backend/test/idempotencySecrets.test.js`                                   |
| A database outage looks like a wrong answer                   | 503 with `Retry-After`, a readiness probe, a request deadline (D75)                                | `backend/test/unavailable.test.js`, `backend/test/databaseGone.test.js`     |
| A live payment key is configured by mistake                   | Startup refuses non-test Razorpay keys, always (D80)                                               | `backend/test/razorpayWiring.test.js`                                       |
| A malicious or broken AI moves money or leaks a tenant        | The AI client is advisory; every output is re-validated and foreign ids are scrubbed (D83)         | `backend/test/aiSafety.test.js`                                             |
| A compromised CI action or a vulnerable image                 | Actions pinned by SHA, scoped permissions, CodeQL, image scan, non-root read-only containers (D81) | `backend/test/workflowPolicy.test.js`, `.github/workflows/image-scan.yml`   |
| Two validators disagree and a client input becomes a 5xx      | Schemathesis fuzzes every documented operation with a real login; no 5xx allowed                   | `.github/workflows/ci.yml` (docker job); the first run found one (copilot)  |

## Accepted risks (not mitigated)

- **No MFA, no password reset, no email verification.** A phished password is a full merchant compromise.
- **Gateway webhook secrets are shared symmetric keys** held by the API process and the mock gateway; compromise of the API host compromises them. Rotation with an overlap window is implemented and tested (`backend/test/webhookSecretRotation.test.js`), but it is a manual procedure.
- **Rate limits are per fixed window in Mongo**, so bursts of up to 2x the limit across a window boundary are possible. Limits keyed on IP can be bypassed by botnets and can hit users behind shared NAT.
- **`TRUST_PROXY=1` in compose** trusts one proxy hop; a deployment with a different topology must change it, or IP limits are spoofable. Only the nginx path is tested (smoke), and the unproxied spoofing case in rateLimit.test.js.
- **Risk hashes have no secret pepper**: a DB leak plus a guess over the small IPv4 space can recover IPs (D33).
- **Dev-only secrets in compose and the Prometheus scrape token** are public; they must be replaced in any real deployment.
- **SSRF** is blocked for private ranges the code lists; `ALLOW_PRIVATE_WEBHOOK_URLS` defaults to `true` outside production (so compose and dev can use local receivers) and to `false` in production unless set explicitly; with `true` the protection is off (`src/config.js`). The default-in-production switch itself is untested.
- **No DoS defence beyond rate limits and body limits**; there is no WAF or per-merchant quota.
- **Authorization is by role and tenant at the route layer**; there is no audit log of admin reads.
- **The mock gateway and settlement files are our own simulation**; real gateway behaviour (signature schemes, settlement formats) is untested.
