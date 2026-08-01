#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
COMMAND="${1:-}"

usage() {
  echo "Usage: scripts/demo/privacy-demo.sh <plan|apply|verify|policies-v1|demo-unit> [options]" >&2
}

if [[ -z "$COMMAND" ]]; then
  usage
  exit 2
fi
shift

case "$COMMAND" in
  plan|apply|verify|policies-v1|demo-unit) ;;
  *)
    usage
    exit 2
    ;;
esac

if [[ "$COMMAND" == "demo-unit" ]]; then
  cd "$REPO_ROOT"
  exec npm run demo-unit
fi

require_env() {
  local name="$1"
  if [[ -z "${!name:-}" ]]; then
    echo "$name is required" >&2
    exit 2
  fi
}

require_env DEMO_WEB_URL

TARGET_HOST="$(node -e 'process.stdout.write(new URL(process.argv[1]).hostname)' "$DEMO_WEB_URL")"
LOCAL_TARGET=0
if [[ "$TARGET_HOST" == "localhost" || "$TARGET_HOST" == "127.0.0.1" || "$TARGET_HOST" == "::1" ]]; then
  LOCAL_TARGET=1
fi

if [[ -n "${DEMO_ACCESS_TOKEN_FILE:-}" && "$COMMAND" != "verify" && "$COMMAND" != "policies-v1" && "$LOCAL_TARGET" == 1 ]]; then
  if [[ ! -f "$DEMO_ACCESS_TOKEN_FILE" ]]; then
    echo "DEMO_ACCESS_TOKEN_FILE does not exist" >&2
    exit 2
  fi
else
  require_env DEMO_USER
  require_env DEMO_PASSWORD_FILE
  if [[ ! -f "$DEMO_PASSWORD_FILE" ]]; then
    echo "DEMO_PASSWORD_FILE does not exist" >&2
    exit 2
  fi
fi

AUTH_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/privacy-demo-auth.XXXXXX")"
chmod 700 "$AUTH_ROOT"
export PRIVACY_DEMO_AUTH_STATE="$AUTH_ROOT/state.json"
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
RESULTS_DIR_EXPLICIT=0
if [[ -n "${PRIVACY_DEMO_RESULTS_DIR:-}" ]]; then
  RESULTS_DIR_EXPLICIT=1
fi
RESULTS_HINT=""
if [[ -z "${PRIVACY_DEMO_RESULTS_DIR:-}" && ( "$COMMAND" == "plan" || "$COMMAND" == "apply" ) ]]; then
  NEXT_IS_PATH=0
  for argument in "$@"; do
    if [[ "$NEXT_IS_PATH" == 1 ]]; then
      RESULTS_HINT="$(dirname "$argument")"
      break
    fi
    if [[ ( "$COMMAND" == "plan" && "$argument" == "--out" ) || ( "$COMMAND" == "apply" && "$argument" == "--plan" ) ]]; then
      NEXT_IS_PATH=1
    fi
  done
fi
export PRIVACY_DEMO_RESULTS_DIR="$(node -e 'const p=require("node:path"); process.stdout.write(p.resolve(process.argv[1]))' "${PRIVACY_DEMO_RESULTS_DIR:-${RESULTS_HINT:-$REPO_ROOT/test-results/privacy-demo/$RUN_ID}}")"
mkdir -p "$PRIVACY_DEMO_RESULTS_DIR"

LOCK_DIR=""
cleanup() {
  local result_code="$1"
  trap - EXIT HUP INT TERM
  if [[ -n "$LOCK_DIR" && -d "$LOCK_DIR" ]]; then
    rmdir "$LOCK_DIR" 2>/dev/null || true
  fi
  if [[ -d "$AUTH_ROOT" ]]; then
    find "$AUTH_ROOT" -type f -exec chmod 600 {} + 2>/dev/null || true
    rm -rf -- "$AUTH_ROOT"
  fi
  exit "$result_code"
}
trap 'cleanup $?' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

cd "$REPO_ROOT"

path_is_in_results() {
  node -e '
    const p = require("node:path");
    const root = p.resolve(process.argv[1]);
    const target = p.resolve(process.argv[2]);
    const rel = p.relative(root, target);
    process.exit(rel === "" || (!rel.startsWith(".." + p.sep) && rel !== ".." && !p.isAbsolute(rel)) ? 0 : 1);
  ' "$PRIVACY_DEMO_RESULTS_DIR" "$1"
}

run_and_scan() {
  set +e
  "$@"
  local command_status=$?
  npx tsx src/scan-artifacts.ts
  local scan_status=$?
  set -e
  if ((command_status != 0)); then
    return "$command_status"
  fi
  return "$scan_status"
}

