#!/usr/bin/env bash
# LEGACY LOCAL SEED: additive and not safe for deployed Demo tenants.
# Use scripts/demo/privacy-demo.sh for remote plan/apply/verify.
# seed-privacy-full.sh
#
# Broad legacy privacy-module seeder. It covers the entities and workflow
# versions that existed when this script was written; it is not an exhaustive
# contract for the current Privacy API.
#
# Covers: RoPA (+ structured recipients + cross-border transfers + DPO approve/publish) ·
#         DSAR (+ full lifecycle to completed) ·
#         DPIA (+ risks + mitigations + assess/approve/publish) · Consent (+ withdraw) ·
#         Notices · Steward finding validation · (optional) connector create + scan.
#
# Detail-tab data note: RoPA recipients + transfers are NOT separate endpoints —
# they are nested `recipient_list[]` / `transfers[]` fields on the RoPA create
# body, persisted as child rows (privacy_ropa_recipient / privacy_ropa_transfer).
# DPIA mitigations DO have their own endpoint (POST dpia/risks/:risk_id/mitigations).
# Cross-border recipients/transfers are placed on DRAFT activities only; the one
# published activity stays in-kingdom so it clears the transfer/TRA publish gates.
# (Incidents & Policies are intentionally NOT seeded — not used at the frontend.)
#
# Additive, not idempotent for RoPA/DSAR/DPIA (the API has no unique key on
# those) — run once per fresh deploy. Entities WITH a natural key (notices
# version, incident_id, consent subject_id) won't duplicate on re-run.
#
# Any entity whose endpoint is unlicensed / not wired / needs data that a local
# stack can't produce (e.g. findings need a real scan) reports a ⚠ SKIP with the
# HTTP code rather than failing — so the output tells you what the module really
# supports today.
#
# Usage:  ./seed-privacy-full.sh [TENANT_SLUG] [--with-connector]
#           TENANT_SLUG        default: GOOGLE
#           --with-connector   also create the privacy-demo connector (am_privacy_demo
#                              on am-postgres, overridable via PII_* env) + kick a scan
#                              (needs the connectors module deployed; best-effort)
set -uo pipefail
GOVERNATA_ROOT="${GOVERNATA_ROOT:-$HOME/work/a_Governata}"

# ── args ────────────────────────────────────────────────────────────────────
TENANT="GOOGLE"; WITH_CONNECTOR=0
for a in "$@"; do
  case "$a" in
    --with-connector) WITH_CONNECTOR=1 ;;
    --*)              echo "unknown flag: $a" >&2; exit 2 ;;
    *)                TENANT="$a" ;;
  esac
done

API="http://localhost:8080/api/v1/privacy"
CONN_API="http://localhost:8080/api/v1/connectors"
KC="http://localhost:8081/realms/governata/protocol/openid-connect/token"
STATE="$GOVERNATA_ROOT/governata-runtime/.governata-bootstrap-state"
ENVF="$GOVERNATA_ROOT/governata-runtime/.env"

command -v jq >/dev/null 2>&1 || { echo "ERROR: jq is required (id extraction + workflow chaining)"; exit 1; }
[ -f "$ENVF" ]  || { echo "ERROR: runtime env not found: $ENVF (is the platform deployed?)"; exit 1; }
[ -f "$STATE" ] || { echo "ERROR: bootstrap state not found: $STATE"; exit 1; }

# ── auth (same boilerplate as seed-privacy-demo-data.sh) ──────────────────────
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
echo "Seeding tenant $TENANT ($TID) via $API"
echo

# ── helpers ───────────────────────────────────────────────────────────────────
OK=0; WARN=0
CODE=""; RESP=""

req() { # method path [json] [base]  -> sets CODE + RESP
  local method="$1" path="$2" body="${3:-}" base="${4:-$API}" out
  if [ -n "$body" ]; then
    out=$(curl -s -w $'\n%{http_code}' -H "Authorization: Bearer $TOK" -H "X-Tenant-ID: $TID" \
      -H "Content-Type: application/json" -X "$method" "$base/$path" -d "$body")
  else
    out=$(curl -s -w $'\n%{http_code}' -H "Authorization: Bearer $TOK" -H "X-Tenant-ID: $TID" \
      -H "Content-Type: application/json" -X "$method" "$base/$path")
  fi
  CODE="${out##*$'\n'}"; RESP="${out%$'\n'*}"
}

