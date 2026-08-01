#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
COMMAND="${1:-}"

case "$COMMAND" in
  ci|demo-unit)
    cd "$REPO_ROOT"
    exec npm run demo-unit
    ;;
  plan|apply|verify|policies-v1)
    shift
    exec "$REPO_ROOT/scripts/demo/privacy-demo.sh" "$COMMAND" "$@"
    ;;
  *)
    echo "Usage: scripts/testing/privacy-test.sh <ci|demo-unit|plan|apply|verify|policies-v1> [options]" >&2
    exit 2
    ;;
esac
