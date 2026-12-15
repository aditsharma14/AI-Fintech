# Razorpay test-mode adapter

Status: adapter and contract tests are built; it is **not wired into the API**, and no live call has been made (no keys on this machine, see "Needs owner").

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

## Wiring it in (not done)

1. Add `razorpay` to `GATEWAYS` in [gateways.js](../backend/src/lib/gateways.js) (validation, OpenAPI enum, mock gateways list).
2. Build a router client: `razorpay` goes to `createRazorpayClient`, everything else to the existing mock client.
3. Add a webhook route that verifies with `verifyRazorpaySignature`, maps with `mapRazorpayEvent` and stores through the existing webhook service.
4. Config: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `WEBHOOK_SECRET_RAZORPAY` (secrets only from the environment).

## Needs owner

- `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` (test mode) in `.env`, to run `node scripts/razorpay-e2e.mjs`.
- `RAZORPAY_TEST_ORDER_ID`: an order paid once in Razorpay Checkout test mode (a server-to-server card payment is not available to ordinary accounts), to exercise capture status and refunds.
- A public URL for the webhook (the deployment, F7/Q7) to receive a real signed event; until then the signature check is covered by tests only.
