# Reconciliation exceptions open for over 2 hours (page)

Alert `ReconFreshnessBreach` in `docker/slo-alerts.yml`. SLO: [docs/slo.md](../slo.md).

## What it means

`sum(aegis_recon_open_exceptions) > 0` for 2 hours. Late settlement files usually clear on the next hourly pass; an exception that stays open needs a person.

## Check first

1. Which gateway and reason: `aegis_recon_open_exceptions` by label.
2. Is the hourly job running? Worker logs, and the worker heartbeat (`docs/runbook.md#worker-heartbeat`).

## Actions

Follow `docs/runbook.md#recon-exceptions` to resolve each exception (amount mismatch, missing at gateway, missing on our side). Never edit the ledger: corrections are new journal entries.
