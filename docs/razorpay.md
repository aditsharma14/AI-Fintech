# Razorpay test-mode adapter

Setup in one page: [razorpay-setup.md](razorpay-setup.md).

Status: the adapter is wired into the API behind a switch that is **off by default**. **Never run against Razorpay**: no request to Razorpay has ever been made from this project (no keys on this machine, see "Needs owner"). Every test uses fixtures that follow the documented API shapes; none is a recording.

## What exists

- [razorpay.js](../backend/src/lib/razorpay.js): `createRazorpayClient` implements the same `GatewayClient` interface as the mock gateways ([gatewayClient.js](../backend/src/lib/gatewayClient.js)); `verifyRazorpaySignature` and `mapRazorpayEvent` handle inbound webhooks.
- [razorpay.test.js](../backend/test/razorpay.test.js): contract tests against [fixtures](../backend/test/fixtures/razorpay/order_created.json). The fixtures follow Razorpay's documented response shapes and each says so in `_source`; they are **not recordings** from a live account.
- [razorpay-e2e.mjs](../scripts/razorpay-e2e.mjs): the live round trip; skips without keys, refuses a non-`rzp_test_` key, never prints or writes keys, writes a redacted dated report.

## Design

- Our payment id is the order `receipt` (Razorpay allows 40 characters; longer is refused before any request). The Razorpay **order id** is our `gatewayPaymentId`: it exists before the customer pays, and every payment attempt on the order carries it, so webhooks, status checks and refunds resolve to one stable id.
- Outcomes are typed like the mock gateways: a 4xx other than 429 means Razorpay did nothing (`rejected`); 429, 5xx, timeouts, network errors, unparseable bodies and unrecognised statuses are `unknown`, which the existing sweepers and resolvers already handle.
- Status: any captured (or captured-then-refunded) payment on the order is `captured`; failed attempts, authorised-but-not-captured payments and no payments are `pending` because the customer can retry on the same order.
- Refund lookup lists the 100 most recent refunds and matches our receipt. A refund older than that window reads as `not_found`; this is a known limit and the reason a live test must check it.
- Webhooks: `X-Razorpay-Signature` is the hex HMAC-SHA256 of the raw body (no timestamp, unlike our mock format), compared in constant time; two secrets are accepted while rotating. Events map to the shapes the webhook service already processes; events we do not act on map to `null`.

## How it is wired (D80)

- `RAZORPAY_ENABLED=true` turns it on. Without it, `gateway: "razorpay"` is refused with 400 `GATEWAY_DISABLED` and `POST /api/v1/webhooks/razorpay` is a 404.
- Startup refuses a live key (`rzp_live_...`) even when the switch is off, refuses any key id that is not `rzp_test_...`, and refuses the switch being on without `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and `WEBHOOK_SECRET_RAZORPAY`. The message names the setting, never the value. Tests: `backend/test/razorpayWiring.test.js`.
- `createGatewayClient` sends `razorpay` calls to the adapter and everything else to the mock gateways. Create, status, refund and the sweeper's lookup by receipt all go through the same interface, so the existing timeout and "unknown outcome" handling applies.
- `POST /api/v1/webhooks/razorpay` checks `X-Razorpay-Signature` on the raw body, takes the event id from `X-Razorpay-Event-Id`, maps the event, and then uses the same exactly-once pipeline as every other gateway. An event type we do not act on is acknowledged (200, `ignored`) and not stored. The stored body is the mapped event, not Razorpay's original JSON.
- The worker's reconciliation skips razorpay: there is no settlement-file source for it.

## Not covered

- Disputes: Razorpay dispute events are not mapped, so a Razorpay dispute is not booked automatically.
- Settlement reconciliation for Razorpay.
- The mock gateway UI and the frontend do not offer razorpay as a choice.
- Everything that needs the real service: see below.

## Needs owner

- `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` (test mode) in `.env`, to run `node scripts/razorpay-e2e.mjs`.
- `RAZORPAY_TEST_ORDER_ID`: an order paid once in Razorpay Checkout test mode (a server-to-server card payment is not available to ordinary accounts), to exercise capture status and refunds.
- A public URL for the webhook (the deployment, F7/Q7) to receive a real signed event; until then the signature check is covered by tests only.