if [[ "$COMMAND" == "policies-v1" ]]; then
  CONFIRM_HOST=""
  CONFIRM_TENANT=""
  CONFIRM_DEMO_TENANT=""
  POLICIES_RUN_ID=""
  while (($#)); do
    case "$1" in
      --confirm-host|--confirm-tenant|--confirm-demo-tenant|--run-id)
        if (($# < 2)); then
          echo "$1 requires a value" >&2
          exit 2
        fi
        case "$1" in
          --confirm-host) CONFIRM_HOST="$2" ;;
          --confirm-tenant) CONFIRM_TENANT="$2" ;;
          --confirm-demo-tenant) CONFIRM_DEMO_TENANT="$2" ;;
          --run-id) POLICIES_RUN_ID="$2" ;;
        esac
        shift 2
        ;;
      *)
        echo "Unknown policies-v1 option: $1" >&2
        exit 2
        ;;
    esac
  done
  require_env DEMO_TENANT_ID
  require_env DEMO_SERVICE_CATALOGUE_ID
  require_env DEMO_RESET_CONTRACT
  require_env DEMO_WRITER_RESERVATION
  if [[ "$CONFIRM_HOST" != "$TARGET_HOST" || "$CONFIRM_TENANT" != "$DEMO_TENANT_ID" || "$CONFIRM_DEMO_TENANT" != "$DEMO_TENANT_ID" ]]; then
    echo "policies-v1 confirmations must exactly match DEMO_WEB_URL and DEMO_TENANT_ID" >&2
    exit 2
  fi
  if [[ ! "$POLICIES_RUN_ID" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$ ]]; then
    echo "--run-id must be 8-64 ASCII letters, numbers, underscores, or hyphens" >&2
    exit 2
  fi
  export POLICIES_V1_RUN_ID="$POLICIES_RUN_ID"
  if [[ "$RESULTS_DIR_EXPLICIT" == 0 ]]; then
    export PRIVACY_DEMO_RESULTS_DIR="$REPO_ROOT/test-results/privacy-demo/policies-v1/$POLICIES_RUN_ID"
    mkdir -p "$PRIVACY_DEMO_RESULTS_DIR"
  fi
  SAFE_TENANT="${DEMO_TENANT_ID//[^A-Za-z0-9_-]/_}"
  LOCK_DIR="${TMPDIR:-/tmp}/privacy-demo-${SAFE_TENANT}.lock"
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    echo "another local writer holds the tenant lock" >&2
    exit 1
  fi
  run_and_scan npx playwright test --project=policies-v1
elif [[ "$COMMAND" == "apply" ]]; then
  PLAN_PATH=""
  CONFIRM_HOST=""
  CONFIRM_TENANT=""
  CONFIRM_DEMO_TENANT=""
  FORWARD_ARGS=()
  while (($#)); do
    case "$1" in
      --plan|--confirm-host|--confirm-tenant|--confirm-demo-tenant)
        if (($# < 2)); then
          echo "$1 requires a value" >&2
          exit 2
        fi
        case "$1" in
          --plan) PLAN_PATH="$2" ;;
          --confirm-host) CONFIRM_HOST="$2" ;;
          --confirm-tenant) CONFIRM_TENANT="$2" ;;
          --confirm-demo-tenant) CONFIRM_DEMO_TENANT="$2" ;;
        esac
        FORWARD_ARGS+=("$1" "$2")
        shift 2
        ;;
      --expect-no-changes)
        FORWARD_ARGS+=("$1")
        shift
        ;;
      *)
        echo "Unknown apply option: $1" >&2
        exit 2
        ;;
    esac
  done
  require_env DEMO_TENANT_ID
  require_env DEMO_RESET_CONTRACT
  require_env DEMO_WRITER_RESERVATION
  if [[ -z "$PLAN_PATH" || ! -f "$PLAN_PATH" ]]; then
    echo "apply requires an existing --plan file" >&2
    exit 2
  fi
  if ! path_is_in_results "$PLAN_PATH"; then
    echo "--plan must be inside PRIVACY_DEMO_RESULTS_DIR" >&2
    exit 2
  fi
  if [[ "$CONFIRM_HOST" != "$TARGET_HOST" || "$CONFIRM_TENANT" != "$DEMO_TENANT_ID" || "$CONFIRM_DEMO_TENANT" != "$DEMO_TENANT_ID" ]]; then
    echo "apply confirmations must exactly match DEMO_WEB_URL and DEMO_TENANT_ID" >&2
    exit 2
  fi
  SAFE_TENANT="${DEMO_TENANT_ID//[^A-Za-z0-9_-]/_}"
  LOCK_DIR="${TMPDIR:-/tmp}/privacy-demo-${SAFE_TENANT}.lock"
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    echo "another local writer holds the tenant lock" >&2
    exit 1
  fi
  run_and_scan npx tsx src/cli.ts apply "${FORWARD_ARGS[@]}"
elif [[ "$COMMAND" == "plan" ]]; then
  PLAN_ARGS=("$@")
  if (($#)); then
    for ((index = 0; index < ${#PLAN_ARGS[@]}; index += 1)); do
      if [[ "${PLAN_ARGS[$index]}" == "--out" ]]; then
        if ((index + 1 >= ${#PLAN_ARGS[@]})) || ! path_is_in_results "${PLAN_ARGS[$((index + 1))]}"; then
          echo "--out must be inside PRIVACY_DEMO_RESULTS_DIR" >&2
          exit 2
        fi
      fi
    done
  fi
  run_and_scan npx tsx src/cli.ts plan "$@"
else
  if (($#)); then
    echo "verify does not accept positional options" >&2
    exit 2
  fi
  run_and_scan npx playwright test --project=verify
fi
