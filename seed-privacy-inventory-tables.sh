#!/usr/bin/env bash
# LEGACY LOCAL SEED: writes directly to a development database.
# Use scripts/demo/privacy-demo.sh for remote plan/apply/verify.
# seed-privacy-inventory-tables.sh
#
# Adds more "tables" (datasets) to the Personal Data Inventory tree so the
# Inventory screen shows more than the 4 pii-source tables a fresh scan yields.
#
# Two-part seeding, because the API is asymmetric here:
#   • Datasets  → created via the API   (POST inventory/datasets — safe, proper).
#                 The API create does NOT set service_catalog_id, so we set it via
#                 psql afterwards — datasets are catalogue-scoped and won't appear
#                 in the Inventory list without it.
#   • Fields    → inserted via psql      (privacy_field has NO create endpoint; it
#                 is normally filled by a scan, which fails on a local pii-source.
#                 direct INSERTs are retained only for disposable local databases;
#                 they are unsupported for deployed environments.)
#
# What persists vs what doesn't:
#   • Table + column STRUCTURE (name, data_type, PK, nullable) persists — this is
#     what makes the new tables show up in the Inventory tree with real columns.
#   • Field CLASSIFICATION does NOT persist for hand-seeded fields: a platform
#     background job (registry_catchup_classifications.go) realigns
#     privacy_field.classification_* to the platform Concept Registry (keyed by
#     platform_asset_id) and clears anything it can't find, so fields settle at
#     'pending' — the honest "discovered, awaiting scan" state. Getting real PII
#     labels requires a working scan / Concept Registry entry, not a seed.
#
# Idempotent: skips a table that already has fields; re-runnable, and a re-run
# repairs a table left empty by an earlier failed run.
#
# Usage:  ./seed-privacy-inventory-tables.sh [TENANT_SLUG]
#           TENANT_SLUG   default: GOOGLE
#
# Env overrides:
#   GOVERNATA_ROOT  (default $HOME/work/a_Governata)  — where runtime .env lives
#   PG_CONTAINER    (default governata-postgres)       — postgres container name
#   PG_DB           (default governata)                — database name
set -uo pipefail
GOVERNATA_ROOT="${GOVERNATA_ROOT:-$HOME/work/a_Governata}"
PG_CONTAINER="${PG_CONTAINER:-governata-postgres}"
PG_DB="${PG_DB:-governata}"
TENANT="${1:-GOOGLE}"

API="http://localhost:8080/api/v1/privacy"
KC="http://localhost:8081/realms/governata/protocol/openid-connect/token"
STATE="$GOVERNATA_ROOT/governata-runtime/.governata-bootstrap-state"
ENVF="$GOVERNATA_ROOT/governata-runtime/.env"

command -v jq >/dev/null 2>&1 || { echo "ERROR: jq is required"; exit 1; }
[ -f "$ENVF" ]  || { echo "ERROR: runtime env not found: $ENVF (is the platform deployed?)"; exit 1; }
[ -f "$STATE" ] || { echo "ERROR: bootstrap state not found: $STATE"; exit 1; }
docker exec "$PG_CONTAINER" true 2>/dev/null || { echo "ERROR: postgres container '$PG_CONTAINER' not reachable"; exit 1; }

# ── auth (same boilerplate as seed-privacy-full.sh) ──────────────────────────
SECRET=$(grep -E "^KEYCLOAK_CLIENT_SECRET=" "$ENVF" | cut -d= -f2-)
source <(grep -E "GOVERNATA_BOOTSTRAP_${TENANT}_(KEYCLOAK_USER|KEYCLOAK_PASS|PLATFORM_ID)=" "$STATE")
U_VAR="GOVERNATA_BOOTSTRAP_${TENANT}_KEYCLOAK_USER"
P_VAR="GOVERNATA_BOOTSTRAP_${TENANT}_KEYCLOAK_PASS"
T_VAR="GOVERNATA_BOOTSTRAP_${TENANT}_PLATFORM_ID"
USER="${!U_VAR:-}"; PASS="${!P_VAR:-}"; TID="${!T_VAR:-}"
[ -z "$USER" ] && { echo "ERROR: tenant '$TENANT' not found in bootstrap state"; exit 1; }

TOK=$(curl -s "$KC" -d grant_type=password -d client_id=governata-web-ui \
  -d "client_secret=$SECRET" -d "username=$USER" -d "password=$PASS" \
  | sed -n 's/.*"access_token":"\([^"]*\)".*/\1/p')
[ -z "$TOK" ] && { echo "ERROR: could not get token for $USER"; exit 1; }

