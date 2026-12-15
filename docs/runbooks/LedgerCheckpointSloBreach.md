# Ledger checkpoint lag over 120 s (page)

Alert `LedgerCheckpointSloBreach` in `docker/slo-alerts.yml`. SLO: [docs/slo.md](../slo.md).

## What it means

`aegis_balance_oldest_unfolded_age_seconds` has been over 120 for 2 minutes: the worker is not folding balance deltas into the checkpoint. Balances stay correct (reads add the unfolded deltas) but get slower, about 332.7 ms for a scan against 7.7 ms folded (`docs/scaling.md`).

## Check first

1. `docker compose ps worker` and `docker compose logs worker`: is it running and healthy? There is no worker metrics endpoint, so a dead worker shows only through the age gauges.
2. If the worker is up, look for fold errors in its log.

## Actions

Restart the worker: the jobs are idempotent and resume safely. Then confirm `aegis_balance_oldest_unfolded_age_seconds` falls.

## Never skip

Run the invariant checker (`node backend/scripts/check-ledger-invariants.js`). A non-empty result is a Sev-1 and freezes merges (`docs/slo.md` section 3). See also `docs/runbook.md#balance-fold-lag`.