jget() { printf '%s' "$RESP" | jq -r "(.data // .) | ${1}" 2>/dev/null; }  # unwrap gateway {"data":..} envelope

# step LABEL METHOD PATH [json] [base] — run + report ok/skip, leaves CODE/RESP set
step() {
  local label="$1"; shift
  req "$@"
  if [[ "$CODE" =~ ^2[0-9][0-9]$ ]]; then
    OK=$((OK+1));   printf '  ✔ %s (%s)\n' "$label" "$CODE"
  else
    WARN=$((WARN+1)); printf '  ⚠ %s (%s): %s\n' "$label" "$CODE" "$(printf '%s' "$RESP" | head -c 140 | tr '\n' ' ')"
  fi
}

# ── service catalogue (RoPA / DSAR / DPIA are catalogue-scoped) ───────────────
# The privacy module requires a service_catalog_id on RoPA / DSAR / DPIA creates.
# Fetch one from the tenant and inject it into those payloads.
req GET "service-catalogues" ""
SCID=$(jget '(.list // .catalogues // .service_catalogues // .items // [])[0].id')
if [ -n "$SCID" ] && [ "$SCID" != "null" ]; then
  echo "Using service_catalog_id: $SCID"
else
  SCID=""
  echo "⚠ WARNING: no service catalogue found — RoPA/DSAR/DPIA creates will 400"
  echo "  (they are catalogue-scoped). Create a service catalogue in the tenant first."
fi
echo

add_scid() { # inject "service_catalog_id" into a JSON object body (no-op if none)
  if [ -n "$SCID" ]; then printf '%s' "$1" | jq -c --arg sc "$SCID" '. + {service_catalog_id:$sc}'
  else printf '%s' "$1"; fi
}

# ── 1. RoPA (+ DPO approval workflow on the first one) ────────────────────────
echo "── RoPA activities ───────────────────────────────"
# To reach 'published', an activity must link a CURRENT privacy notice whose
# purpose EXACTLY matches the activity's (PDPL Art. 12). Mint one first.
ONBOARD_PURPOSE="Account creation and identity verification"
step "notice (covers onboarding)" POST notices \
  "{\"version\":$(date +%s),\"purpose\":\"$ONBOARD_PURPOSE\",\"effective_at\":\"2020-01-01T00:00:00Z\",\"notes\":\"seed: covers Customer Onboarding RoPA\"}"
NID=$(jget '.notice.id')

# First activity: fully specified + notice-linked so it can pass the publish gates.
# recipient_list = structured recipients (child rows). All in-kingdom here so the
# activity clears the cross-border transfer gate and can reach 'published'.
RBODY=$(add_scid "{\"name\":\"Customer Onboarding\",\"purpose\":\"$ONBOARD_PURPOSE\",\"legal_basis\":\"contract\",\"data_categories\":[\"PII.Email\",\"PII.Name\",\"PII.Phone\",\"PII.Address\"],\"data_subjects\":[\"customers\"],\"recipients\":[\"Internal CRM\"],\"recipient_list\":[{\"name\":\"Internal CRM\",\"scope\":\"in_kingdom\",\"recipient_type\":\"internal\",\"country\":\"SA\"},{\"name\":\"KYC Verification Service\",\"scope\":\"in_kingdom\",\"recipient_type\":\"processor\",\"country\":\"SA\"}],\"retention_period_days\":730,\"security_measures\":[\"encryption_at_rest\",\"encryption_in_transit\",\"rbac\",\"audit_logging\"]}")
if [ -n "$NID" ] && [ "$NID" != "null" ]; then RBODY=$(printf '%s' "$RBODY" | jq -c --arg n "$NID" '. + {privacy_notice_id:$n}'); fi
step "create ropa (notice-linked)" POST ropa "$RBODY"
ROPA1=$(jget '.activity.id')