req() { # method path [json]  -> sets CODE + RESP
  local method="$1" path="$2" body="${3:-}" out
  if [ -n "$body" ]; then
    out=$(curl -s -w $'\n%{http_code}' -H "Authorization: Bearer $TOK" -H "X-Tenant-ID: $TID" \
      -H "Content-Type: application/json" -X "$method" "$API/$path" -d "$body")
  else
    out=$(curl -s -w $'\n%{http_code}' -H "Authorization: Bearer $TOK" -H "X-Tenant-ID: $TID" \
      -H "Content-Type: application/json" -X "$method" "$API/$path")
  fi
  CODE="${out##*$'\n'}"; RESP="${out%$'\n'*}"
}
jget() { printf '%s' "$RESP" | jq -r "(.data // .) | ${1}" 2>/dev/null; }
psql_q() { docker exec -i "$PG_CONTAINER" psql -U governata -d "$PG_DB" -qtAX "$@"; }

# ── locate the inventory system to hang the new datasets off ──────────────────
req GET "inventory/systems?aggregate=true"
SID=$(jget '(.list // .systems // .items // [])[0].id')
SCID=$(jget '(.list // .systems // .items // [])[0].service_catalog_id')
if [ -z "$SID" ] || [ "$SID" = "null" ]; then
  echo "ERROR: no inventory system found for tenant $TENANT."
  echo "  Run seed/setup-test-pii-source.sh + a discovery first, or create a system."
  exit 1
fi
TENANT_UUID=$(psql_q -c "SELECT tenant_id FROM privacy_system WHERE id='$SID';" | tr -d '[:space:]')
[ "$SCID" = "null" ] && SCID=""
echo "System: $SID   tenant: $TENANT_UUID   catalog: ${SCID:-<none>}"
echo

# ── table definitions ─────────────────────────────────────────────────────────
# One block per new table. Field spec per line, pipe-separated:
#   name | data_type | category | data_category | status | confidence | pk | nullable
# category empty = non-personal column (pending, no class).
declare -a TABLES=(transactions support_tickets insurance_claims employee_payroll marketing_contacts user_credentials)

fields_for() {
  case "$1" in
    transactions) cat <<'EOF'
id|int8|||pending|0|t|false
account_id|int8|||pending|0|f|false
amount|numeric|||pending|0|f|true
currency|text|||pending|0|f|true
card_number|text|PCI.CreditCard|pci|classified|0.97|f|true
billing_email|text|PII.Email|pii|classified|0.92|f|true
created_at|timestamptz|||pending|0|f|true
EOF
      ;;
    support_tickets) cat <<'EOF'
id|int8|||pending|0|t|false
customer_email|text|PII.Email|pii|classified|0.90|f|true
phone|text|PII.Phone|pii|reviewing|0.75|f|true
subject|text|||pending|0|f|true
body|text|PII.Generic|pii|reviewing|0.55|f|true
created_at|timestamptz|||pending|0|f|true
EOF
      ;;
    insurance_claims) cat <<'EOF'
id|int8|||pending|0|t|false
member_ssn|text|PII.SSN|pii|classified|0.95|f|true
patient_id|text|PHI.PatientID|phi|classified|0.90|f|true
diagnosis_notes|text|PII.Generic|pii|reviewing|0.50|f|true
claim_amount|numeric|||pending|0|f|true
created_at|timestamptz|||pending|0|f|true
EOF
      ;;
    employee_payroll) cat <<'EOF'
id|int8|||pending|0|t|false
employee_id|int8|||pending|0|f|false
iban|text|PII.BankAccount|pii|classified|0.93|f|true
salary|numeric|||pending|0|f|true
passport_no|text|SPI.Passport|spi|classified|0.90|f|true
date_of_birth|date|PII.DateOfBirth|pii|reviewing|0.70|f|true
EOF
      ;;
    marketing_contacts) cat <<'EOF'
id|int8|||pending|0|t|false
email|text|PII.Email|pii|classified|0.95|f|true
full_name|text|PII.Name|pii|reviewing|0.60|f|true
consent_given|bool|||pending|0|f|true
signup_ip|text|PII.Identifier|pii|reviewing|0.45|f|true
created_at|timestamptz|||pending|0|f|true
EOF
      ;;
    user_credentials) cat <<'EOF'
id|int8|||pending|0|t|false
username|text|||pending|0|f|true
password_hash|text|PII.Password|pii|classified|0.99|f|true
email|text|PII.Email|pii|classified|0.90|f|true
last_login|timestamptz|||pending|0|f|true
EOF
      ;;
  esac
}

