# RFC-002: Multi-Gateway Routing With Health-Based Failover and Cost/Success-Rate Routing

- **Status**: Proposed
- **Date**: 2026-12-12
- **Context**: `backend/src/lib/gateways.js` currently defines a static list (`swiftpay`, `flakypay`, `upislow`) where the caller explicitly picks `gateway` on `POST /api/v1/orders/:id/payments`. As shown in `docs/scaling.md` and `mockgw/personalities.js`, gateways fail, hang (`GATEWAY_TIMEOUT_MS = 5000`), and differ in success rate and fee structure.

## Problem

1. **No automatic failover**: If `flakypay` starts returning 5xx or timing out, callers continue hitting it until a client changes their payload.
2. **No circuit breaker / bulkhead**: `backend/src/lib/gatewayClient.js` holds Node HTTP sockets up to `5000 ms` per stalled gateway (`docs/scaling.md` §4), risking connection-pool exhaustion under a partial gateway outage.
3. **Static fee/success blind spot**: Every capture currently books an identical hardcoded 2% fee + 18% GST (`D12`), ignoring per-gateway pricing and real-time conversion differences.

## Goals / Non-Goals

- **Goals**:
  - Allow merchants to specify `gateway: 'auto'` (or omit it) to route by live gateway health + weighted `(success_rate, fee_bps)`.
  - Preserve explicit `gateway: 'swiftpay' | ...` overrides for deterministic testing and merchant preference.
  - Isolate degraded gateways via per-gateway circuit breakers and concurrency bulkheads so one brownout does not stall healthy gateways.
  - Keep **idempotency** and **payment creation** deterministic once a payment attempt is persisted (`payment.gateway` is immutable after `Payment.create`).
- **Non-Goals**:
  - Mid-flight silent retry onto a _second_ gateway after an `unknown` timeout on the first gateway (that risks double-charging a customer whose first attempt succeeded at Gateway A!). Failover happens **between** new payment attempts or on definite pre-dispatch breaker-open state.

## Options Considered (With Numbers)

| Option                                                        | Failover Detection Time                  | Brownout Protection                                              | Extra DB / Infra                  | Expected Conversion Gain                       | Complexity |
| ------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------- | --------------------------------- | ---------------------------------------------- | ---------- |
| **A. Static round-robin + retry**                             | None (hits dead GW repeatedly)           | None (5s timeout per req)                                        | None                              | 0% (worse during outages)                      | Low        |
| **B. In-process sliding-window circuit breaker + EWMA score** | ~10–15 s (20-req window, >30% err opens) | Bulkhead cap (e.g. 50 inflight/GW) + fast-fail (<1 ms when open) | None (uses existing API replicas) | +3–8% during brownouts; ~20–40 bps fee savings | Medium     |
| **C. Centralized Redis health aggregator + ML bandit**        | ~2–5 s across replicas                   | Global bulkhead + shared breaker state                           | Redis cluster (~$100/mo)          | +4–9% (marginal over B at 3 replicas)          | High       |

### Quantified Trade-Offs

- **Why Option B over A**: Without a circuit breaker, a 5s gateway hang at `182 req/s` accumulates `~910` open outbound requests in 5 seconds, starving healthy gateways (`swiftpay`) of sockets and event-loop timers. A per-gateway bulkhead (`maxInflight = 64`) + breaker (`open` for `30 s` when error/timeout rate > `30%` over >= `20` calls in `60 s`) caps hung requests at `64` and fails over new `auto` payments to healthy gateways in `< 1 ms`.
- **Why Option B over C**: With 3–10 API replicas, each replica sees sufficient traffic (`> 20 req/min`) to detect a degraded gateway locally within 15s, avoiding a new Redis SPOF on the payment hot path. If replicas scale past 20, health snapshots can optionally publish to Redis/Mongo every 5s.
- **Safety invariant (D20 preserved)**: If Gateway A already received `createPayment` and returned `unknown` (timeout), we **never** automatically fall over that same `paymentId` to Gateway B; `payment` stays `created` for `paymentSweeper` to reconcile with Gateway A. Circuit breaker failover applies **only before** dispatching a new payment (`breaker.isOpen(gw)`) or when a customer creates a retry payment on an order whose previous attempt reached terminal `failed`.

