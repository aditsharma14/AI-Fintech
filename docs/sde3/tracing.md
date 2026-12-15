# Request correlation with W3C `traceparent` (S11)

One trace id follows a payment from the HTTP request to every later hop, so a single id finds the API log line, the worker log line, the AI service log line and the merchant webhook delivery.

## How it flows

| Hop                        | What happens                                                                                                                                   | Code                                                                                         |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| API request                | A valid `traceparent` header is continued, otherwise a new 32-hex id is made; the id is echoed as `X-Trace-Id` and held in `AsyncLocalStorage` | [`backend/src/lib/trace.js`](../../backend/src/lib/trace.js) (`tracing`, `parseTraceparent`) |
| Stored state               | The payment and each outbox event it creates remember the id (`traceId`)                                                                       | `paymentRepo.js`, `outboxRepo.js`                                                            |
| Risk scorer (worker)       | Re-enters the stored trace before calling the AI service                                                                                       | [`riskScorer.js`](../../backend/src/workers/riskScorer.js)                                   |
| Outbox dispatcher (worker) | Re-enters the stored trace before delivering the merchant webhook                                                                              | [`outboxDispatcher.js`](../../backend/src/workers/outboxDispatcher.js)                       |
| Outbound call              | `traceHeaders()` sends `traceparent: 00-<same trace id>-<new span id>-01`                                                                      | `gatewayClient.js`, `aiClient.js`, dispatcher                                                |
| AI service                 | Continues the trace and echoes `X-Trace-Id`; logs carry it                                                                                     | `ai/app.py`                                                                                  |

A malformed or all-zero header is ignored and a new trace starts (as the W3C spec requires). Background jobs with no request behind them start a fresh trace per run.

## What the tests prove

- [`backend/test/traceCorrelation.test.js`](../../backend/test/traceCorrelation.test.js): a request carrying a `traceparent` produces a payment whose scorer call to the AI service and whose webhook delivery to the merchant carry the **same trace id** with a **new span id each hop**; without a `traceparent` the id returned in `X-Trace-Id` is the one every hop carries; two requests never share a trace. The test fails if the scorer ignores the stored trace (checked by hand).
- [`backend/test/observability.test.js`](../../backend/test/observability.test.js): parsing, the echo header, and that payments and outbox events remember the trace.
- `ai/tests/test_score.py`: the AI service continues an incoming trace and rejects malformed ones.

## Not covered

- The trace is correlation only: no spans are exported to a tracing backend and there is no sampling decision (the flag is always `01`).
- `tracestate` and `baggage` are not propagated.
- A webhook received **from** a gateway starts a new trace; it is not linked to the request that created the payment.