# Additional activities (left as drafts). These carry the cross-border
# recipient_list + transfers so the RoPA Recipients and Transfers detail tabs
# have data. Drafts (not published) so the cross-border rows don't trip the
# publish-time transfer/TRA gates.
for body in \
  '{"name":"Payment Processing","purpose":"Process orders and settle card payments","legal_basis":"contract","data_categories":["PCI.CreditCard","PII.FinancialAccount"],"data_subjects":["customers"],"recipients":["Payment Gateway"],"recipient_list":[{"name":"Stripe Payments","scope":"cross_border","recipient_type":"processor","country":"US"},{"name":"Local Acquiring Bank","scope":"in_kingdom","recipient_type":"third_party_controller","country":"SA"}],"transfers":[{"destination_country":"US","transfer_mechanism":"scc","notes":"Card authorisation via Stripe under Standard Contractual Clauses"}]}' \
  '{"name":"Employee HR Records","purpose":"Payroll and statutory HR administration","legal_basis":"legal_obligation","data_categories":["PII.SSN","PII.Passport","PII.Email"],"data_subjects":["employees"],"recipient_list":[{"name":"GOSI","scope":"in_kingdom","recipient_type":"public_authority","country":"SA"},{"name":"Payroll Processor","scope":"in_kingdom","recipient_type":"processor","country":"SA"}]}' \
  '{"name":"Marketing Communications","purpose":"Send product updates and offers","legal_basis":"consent","data_categories":["PII.Email","PII.Name"],"data_subjects":["customers"],"recipient_list":[{"name":"Mailchimp","scope":"cross_border","recipient_type":"processor","country":"US"}],"transfers":[{"destination_country":"US","transfer_mechanism":"adequacy_decision","notes":"Email delivery platform hosted in the US"}]}'
do
  step "create ropa" POST ropa "$(add_scid "$body")"
done

if [ -n "$ROPA1" ] && [ "$ROPA1" != "null" ]; then
  echo "  → driving $ROPA1 through DPO approval workflow:"
  step "  ropa request-review" POST "ropa/$ROPA1/request-review" '{}'
  step "  ropa approve (DPO)"  POST "ropa/$ROPA1/approve" '{"status":"approved","comments":"seed: reviewed and approved"}'
  step "  ropa owner-accept"   POST "ropa/$ROPA1/owner-accept" '{"acknowledgement":"I accept the residual risk"}'
  step "  ropa publish (DPO)"  POST "ropa/$ROPA1/publish" '{"scope_summary":"seed published activity"}'
fi
echo

# ── 2. DSAR (+ one access case driven end-to-end to completed) ────────────────
echo "── DSAR cases ────────────────────────────────────"
DSAR_ACCESS=""
declare -a DSARS=(
  '{"request_type":"access","requester_name":"Alice Anderson","requester_email":"alice@example.com"}'
  '{"request_type":"erasure","requester_name":"Bob Brown","requester_email":"bob@example.com"}'
  '{"request_type":"portability","requester_name":"Carol Clark","requester_email":"carol@example.com"}'
  '{"request_type":"rectification","requester_name":"David Diaz","requester_email":"david@example.com"}'
)
for body in "${DSARS[@]}"; do
  step "create dsar" POST dsar "$(add_scid "$body")"
  case "$body" in *'"access"'*) [ -z "$DSAR_ACCESS" ] && DSAR_ACCESS=$(jget '.case.id') ;; esac
done

if [ -n "$DSAR_ACCESS" ] && [ "$DSAR_ACCESS" != "null" ]; then
  echo "  → driving $DSAR_ACCESS through the full DSAR lifecycle:"
  step "  add identity"          POST "dsar/$DSAR_ACCESS/identities" '{"identity_type":"email","identity_value":"alice@example.com"}'
  step "  verify identity"       POST "dsar/$DSAR_ACCESS/verify-identity" '{"verified":true}'
  step "  bootstrap tasks"       POST "dsar/$DSAR_ACCESS/tasks/bootstrap" ''
  step "  data-collection start" POST "dsar/$DSAR_ACCESS/data-collection/start" ''
  step "  data-collection done"  POST "dsar/$DSAR_ACCESS/data-collection/complete" ''
  step "  data-review approve"   POST "dsar/$DSAR_ACCESS/data-review/approve" '{"notes":"seed: reviewed, approved for release"}'
  step "  redaction-review done" POST "dsar/$DSAR_ACCESS/redaction-review/complete" '{"notes":"seed: no redactions required"}'
  step "  export"                POST "dsar/$DSAR_ACCESS/export" ''
  step "  fulfill"               POST "dsar/$DSAR_ACCESS/fulfill" ''
