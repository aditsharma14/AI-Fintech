# Razorpay test mode: one page

For the owner. You do the account steps, the secrets stay in your shell and `.env`, and nothing here asks you to paste a key into a chat. Background and design: [razorpay.md](razorpay.md).

## 1. Account (test mode only)

1. Sign up at razorpay.com with an e-mail address; no business verification is needed for test mode.
2. In the dashboard switch to **Test Mode** (top bar).
3. Settings, API keys, **Generate Test Key**. Copy the Key Id (`rzp_test_...`) and the Key Secret once; the secret is shown only then.
4. Never use a `rzp_live_` key: the API refuses to start with one.

## 2. Settings (names only; values go in `.env`, which is not committed)

| Name                               | Value                                                                         |
| ---------------------------------- | ----------------------------------------------------------------------------- |
| `RAZORPAY_ENABLED`                 | `true` (default `false`)                                                      |
| `RAZORPAY_KEY_ID`                  | the `rzp_test_...` Key Id                                                     |
| `RAZORPAY_KEY_SECRET`              | the Key Secret                                                                |
| `WEBHOOK_SECRET_RAZORPAY`          | a long random string you choose; the same text goes in the dashboard (step 3) |
| `WEBHOOK_SECRET_RAZORPAY_PREVIOUS` | only while rotating the secret                                                |

Then `docker compose up -d` so the api and the worker read them.

## 3. Webhook

- Events to tick: `payment.captured`, `payment.failed`, `refund.processed`. Other events are acknowledged and ignored (disputes are not mapped).
- URL: `https://<your public host>/api/v1/webhooks/razorpay`. The secret is the `WEBHOOK_SECRET_RAZORPAY` text.
- Local testing needs a public address for port 3000. Any free tunnel works, for example `cloudflared tunnel --url http://localhost:3000` (it prints an `https://...trycloudflare.com` address); the webhook URL is that address plus `/api/v1/webhooks/razorpay`. The address changes each run, so edit the webhook in the dashboard each time. Razorpay signs with `X-Razorpay-Signature`; a wrong secret answers 401.

## 4. Run every flow and compare

In a shell (not in a chat), with the stack running:

```
export RAZORPAY_KEY_ID=rzp_test_...   RAZORPAY_KEY_SECRET=...
export FLOWS_EMAIL=<owner e-mail>     FLOWS_PASSWORD=<owner password>
node scripts/razorpay-flows.mjs
```

For each flow the script prints a Checkout link; open it and pay with a Razorpay test card (the dashboard lists them). It waits for our books to show the capture, asks for the refunds through our API, and then compares our payment, ledger and open reviews with Razorpay's own record. Flows: pay and refund in full; refund in two parts; a refund above what is left is refused. It exits 1 on any difference and writes a dated report to `docs/sde3/` that holds no key.

For the older round trip without a webhook: `node scripts/razorpay-e2e.mjs` (needs `RAZORPAY_TEST_ORDER_ID`).
