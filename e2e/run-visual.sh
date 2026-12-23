#!/usr/bin/env bash
# Builds the demo and runs the visual-regression test on Linux; pass --update-snapshots to rewrite e2e/visual-baselines. Run inside the Playwright image (see docs/runbooks/VisualBaselines.md).
set -euo pipefail
ROOT="${1:-$PWD}"; shift || true
cd "$ROOT"
npm --prefix frontend install --no-audit --no-fund
npm --prefix frontend run build:demo -- "/AI-Fintech/"
npm --prefix e2e ci --no-audit --no-fund
VISUAL=1 npx --prefix e2e playwright test -c e2e/playwright.demo.config.js "$@"
