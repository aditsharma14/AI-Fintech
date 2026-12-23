# Rotating secrets

Purpose: change a secret without downtime and without a gap in which deliveries or logins fail. Written from `backend/test/secretsAtRest.test.js` (decision D79).

## Merchant webhook signing secret

A merchant rotates its own secret with `PUT /api/v1/webhook-endpoint` and `rotateSecret: true`. The previous secret keeps signing next to the new one for `overlapSeconds` (default in the service), so the merchant can switch their receiver without a gap. Both are stored encrypted. The new secret is shown once, in that response.

## The key that encrypts those secrets (`SECRETS_ENCRYPTION_KEY`)

Nothing in the database can be read without this key. Keep it in the host's secret store, never in git or in logs.

1. Choose a new random key of at least 16 characters.
2. Set `SECRETS_ENCRYPTION_KEY` to the new key and `SECRETS_ENCRYPTION_KEY_PREVIOUS` to the old one, on the API and on the worker. Deploy both. During this step every secret is still readable, because a value names the key that wrote it and the old key is still configured.
3. Run `node backend/scripts/reencrypt-secrets.js` once. It prints how many endpoints it rewrote. Running it again prints 0.
4. Remove `SECRETS_ENCRYPTION_KEY_PREVIOUS` and deploy again.

If you lose the key, the stored secrets cannot be recovered. Each merchant then rotates its secret to get a new one; no money data is affected, because the signing secret is not part of the ledger.

## Not covered

`WEBHOOK_SECRET_*` (the gateways' secrets) and `JWT_SECRET` are environment values, rotated with their `_PREVIOUS` pair (see `docs/deploy.md`). API keys are stored only as hashes and cannot be shown again.
