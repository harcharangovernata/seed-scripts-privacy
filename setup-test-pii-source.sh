#!/usr/bin/env bash
# LEGACY LOCAL SETUP: retained for local development only.
# Use scripts/demo/privacy-demo.sh for remote plan/apply/verify.
# setup-test-pii-source.sh
#
# Stands up a throwaway PostgreSQL "PII source" on the Governata connectors'
# data network, seeded with realistic multi-table personal data, for testing
# the connector -> discovery -> classification -> inventory / DSAR flow.
#
# Idempotent: re-running recreates the container from scratch.
# The full-platform redeploy (STEP 0 nuke) removes this container, so re-run
# this afterwards to get the test source back.
#
# After running, configure a PostgreSQL connector in the UI with:
#   Host=pii-source  Port=5432  DB=customers_db  User=governata_ro  Pass=ro_pass123
set -euo pipefail

CONTAINER=pii-source
NETWORK=governata_data_net
DB=customers_db
ADMIN_USER=pii_admin
ADMIN_PASS=pii_pass123
RO_USER=governata_ro
RO_PASS=ro_pass123
PG_IMAGE=postgres:18-alpine

log() { printf '[pii-source] %s\n' "$*"; }

# The connectors module must be able to reach this DB by hostname, so it has
# to share the connectors' docker network.
if ! docker network inspect "$NETWORK" >/dev/null 2>&1; then
  echo "ERROR: docker network '$NETWORK' not found. Is the platform deployed?" >&2
  echo "       (run the full STEP 0-4 deploy first, then re-run this script)" >&2
  exit 1
fi

log "removing any existing '$CONTAINER' container..."
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true

log "starting postgres ($PG_IMAGE) on network '$NETWORK'..."
docker run -d --name "$CONTAINER" --network "$NETWORK" \
  -e POSTGRES_USER="$ADMIN_USER" -e POSTGRES_PASSWORD="$ADMIN_PASS" -e POSTGRES_DB="$DB" \
  "$PG_IMAGE" >/dev/null

log "waiting for readiness..."
until docker exec "$CONTAINER" pg_isready -U "$ADMIN_USER" -d "$DB" >/dev/null 2>&1; do sleep 1; done

# Per-instance connector containers are spawned onto governata_core_net (not the
# data net), so the source DB must also be reachable there. Attach to the other
# candidate networks too so the connector can resolve 'pii-source' regardless of
# which one it joins. Best-effort: ignore "already connected" / missing nets.
for net in governata_core_net governata_data_default; do
  docker network connect "$net" "$CONTAINER" >/dev/null 2>&1 && log "attached to $net" || true
done

log "seeding schema + data (4 tables, varied PII)..."
docker exec -i "$CONTAINER" psql -U "$ADMIN_USER" -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
-- customers: identity + contact + demographic PII
CREATE TABLE customers (
  id            BIGINT PRIMARY KEY,
  full_name     TEXT,
  email         TEXT,
  phone         TEXT,
  ssn           TEXT,
  date_of_birth DATE,
  home_address  TEXT,
  created_at    TIMESTAMPTZ DEFAULT now()
);
INSERT INTO customers (id, full_name, email, phone, ssn, date_of_birth, home_address) VALUES
 (1,'Alice Anderson','alice@example.com','+1-555-0101','123-45-6789','1988-03-12','12 Oak St, Springfield'),
 (2,'Bob Brown','bob@example.com','+1-555-0102','987-65-4321','1979-11-02','9 Pine Ave, Greendale'),
 (3,'Carol Clark','carol@example.com','+1-555-0103','555-12-3456','1992-07-25','4 Elm Rd, Lakeside'),
 (4,'David Diaz','david@example.com','+1-555-0104','222-33-4444','1985-01-19','77 Maple Ct, Rivertown'),
 (5,'Eve Evans','eve@example.com','+1-555-0105','888-77-6666','1990-09-30','51 Birch Ln, Hilltop');

-- accounts: financial PII (bank account / IBAN / routing)
CREATE TABLE accounts (
  id             BIGINT PRIMARY KEY,
  customer_id    BIGINT REFERENCES customers(id),
  account_number TEXT,
  iban           TEXT,
  routing_number TEXT,
  balance        NUMERIC(12,2)
);
INSERT INTO accounts (id, customer_id, account_number, iban, routing_number, balance) VALUES
 (1,1,'000123456789','GB29NWBK60161331926819','021000021',5210.55),
 (2,2,'000987654321','DE89370400440532013000','011000015',830.00),
 (3,3,'000555123456','FR1420041010050500013M02606','111000025',12044.10);

-- orders: payment-card PII (PCI)
CREATE TABLE orders (
  id          BIGINT PRIMARY KEY,
  customer_id BIGINT REFERENCES customers(id),
  order_date  DATE,
  amount      NUMERIC(10,2),
  credit_card TEXT,
  cvv         TEXT
);
INSERT INTO orders (id, customer_id, order_date, amount, credit_card, cvv) VALUES
 (1,1,'2026-01-15',129.99,'4111111111111111','123'),
 (2,2,'2026-02-02',58.40,'5500005555555559','456'),
 (3,4,'2026-03-21',999.00,'340000000000009','789');

-- employees: government-ID variety
CREATE TABLE employees (
  id          BIGINT PRIMARY KEY,
  full_name   TEXT,
  work_email  TEXT,
  national_id TEXT,
  passport    TEXT,
  salary      NUMERIC(10,2)
);
INSERT INTO employees (id, full_name, work_email, national_id, passport, salary) VALUES
 (1,'Frank Foster','frank@corp.example.com','NID-9921','X1234567',82000),
 (2,'Grace Green','grace@corp.example.com','NID-7741','Y7654321',91000);
SQL

log "creating read-only connector user '$RO_USER'..."
docker exec -i "$CONTAINER" psql -U "$ADMIN_USER" -d "$DB" -v ON_ERROR_STOP=1 <<SQL
CREATE USER $RO_USER WITH PASSWORD '$RO_PASS';
GRANT CONNECT ON DATABASE $DB TO $RO_USER;
GRANT USAGE ON SCHEMA public TO $RO_USER;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO $RO_USER;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO $RO_USER;
SQL

echo ""
log "DONE. Tables seeded:"
docker exec "$CONTAINER" psql -U "$ADMIN_USER" -d "$DB" -c "\dt"

cat <<INFO

=== Connector configuration (enter these in the UI) ===
  Type:     PostgreSQL
  Host:     $CONTAINER          (resolves from the connectors module on $NETWORK)
  Port:     5432
  Database: $DB
  Username: $RO_USER  (read-only)        [admin: $ADMIN_USER / $ADMIN_PASS]
  Password: $RO_PASS

  PII coverage: email, phone, ssn, date_of_birth, home_address, full_name,
                iban, account_number, routing_number, credit_card, cvv,
                national_id, passport
  DSAR test subjects (email): alice@example.com, bob@example.com, carol@example.com,
                              david@example.com, eve@example.com
INFO
