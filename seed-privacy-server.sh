#!/usr/bin/env bash
# LEGACY LOCAL INTEGRATION ORCHESTRATION: additive, environment-specific, and retained for compatibility.
# Use scripts/demo/privacy-demo.sh for remote plan/apply/verify.
# seed-privacy-server.sh
#
# Historical orchestration for one particular local/server development layout:
#
#   LANE A  bring up the am_privacy_demo scannable PII source (governata_test_data)
#           — the reproducible, server-hosted replacement for the old throwaway
#             `pii-source` container. `make up-platform` also attaches am-postgres
#             to governata_core_net so the connectors module can reach it by name.
#
#   LANE B  seed the privacy-module app records (RoPA / DSAR / DPIA / Consent /
#           Notices) AND create the connector + kick a scan, via
#           seed-privacy-full.sh --with-connector (re-pointed at am_privacy_demo).
#           A seeded DSAR for alice@example.com then resolves against the SAME DB
#           that is scanned.
#
# The seeder's --with-connector is the single owner of the privacy-demo connector,
# so do NOT also run `amds register` for privacy_demo (it would double-register it).
#
# Prereqs (this script SEEDS a running deployment — it does not deploy the platform):
#   • platform + privacy + connectors modules deployed and running
#   • tenant bootstrapped (default GOOGLE)  •  docker, jq
#   • am_privacy_demo data generated once (see below); `make up-platform` will
#     fail with guidance if the CSVs are missing.
#
# One-time data generation (needs the generator's uv env):
#   make -C governata_test_data venv
#   cd governata_test_data/_generator \
#     && .venv/bin/python run.py --domains all --scale 1.0 \
#     && .venv/bin/python gen_spread.py --scale 1.0
#
# Usage:  ./seed-privacy-server.sh [TENANT_SLUG]     (default: GOOGLE)
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
TDATA="$ROOT/governata_test_data"
TENANT="${1:-GOOGLE}"

# ── prereqs ───────────────────────────────────────────────────────────────────
command -v docker >/dev/null 2>&1 || { echo "ERROR: docker is required"; exit 1; }
command -v jq >/dev/null 2>&1     || { echo "ERROR: jq is required"; exit 1; }
[ -d "$TDATA" ] || { echo "ERROR: governata_test_data not found at $TDATA"; exit 1; }

code=$(curl -s -o /dev/null -w '%{http_code}' http://localhost:8080/api/v1/privacy/overview/statistics || echo 000)
case "$code" in
  200|401|403) : ;;  # up (auth-gated is fine)
  *) echo "ERROR: platform not reachable at http://localhost:8080 (code $code). Deploy it first."; exit 1 ;;
esac

if [ ! -d "$TDATA/data/dialects/postgresql/privacy_demo" ]; then
  echo "WARNING: $TDATA/data/dialects/postgresql/privacy_demo not found."
  echo "  Generate it first (one-time):"
  echo "    make -C \"$TDATA\" venv"
  echo "    cd \"$TDATA/_generator\" && .venv/bin/python run.py --domains all --scale 1.0 && .venv/bin/python gen_spread.py --scale 1.0"
  echo "  (Continuing — 'make up-platform' will hard-fail with the same guidance if the CSVs are missing.)"
fi

# ── Lane A: scannable source ──────────────────────────────────────────────────
echo "== Lane A: bring up am_privacy_demo (governata_test_data) =="
make -C "$TDATA" up-platform

# ── Lane B: privacy app records + connector + scan ────────────────────────────
echo
echo "== Lane B: seed RoPA/DSAR/DPIA/Consent/Notices + connector + scan =="
# The seeder reads runtime creds from $GOVERNATA_ROOT/governata-runtime/{.env,
# .governata-bootstrap-state}; point it at THIS workspace root.
GOVERNATA_ROOT="$ROOT" bash "$HERE/seed-privacy-full.sh" "$TENANT" --with-connector

echo
echo "──────────────────────────────────────────────────"
echo "Done. Open the platform UI:"
echo "  • Connector:  http://localhost:5173/connectors/instances   (privacy-demo → am_privacy_demo)"
echo "  • Privacy:    http://localhost:5173  → RoPA / DSAR / DPIA screens"