## Decision

Implement **Option B** as a pure `GatewayRouter` module wrapping `GatewayClient`:

1. **Per-gateway health state** (`closed` → `open` → `half-open`):
   - Window: last 60s rolling counters (`ok`, `rejected_4xx`, `unknown_5xx_timeout`). Only `unknown_5xx_timeout` trips the breaker (customer-caused 4xx does not punish gateway health).
   - Trip rule: `total >= 20 && unknownRate > 0.30` → `open` for `30 s`; `half-open` allows 2 probe requests.
2. **Scoring function for `gateway: 'auto'`**:
   - Filter to eligible healthy gateways (`state !== 'open'`, currency/method supported).
   - Score = `w_sr * ewmaSuccessRate - w_cost * (feeBps / 10000) - w_lat * (p95Ms / 5000)` with 5% epsilon-greedy exploration on healthy non-primary gateways so `half-open`/recovered gateways regain accurate EWMA metrics.
3. **Bulkhead**: `maxInflightPerGateway = 64` (configurable); overflow throws `GatewayError('rejected')` before network I/O so caller/router picks the next candidate immediately.
4. **Persistence**: Record `routingReason` (e.g. `auto:score`, `auto:failover_from_flakypay`, `explicit`) on `Payment` for auditability and reconciliation.

## Rollout

1. **Shadow mode (Week 1)**: Compute `GatewayRouter.choose()` on every payment and log what it _would_ pick vs merchant-supplied `gateway`; verify zero impact on latency (`< 0.2 ms` CPU).
2. **Opt-in (`gateway: 'auto'`, Week 2)**: Enable `auto` in Zod schema (`POST /orders/:id/payments`) for internal test merchants, then opt-in beta merchants.
3. **Default `auto` (Week 3)**: Make `gateway` optional (default `'auto'`); explicit gateway names remain supported.

## Rollback

- Set `GATEWAY_ROUTING_MODE=explicit_default` (falls back to `swiftpay` when omitted, bypassing breaker/router scoring). Because `payment.gateway` is stored on each `Payment` document at creation time, in-flight webhooks, poller, sweeper, and refunds continue targeting the exact gateway stored on the payment — **zero in-flight state break on rollback**.

## Migration

- Additive schema change on `payments`: optional `routingReason: String` field (no backfill needed; see RFC-003).
- Update `feeModel` lookup by `(gateway, currency)` instead of hardcoded 2% when per-gateway pricing is activated, preserving existing entries untouched (ledger is immutable).

## Risks & Mitigations

- **Flapping breaker**: Mitigated by requiring `minSamples = 20` and exponential cooldown (`30 s` → `60 s` → `120 s` cap) if `half-open` probe fails.
- **All gateways open simultaneously**: Fail-open policy on the highest-EWMA gateway for 1 probe/sec ("panic fallback") rather than rejecting 100% of traffic when local network has a brief blip.
- **Skewed ledger fees**: Keep `feeBps` stamped on `Payment` at creation/capture so settlement reconciliation uses the exact rate active at transaction time.

## How We'd Know It Worked

- Game-day Scenario 2 (`flakypay` 503/blackhole): `auto` payment creation success stays `> 99%` after the first 20 failures trip the breaker, with `p99 < 300 ms` instead of `5000 ms`.
- Zero double-captures across gateways (`Payment` partial unique index `{ orderId: 1 }` stays unviolated).
- Prometheus exports `aegis_gateway_circuit_state{gateway}` and `aegis_gateway_routing_selections_total{gateway,reason}`.