# fetch existing dataset names once (via psql — robust vs. the API list's
# required-param quirks) so the run stays idempotent.
EXISTING=$(psql_q -c "SELECT name FROM privacy_dataset WHERE system_id='$SID';")

sqlval() { [ -z "$1" ] && printf 'NULL' || printf "'%s'" "$1"; }
numval() { [ -z "$1" ] || [ "$1" = "0" ] && printf 'NULL' || printf '%s' "$1"; }

scv=$(sqlval "$SCID")
CREATED=0; FILLED=0; SKIPPED=0
for tbl in "${TABLES[@]}"; do
  # Resolve the dataset id: reuse if the table already exists (created via the
  # API on a prior run), otherwise create it now.
  if printf '%s\n' "$EXISTING" | grep -qx "$tbl"; then
    DID=$(psql_q -c "SELECT id FROM privacy_dataset WHERE system_id='$SID' AND name='$tbl' LIMIT 1;" | tr -d '[:space:]')
    verb="exists"
  else
    body="{\"system_id\":\"$SID\",\"name\":\"$tbl\",\"dataset_type\":\"table\",\"schema_info\":{\"schema_name\":\"public\",\"table_name\":\"$tbl\"}}"
    req POST "inventory/datasets" "$body"
    if [[ ! "$CODE" =~ ^2 ]]; then
      echo "✗  $tbl — create failed ($CODE): $(printf '%s' "$RESP" | head -c 120)"; continue
    fi
    DID=$(jget '.dataset.id'); verb="created"; CREATED=$((CREATED+1))
  fi
  [ -z "$DID" ] || [ "$DID" = "null" ] && { echo "✗  $tbl — could not resolve dataset id"; continue; }

  # The API create leaves service_catalog_id NULL; datasets are catalogue-scoped
  # so without it the table is invisible in the Inventory list. Set it.
  [ -n "$SCID" ] && psql_q -c "UPDATE privacy_dataset SET service_catalog_id='$SCID' WHERE id='$DID' AND service_catalog_id IS NULL;" >/dev/null

  # Backfill fields only if the dataset has none yet (idempotent — a re-run
  # won't duplicate fields, but WILL repair a table left empty by a failed run).
  have=$(psql_q -c "SELECT count(*) FROM privacy_field WHERE dataset_id='$DID';" | tr -d '[:space:]')
  if [ "${have:-0}" -gt 0 ]; then
    echo "⏭  $tbl ($verb) — already has $have fields, leaving as-is"; SKIPPED=$((SKIPPED+1)); continue
  fi

  # NOTE: we insert only the STRUCTURAL columns (name, data_type, pk, nullable).
  # We deliberately do NOT set classification_category / data_category /
  # confidence here: a platform background job (the registry catch-up reconciler,
  # registry_catchup_classifications.go) periodically realigns
  # privacy_field.classification_* to the platform Concept Registry, keyed by
  # platform_asset_id. Hand-seeded fields have no registry entry, so any
  # classification we write is cleared back to 'pending' within seconds. The
  # honest, stable state is "field discovered, classification pending" — exactly
  # what a real source looks like before its first scan. (The category/dcat/conf
  # columns in fields_for() document what a scan *would* find.)
  rows=""
  while IFS='|' read -r name dtype cat dcat status conf pk nullable; do
    [ -z "${name:-}" ] && continue
    [ "$pk" = t ] && pk=true || pk=false   # spec uses t/f; Postgres bool literal
    rows+="  ('$DID','$name',$(sqlval "$dtype"),$pk,$nullable,'$TENANT_UUID',$scv,NOW(),NOW()),\n"
  done < <(fields_for "$tbl")
  rows="${rows%,\\n}"
  psql_q -c "INSERT INTO privacy_field
    (dataset_id,name,data_type,is_primary_key,nullable,tenant_id,service_catalog_id,created_at,updated_at)
    VALUES $(printf "$rows");" >/dev/null
  n=$(psql_q -c "SELECT count(*) FROM privacy_field WHERE dataset_id='$DID';" | tr -d '[:space:]')
  echo "✔  $tbl ($verb) — $n fields inserted"
  FILLED=$((FILLED+1))
done

echo
echo "Done. ✔ $CREATED tables created · ✔ $FILLED filled with fields · ⏭ $SKIPPED already populated"
TOTAL=$(psql_q -c "SELECT count(*) FROM privacy_dataset WHERE system_id='$SID';" | tr -d '[:space:]')
echo "Inventory now has $TOTAL tables under system $SID."
