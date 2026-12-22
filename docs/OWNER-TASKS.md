# Owner tasks (things an agent must not do)

Each item needs an account, a secret or a repository setting. None has been done.

## 1. Razorpay test mode (needed to remove "not run against Razorpay")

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