fi
echo

# ── 3. DPIA (+ risk / assess / approve / publish) ─────────────────────────────
echo "── DPIA assessments ──────────────────────────────"
step "create dpia" POST dpia "$(add_scid '{"name":"Payment Processing DPIA","description":"Risk assessment for storing and processing payment-card data (PCI)"}')"
DPIA1=$(jget '.case.id')
step "create dpia" POST dpia "$(add_scid '{"name":"Employee Data DPIA","description":"Assessment for processing employee SSN and passport identifiers"}')"
step "create dpia" POST dpia "$(add_scid '{"name":"Marketing Consent DPIA","description":"Lawful-basis and consent risk review for marketing communications"}')"

if [ -n "$DPIA1" ] && [ "$DPIA1" != "null" ]; then
  echo "  → driving $DPIA1 through the DPIA workflow:"
  step "  add risk"       POST "dpia/$DPIA1/risks" '{"description":"Payment-card data breach exposure","likelihood":3,"impact":4}'
  RISK1=$(jget '.risk.id')
  # Mitigations hang off a risk (POST dpia/risks/:risk_id/mitigations) — this is
  # what populates the DPIA Mitigations detail tab (privacy_dpia_mitigation).
  if [ -n "$RISK1" ] && [ "$RISK1" != "null" ]; then
    step "  add mitigation (implemented)"  POST "dpia/risks/$RISK1/mitigations" '{"description":"Tokenize PAN at ingress; store only last-4 in application DB","implementation_status":"implemented"}'
    step "  add mitigation (in progress)"  POST "dpia/risks/$RISK1/mitigations" '{"description":"Quarterly PCI-DSS ASV scan of the cardholder data environment","implementation_status":"in_progress"}'
    step "  add mitigation (planned)"      POST "dpia/risks/$RISK1/mitigations" '{"description":"Roll out field-level encryption to the analytics replica","implementation_status":"planned"}'
  fi
  step "  assess"         POST "dpia/$DPIA1/assess" '{"likelihood_score":3,"impact_score":4}'
  step "  approve (DPO)"  POST "dpia/$DPIA1/approve" ''
  step "  publish (DPO)"  POST "dpia/$DPIA1/publish" '{"scope_summary":"seed published DPIA"}'
fi
echo

# ── 4. Consent (+ one withdrawal) ─────────────────────────────────────────────
echo "── Consent records ───────────────────────────────"
step "create consent" POST consent '{"subject_id":"alice@example.com","subject_type":"customer","purpose":"marketing","legal_basis":"consent","policy_version":"v1","source":"web"}'
step "create consent" POST consent '{"subject_id":"bob@example.com","subject_type":"customer","purpose":"analytics","legal_basis":"consent","policy_version":"v1","source":"mobile"}'
step "create consent" POST consent '{"subject_id":"carol@example.com","subject_type":"customer","purpose":"marketing","legal_basis":"consent","policy_version":"v1","source":"web"}'
step "withdraw consent" POST consent/withdraw '{"subject_id":"carol@example.com","purpose":"marketing"}'
echo

# ── 5. Privacy notices (admin-only; version unique per tenant) ────────────────
echo "── Privacy notices ───────────────────────────────"
step "create notice v1" POST notices '{"version":1,"purpose":"marketing","effective_at":"2026-01-01T00:00:00Z","notes":"Initial marketing privacy notice"}'
step "create notice v2" POST notices '{"version":2,"purpose":"analytics","effective_at":"2026-06-01T00:00:00Z","notes":"Analytics processing notice"}'
echo

