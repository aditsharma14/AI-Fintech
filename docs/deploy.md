# Deployment

Status: **configured, not deployed.** Nothing here has run against a live Render or Atlas account (no accounts exist yet; see "Needs owner"). What is proven is that the workflows skip cleanly without secrets and that the smoke script passes against the real app ([deploySmoke.test.js](../backend/test/deploySmoke.test.js)).

## Pieces

| Piece    | File                                          | Notes                                                                                                                                                                                            |
| -------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Services | [render.yaml](../render.yaml)                 | API (Docker, free plan, health-checked), static frontend with `/api/*` rewritten to the API, worker (see below)                                                                                  |
| Database | MongoDB Atlas M0 (free)                       | Transactions need a replica set; Atlas M0 is one. The connection string goes in `MONGO_URL`                                                                                                      |
| Deploy   | [deploy.yml](../.github/workflows/deploy.yml) | After `ci` succeeds on main: trigger the Render deploy hook, wait for health, run [deploy-smoke.mjs](../scripts/deploy-smoke.mjs), roll back to the previous live deploy if the smoke test fails |
| Uptime   | [uptime.yml](../.github/workflows/uptime.yml) | Every 30 minutes, one line to `docs/sde3/uptime/<month>.log`                                                                                                                                     |

## Limits you should know about

- Render's free web service sleeps after 15 idle minutes, so the first request after a pause is slow and the uptime log will show it.
- **The worker is not free.** Outbox delivery, the payment poller, the sweepers, deferred-webhook retry and reconciliation run in the worker process, and Render has no free background-worker plan. On the free plan only the API runs: payments can be created and webhooks received, but deferred events, merchant webhook delivery and sweeping do not happen. Choose a paid worker plan or accept that.
- The mock gateways and the AI service are not part of the blueprint; without them payment creation has no gateway to call. A deployment that takes real traffic needs a real gateway (see [razorpay.md](razorpay.md)).
- Rollback uses Render's rollback API and has not been exercised.

## Secrets

Only in the host's dashboard or GitHub: `MONGO_URL`, `JWT_SECRET`, `SECRETS_ENCRYPTION_KEY`, `WEBHOOK_SECRET_*`, `METRICS_TOKEN` (Render), `RENDER_DEPLOY_HOOK_URL`, `RENDER_API_KEY`, `RENDER_API_SERVICE_ID` (GitHub secrets), `DEPLOY_URL` (GitHub repository variable). Production refuses to start with the development defaults ([config.js](../backend/src/config.js)).

## Needs owner

1. A Render account, the blueprint applied, and the secrets above set.
2. A MongoDB Atlas M0 cluster and its connection string.
3. The GitHub secrets and the `DEPLOY_URL` variable. Until they exist, `deploy` and `uptime` report "skipped" and succeed.
