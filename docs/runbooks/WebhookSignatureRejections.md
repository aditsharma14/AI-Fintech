# Webhook signature rejections over 5 % (page)

Alert `WebhookSignatureRejections` in `docker/slo-alerts.yml`. SLO: [docs/slo.md](../slo.md).

## What it means

More than 5 % of inbound webhooks were answered 401 over 5 minutes. Either a gateway clock is skewed (we accept 5 minutes), a secret was rotated on one side only, or someone is sending forged webhooks.

## Check first

1. `aegis_webhook_signature_rejected_total` by `gateway` and `reason` (`missing`, `malformed`, `stale`, `mismatch`).
2. `mismatch` from one gateway right after a secret rotation: the gateway and our `WEBHOOK_SECRET_<GATEWAY>` and `..._PREVIOUS` disagree. Both secrets are accepted during a rotation window, so put the old one in `..._PREVIOUS`.
3. `stale`: compare the gateway's timestamp with ours; check our host clock first (`timedatectl`).
4. `malformed` or `mismatch` from many sources with no rotation: treat as probing. Nothing is written for a rejected webhook, so there is no data to repair.

## Actions

Fix the secret or clock, never loosen verification or widen the 5-minute window. Rejected events are retried by the gateway.