# ── 6. Steward finding validation (needs a real scan → best-effort) ──────────
echo "── Steward finding validation ────────────────────"
req GET "inventory/findings?limit=5" ""
FID=$(jget '(.list // .findings // .items // [])[0].id')
if [ -n "$FID" ] && [ "$FID" != "null" ]; then
  step "steward validate finding" PUT "inventory/findings/$FID/status" '{"status":"validated","notes":"seed: steward-confirmed classification"}'
else
  WARN=$((WARN+1))
  echo "  ⚠ SKIP no findings to steward — needs a completed scan (run --with-connector or the connectors module first)"
fi
echo

# ── 7. (optional) Connector create + scan — separate connectors service ───────
if [ "$WITH_CONNECTOR" = "1" ]; then
  # Target the am_privacy_demo source in governata_test_data (the reproducible,
  # server-hosted PII DB) by default. Overridable via env for the old throwaway
  # pii-source container or an off-box data host, e.g.:
  #   PII_HOST=pii-source PII_DB=customers_db PII_USER=governata_ro PII_PASS=ro_pass123 ...
  #   PII_HOST=<data-machine-ip> PII_PORT=15432 ...   (off-box am-postgres)
  PII_CONN_NAME="${PII_CONN_NAME:-privacy-demo}"
  PII_HOST="${PII_HOST:-am-postgres}"
  PII_PORT="${PII_PORT:-5432}"
  PII_DB="${PII_DB:-am_privacy_demo}"
  PII_USER="${PII_USER:-am_ro}"
  PII_PASS="${PII_PASS:-topRO#secretpassword}"
  PII_SSLMODE="${PII_SSLMODE:-disable}"
  echo "── Connector ($PII_CONN_NAME → $PII_HOST:$PII_PORT/$PII_DB) + scan ──"
  req GET "connector-types" "" "$CONN_API"
  if [[ "$CODE" =~ ^2 ]]; then
    # tolerant match: any type whose name/type/slug contains "postgres" (any case)
    CTID=$(printf '%s' "$RESP" | jq -r '(.data // .) | (.list // .connector_types // .connectorTypes // .items // .)[]? | select(((.name // .type // .slug // "") | ascii_downcase) | test("postgres")) | (.id // .connector_type_id)' 2>/dev/null | head -1)
    if [ -z "$CTID" ] || [ "$CTID" = "null" ]; then
      echo "  available connector-types: $(printf '%s' "$RESP" | jq -rc '[(.data // .) | (.list // .connector_types // .connectorTypes // .items // .)[]? | (.name // .type // .slug)]' 2>/dev/null)"
    fi
    if [ -n "$CTID" ] && [ "$CTID" != "null" ]; then
      CBODY=$(cat <<JSON
{"name":"$PII_CONN_NAME","connector_type":"postgresql","connector_type_id":"$CTID","direction":"source",
 "configuration":{"host":"$PII_HOST","port":$PII_PORT,"database":"$PII_DB","username":"$PII_USER","password":"$PII_PASS","sslmode":"$PII_SSLMODE"}}
JSON
)
      step "create connector" POST "unified-connectors" "$CBODY" "$CONN_API"
      CID=$(jget '.connector.id // .id')
      if [ -n "$CID" ] && [ "$CID" != "null" ]; then
        step "  start connector"  POST "unified-connectors/$CID/start" '{}' "$CONN_API"
        step "  discover/scan"     POST "unified-connectors/$CID/discover" '{}' "$CONN_API"
      fi
    else
      WARN=$((WARN+1)); echo "  ⚠ SKIP no 'postgresql' connector-type found"
    fi
  else
    WARN=$((WARN+1)); echo "  ⚠ SKIP connectors service not reachable at $CONN_API ($CODE)"
  fi
  echo
fi

# ── summary ───────────────────────────────────────────────────────────────────
echo "──────────────────────────────────────────────────"
echo "Done. ✔ $OK ok · ⚠ $WARN skipped/failed"
echo "(⚠ rows are expected where an entity is unlicensed, needs the DPO role,"
echo " or needs data a local stack can't produce — e.g. findings need a real scan.)"
