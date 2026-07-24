#!/usr/bin/env bash
# LEGACY LOCAL SEED: retained for local development only.
# Use scripts/demo/privacy-demo.sh for remote plan/apply/verify.
# seed-privacy-demo-data.sh
#
# Seeds demo RoPA activities, DSAR cases and DPIA assessments into the Privacy
# module via its authenticated API, so the RoPA / DSAR / DPIA screens have data
# after a fresh deployment. Idempotent-ish: re-running adds more rows (the API
# has no natural unique key on these), so run once per fresh deploy.
#
# Usage:  ./seed-privacy-demo-data.sh [TENANT_SLUG]   (default: GOOGLE)
set -uo pipefail
GOVERNATA_ROOT="$HOME/work/a_Governata"
TENANT="${1:-GOOGLE}"
API="http://localhost:8080/api/v1/privacy"
KC="http://localhost:8081/realms/governata/protocol/openid-connect/token"
STATE="$GOVERNATA_ROOT/governata-runtime/.governata-bootstrap-state"
ENVF="$GOVERNATA_ROOT/governata-runtime/.env"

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
echo "Seeding tenant $TENANT ($TID)..."

post() { # $1=path  $2=json
  local out; out=$(curl -s -H "Authorization: Bearer $TOK" -H "X-Tenant-ID: $TID" \
    -H "Content-Type: application/json" -X POST "$API/$1" -d "$2")
  if echo "$out" | grep -q '"error"'; then echo "  ✘ $1: $(echo "$out" | head -c 160)"; else echo "  ✔ $1 ok"; fi
}

echo "RoPA activities:"
post ropa '{"name":"Customer Onboarding","purpose":"Account creation and identity verification","legal_basis":"contract","data_categories":["PII.Email","PII.Name","PII.Phone","PII.Address"],"data_subjects":["customers"],"recipients":["Internal CRM"]}'
post ropa '{"name":"Payment Processing","purpose":"Process orders and settle card payments","legal_basis":"contract","data_categories":["PCI.CreditCard","PII.FinancialAccount"],"data_subjects":["customers"],"recipients":["Payment Gateway"]}'
post ropa '{"name":"Employee HR Records","purpose":"Payroll and statutory HR administration","legal_basis":"legal_obligation","data_categories":["PII.SSN","PII.Passport","PII.Email"],"data_subjects":["employees"]}'
post ropa '{"name":"Marketing Communications","purpose":"Send product updates and offers","legal_basis":"consent","data_categories":["PII.Email","PII.Name"],"data_subjects":["customers"]}'

echo "DSAR cases:"
post dsar '{"request_type":"access","requester_name":"Alice Anderson","requester_email":"alice@example.com"}'
post dsar '{"request_type":"erasure","requester_name":"Bob Brown","requester_email":"bob@example.com"}'
post dsar '{"request_type":"portability","requester_name":"Carol Clark","requester_email":"carol@example.com"}'
post dsar '{"request_type":"rectification","requester_name":"David Diaz","requester_email":"david@example.com"}'

echo "DPIA assessments:"
post dpia '{"name":"Payment Processing DPIA","description":"Risk assessment for storing and processing payment-card data (PCI)"}'
post dpia '{"name":"Employee Data DPIA","description":"Assessment for processing employee SSN and passport identifiers"}'
post dpia '{"name":"Marketing Consent DPIA","description":"Lawful-basis and consent risk review for marketing communications"}'

echo "Done."
