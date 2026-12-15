# P004: load the SLO rules into the compose Prometheus

**Status:** proposed, not applied. The SLO rules are checked and unit-tested by promtool in CI (`.github/workflows/slo.yml`) but the compose Prometheus does not load them yet.

**Change.**

1. `docker/prometheus.yml`: add `/etc/prometheus/slo-recording-rules.yml` and `/etc/prometheus/slo-alerts.yml` to `rule_files`.
2. `docker-compose.yml` and `docker-compose.gameday.yml`: mount both files read-only next to `alerts.yml`.
3. `.github/workflows/ci.yml` (promtool config step): copy the two files into `/tmp` and rewrite their paths, as is done for `alerts.yml`.

**Why not applied.** The compose stack cannot be run on the machine that wrote this, so the change could be verified only by the CI `docker` job. Apply it when that job can be watched.

**Check after applying.** `promtool check config` passes, and `curl localhost:9090/api/v1/rules` lists the `aegis_slo_burn_alerts` group.
