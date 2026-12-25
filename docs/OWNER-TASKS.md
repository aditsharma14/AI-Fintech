# Owner tasks (things an agent must not do)

Each item needs an account, a secret or a repository setting. None has been done.

## 1. Razorpay test mode (needed to remove "never run against Razorpay")

1. Open <https://dashboard.razorpay.com> and sign up (free). Stay in **Test Mode** (toggle top-right).
2. Settings > API Keys > Generate Test Key. Copy the Key Id (starts `rzp_test_`) and the secret (shown once).
3. Put them in `backend/.env` as `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`. Never commit that file. The app refuses `rzp_live_` keys.
4. Run `node scripts/razorpay-e2e.mjs` and attach the output to the repository.

## 2. GitHub Pages for the demo

1. Repository > Settings > Pages > Build and deployment > Source: **GitHub Actions**.
2. Re-run the `demo` workflow on main.

## 3. Deployment (Render and MongoDB Atlas M0)

1. Create a free MongoDB Atlas M0 cluster; Database Access: create a user; Network Access: allow Render outbound IPs.
2. Create a Render account and a web service from `render.yaml`.
3. Repository > Settings > Secrets and variables > Actions: add secrets `RENDER_DEPLOY_HOOK_URL`, `RENDER_API_KEY`, `RENDER_API_SERVICE_ID` and variable `DEPLOY_URL`.

## Set SECRETS_ENCRYPTION_KEY on Render (needed before the next deploy)

Production refuses to start without it (it encrypts merchants' webhook signing secrets in MongoDB).

1. Generate a key: in any terminal run `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` and copy the output.
2. Open the Render dashboard, then your API service, then Environment.
3. Click Add Environment Variable. Key `SECRETS_ENCRYPTION_KEY`, value the string you copied. Save.
4. Repeat for the worker service with the SAME value (the worker decrypts to sign deliveries).
5. Store the value in your password manager. If it is lost, merchants must rotate their webhook secrets.
6. Existing endpoints saved before this change keep working (plaintext is read as-is). To encrypt them, run `node backend/scripts/reencrypt-secrets.js` once with `MONGO_URL` set to the production database.

## Turn on the Razorpay test adapter (optional)

Off by default. The adapter has never been run against Razorpay; this is how you do the first real run.

1. In the Razorpay dashboard switch to Test Mode, then Account & Settings, then API Keys, then Generate Test Key. Copy the Key Id (starts `rzp_test_`) and the Key Secret.
2. Still in Test Mode open Webhooks, add your API's public URL `https://<your-api>/api/v1/webhooks/razorpay`, choose the events payment.captured, payment.failed and refund.processed, and set a webhook secret. Copy it.
3. On the API and worker services set `RAZORPAY_ENABLED=true`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `WEBHOOK_SECRET_RAZORPAY`.
4. A live key (`rzp_live_`) makes the service refuse to start. That is intended.
5. With the stack running and the same webhook URL reachable, run `node scripts/razorpay-flows.mjs` (also set `FLOWS_EMAIL` and `FLOWS_PASSWORD` of a merchant on the stack). It pays and refunds, compares our books with Razorpay's own record and writes a redacted report under `docs/sde3/`. Steps in `docs/razorpay-setup.md`.
6. Run `node scripts/razorpay-e2e.mjs` locally with the two key variables set to exercise the real API, then save the redacted report it writes under `docs/quality/evidence/`.

## Mail: choose a provider, or mark the deploy a demo

There is no mail provider. In production the API refuses to start unless `DEMO_CONSOLE_MAIL=true`, because the only mailer prints invitation and password-reset links (secrets) to the log. For a demo deploy set it on the Render service. For real users, a provider has to be wired into `backend/src/lib/mailer.js` (an account and a sender domain are needed, which is why this is yours).

## Decide: how the books show a capture the customer was already refunded for (waiting for approval)

Today, when a person closes a held capture as "the customer was refunded at the gateway" and the gateway later reports a correct capture, the system books nothing, sends no refund and opens a `capture_after_manual_refund` exception. The customer's net position at the gateway is zero, and our ledger shows nothing for this payment. Two ways to show it, and nothing is built until one is approved:

- **A. Leave the ledger empty and keep the exception as the record.** Simple, and nothing can double count. The cost: the audit trail of the money is the exception and its note, not journal entries.
- **B. Book both legs, net zero.** On the person's confirmation (a note and an outcome "record the capture and the manual refund"): Dr `gateway_receivable` / Cr `refunds_payable` for the capture, then Dr `refunds_payable` / Cr `gateway_receivable` for the refund the customer already received, tied to a `processed` orphan refund row marked "manual", all in one audited transaction. The cost: a new outcome, a new refund state, and a person can book money, which D89 forbids today ("never book money from this action").

Recommendation: A until a real merchant needs the ledger to show it; B only with a second person approving.
