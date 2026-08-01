#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$REPO_ROOT/scripts/demo/privacy-demo.sh"
SUPPORTED_SCRIPTS=(
  "$SCRIPT"
  "$REPO_ROOT/scripts/testing/privacy-test.sh"
  "$REPO_ROOT/scripts/local/setup-pii-source.sh"
  "$REPO_ROOT/scripts/local/seed-privacy-stack.sh"
)
TEST_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/privacy-demo-shell.XXXXXX")"
trap 'rm -rf "$TEST_ROOT"' EXIT

for supported_script in "${SUPPORTED_SCRIPTS[@]}"; do
  bash -n "$supported_script"
done
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck "${SUPPORTED_SCRIPTS[@]}" "$0"
fi

FAKE_BIN="$TEST_ROOT/bin"
mkdir -p "$FAKE_BIN"
cat >"$FAKE_BIN/npx" <<'FAKE'
#!/usr/bin/env bash
printf '%s\t%s\n' "$PRIVACY_DEMO_AUTH_STATE" "$*" >>"$FAKE_NPX_LOG"
if [[ "${FAKE_AUTH_EXTRA:-0}" == 1 ]]; then
  mkdir -p "$(dirname "$PRIVACY_DEMO_AUTH_STATE")/nested/more"
  : >"$(dirname "$PRIVACY_DEMO_AUTH_STATE")/nested/more/token.json"
fi
: >"$PRIVACY_DEMO_AUTH_STATE"
if [[ "$*" == *"src/scan-artifacts.ts"* ]]; then
  exit "${FAKE_SCAN_EXIT:-0}"
fi
if [[ "${FAKE_SIGNAL_PARENT:-0}" == 1 ]]; then
  kill -TERM "$PPID"
  exit 0
fi
exit "${FAKE_NPX_EXIT:-0}"
FAKE
chmod +x "$FAKE_BIN/npx"

PASSWORD_FILE="$TEST_ROOT/password"
printf 'synthetic-secret\n' >"$PASSWORD_FILE"
chmod 600 "$PASSWORD_FILE"
export PATH="$FAKE_BIN:$PATH"
export FAKE_NPX_LOG="$TEST_ROOT/npx.log"
export DEMO_WEB_URL="https://demo.example.test"
export DEMO_USER="demo@example.test"
export DEMO_PASSWORD_FILE="$PASSWORD_FILE"
export PRIVACY_DEMO_RESULTS_DIR="$TEST_ROOT/results"

if "$SCRIPT" >/dev/null 2>&1; then
  echo "missing command unexpectedly succeeded" >&2
  exit 1
fi
[[ ! -e "$FAKE_NPX_LOG" ]]

if "$SCRIPT" apply --plan "$TEST_ROOT/missing.json" >/dev/null 2>&1; then
  echo "unsafe apply unexpectedly succeeded" >&2
  exit 1
fi
[[ ! -e "$FAKE_NPX_LOG" ]]

export FAKE_NPX_EXIT=42
if "$SCRIPT" plan >/dev/null 2>&1; then
  echo "failing child unexpectedly succeeded" >&2
  exit 1
fi
[[ "$(wc -l <"$FAKE_NPX_LOG" | tr -d ' ')" == 2 ]]
AUTH_PATH="$(tail -n 1 "$FAKE_NPX_LOG" | cut -f1)"
[[ ! -e "$AUTH_PATH" ]]
[[ ! -d "$(dirname "$AUTH_PATH")" ]]

: >"$FAKE_NPX_LOG"
export FAKE_NPX_EXIT=0
export FAKE_AUTH_EXTRA=1
"$SCRIPT" plan >/dev/null 2>&1
AUTH_PATH="$(head -n 1 "$FAKE_NPX_LOG" | cut -f1)"
[[ ! -d "$(dirname "$AUTH_PATH")" ]]

: >"$FAKE_NPX_LOG"
unset FAKE_AUTH_EXTRA
TOKEN_FILE="$TEST_ROOT/token"
printf 'header.payload.signature\n' >"$TOKEN_FILE"
chmod 600 "$TOKEN_FILE"
export DEMO_WEB_URL="http://127.0.0.1:8103"
export DEMO_ACCESS_TOKEN_FILE="$TOKEN_FILE"
unset DEMO_USER DEMO_PASSWORD_FILE
"$SCRIPT" plan >/dev/null 2>&1
export DEMO_WEB_URL="https://demo.example.test"
export DEMO_USER="demo@example.test"
export DEMO_PASSWORD_FILE="$PASSWORD_FILE"
unset DEMO_ACCESS_TOKEN_FILE

: >"$FAKE_NPX_LOG"
export DEMO_TENANT_ID="00000000-0000-4000-8000-000000000001"
export DEMO_SERVICE_CATALOGUE_ID="00000000-0000-4000-8000-000000000002"
export DEMO_RESET_CONTRACT="$TEST_ROOT/reset.json"
export DEMO_WRITER_RESERVATION="$TEST_ROOT/reservation.json"
printf '{}\n' >"$DEMO_RESET_CONTRACT"
printf '{}\n' >"$DEMO_WRITER_RESERVATION"
chmod 600 "$DEMO_RESET_CONTRACT" "$DEMO_WRITER_RESERVATION"
if "$SCRIPT" policies-v1 \
  --run-id unsafe \
  --confirm-host demo.example.test \
  --confirm-tenant "$DEMO_TENANT_ID" \
  --confirm-demo-tenant "$DEMO_TENANT_ID" >/dev/null 2>&1; then
  echo "unsafe Policies V1 run ID unexpectedly succeeded" >&2
  exit 1
fi
[[ ! -s "$FAKE_NPX_LOG" ]]

"$SCRIPT" policies-v1 \
  --run-id run_20260727 \
  --confirm-host demo.example.test \
  --confirm-tenant "$DEMO_TENANT_ID" \
  --confirm-demo-tenant "$DEMO_TENANT_ID" >/dev/null 2>&1
grep -q 'playwright test --project=policies-v1' "$FAKE_NPX_LOG"
AUTH_PATH="$(head -n 1 "$FAKE_NPX_LOG" | cut -f1)"
[[ ! -d "$(dirname "$AUTH_PATH")" ]]

: >"$FAKE_NPX_LOG"
export FAKE_SIGNAL_PARENT=1
if "$SCRIPT" plan >/dev/null 2>&1; then
  echo "signal-interrupted child unexpectedly succeeded" >&2
  exit 1
fi
AUTH_PATH="$(head -n 1 "$FAKE_NPX_LOG" | cut -f1)"
[[ ! -d "$(dirname "$AUTH_PATH")" ]]
