#!/usr/bin/env bash
# LEGACY LOCAL SETUP: retained for local development only.
# Use scripts/demo/privacy-demo.sh for remote plan/apply/verify.
# create-local-db.sh
#
# Creates a local PostgreSQL database in Docker, seeded with realistic
# multi-table personal data (PII), for pointing a Governata connector at and
# running REAL discovery/classification scans.
#
# Unlike setup-test-pii-source.sh this script:
#   • publishes a HOST PORT so you can connect from your machine (psql / GUI)
#     and hand out real host:port credentials, and
#   • does NOT require the platform to be deployed — it attaches to the
#     Governata docker networks only if they already exist.
#
# Idempotent: re-running recreates the container from scratch.
#
# Usage:
#   ./create-local-db.sh                 # defaults (see below)
#   PII_HOST_PORT=55555 ./create-local-db.sh
#   PII_DB=mysource PII_RO_USER=scanner PII_RO_PASS=s3cret ./create-local-db.sh
set -uo pipefail

# ── config (override via env) ────────────────────────────────────────────────
CONTAINER="${PII_CONTAINER:-pii-source}"
DB="${PII_DB:-customers_db}"
ADMIN_USER="${PII_ADMIN_USER:-pii_admin}"
ADMIN_PASS="${PII_ADMIN_PASS:-pii_pass123}"
RO_USER="${PII_RO_USER:-governata_ro}"
RO_PASS="${PII_RO_PASS:-ro_pass123}"
HOST_PORT="${PII_HOST_PORT:-55432}"          # host port -> container 5432
PG_IMAGE="${PII_PG_IMAGE:-postgres:18-alpine}"
# Docker networks the Governata connectors live on — attached if present.
GOVERNATA_NETS=(governata_data_net governata_core_net governata_data_default)

log() { printf '[local-db] %s\n' "$*"; }
die() { printf '[local-db] ERROR: %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || die "docker not found on PATH"
docker info >/dev/null 2>&1 || die "docker daemon not reachable (is Docker running?)"

# ── (re)create the container ─────────────────────────────────────────────────
log "removing any existing '$CONTAINER' container..."
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true

log "starting postgres ($PG_IMAGE), host port $HOST_PORT -> 5432..."
docker run -d --name "$CONTAINER" \
  -p "${HOST_PORT}:5432" \
  -e POSTGRES_USER="$ADMIN_USER" -e POSTGRES_PASSWORD="$ADMIN_PASS" -e POSTGRES_DB="$DB" \
  "$PG_IMAGE" >/dev/null || die "failed to start container (is host port $HOST_PORT already in use?)"

log "waiting for readiness..."
tries=0
until docker exec "$CONTAINER" pg_isready -U "$ADMIN_USER" -d "$DB" >/dev/null 2>&1; do
  sleep 1; tries=$((tries+1)); [ "$tries" -gt 60 ] && die "postgres did not become ready in 60s"
done

# ── attach to the Governata networks (best-effort) ───────────────────────────
attached=()
for net in "${GOVERNATA_NETS[@]}"; do
  if docker network inspect "$net" >/dev/null 2>&1; then
    docker network connect "$net" "$CONTAINER" >/dev/null 2>&1 && attached+=("$net") || true
  fi
done
if [ "${#attached[@]}" -gt 0 ]; then
  log "attached to: ${attached[*]} (in-docker connector can reach '$CONTAINER' by hostname)"
else
  log "no Governata docker networks found — reach it via host.docker.internal:$HOST_PORT instead"
fi

# ── schema + data ────────────────────────────────────────────────────────────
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
 (5,'Eve Evans','eve@example.com','+1-555-0105','888-77-6666','1990-09-30','51 Birch Ln, Hilltop'),
 (6,'Frank Ford','frank.ford@example.com','+1-555-0106','333-22-1111','1983-05-08','8 Cedar Way, Fairview'),
 (7,'Grace Gomez','grace.gomez@example.com','+1-555-0107','444-55-6677','1995-12-14','23 Walnut St, Brookline');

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
 (3,3,'000555123456','FR1420041010050500013M02606','111000025',12044.10),
 (4,6,'000111222333','NL91ABNA0417164300','026009593',2750.75);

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
 (3,4,'2026-03-21',999.00,'340000000000009','789'),
 (4,7,'2026-04-11',249.50,'4012888888881881','321');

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
 (2,'Grace Green','grace@corp.example.com','NID-7741','Y7654321',91000),
 (3,'Henry Hughes','henry@corp.example.com','NID-3310','Z1122334',77500);

-- support_tickets: free-text (unstructured) PII to exercise text classification
CREATE TABLE support_tickets (
  id         BIGINT PRIMARY KEY,
  customer_id BIGINT REFERENCES customers(id),
  subject    TEXT,
  body       TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
INSERT INTO support_tickets (id, customer_id, subject, body) VALUES
 (1,1,'Card declined','My card 4111 1111 1111 1111 was declined, call me at +1-555-0101.'),
 (2,3,'Update address','Please change my address to 4 Elm Rd, Lakeside. SSN on file 555-12-3456.');
SQL

# ── read-only connector user ─────────────────────────────────────────────────
log "creating read-only connector user '$RO_USER'..."
docker exec -i "$CONTAINER" psql -U "$ADMIN_USER" -d "$DB" -v ON_ERROR_STOP=1 <<SQL
DROP USER IF EXISTS $RO_USER;
CREATE USER $RO_USER WITH PASSWORD '$RO_PASS';
GRANT CONNECT ON DATABASE $DB TO $RO_USER;
GRANT USAGE ON SCHEMA public TO $RO_USER;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO $RO_USER;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO $RO_USER;
SQL

# ── summary ──────────────────────────────────────────────────────────────────
echo ""
log "DONE. Tables + row counts:"
docker exec "$CONTAINER" psql -U "$ADMIN_USER" -d "$DB" -tc \
  "SELECT relname, n_live_tup FROM pg_stat_user_tables ORDER BY relname;" 2>/dev/null \
  || docker exec "$CONTAINER" psql -U "$ADMIN_USER" -d "$DB" -c "\dt"

HOST_HINT="localhost"; docker info 2>/dev/null | grep -qi 'Operating System: Docker Desktop' && HOST_HINT="host.docker.internal"

cat <<INFO

=== Connector configuration ===
  Type:     PostgreSQL
  Database: $DB
  Username: $RO_USER   (read-only)     [admin: $ADMIN_USER / $ADMIN_PASS]
  Password: $RO_PASS

  ▸ If the connectors module runs in Docker (recommended):
      Host: $CONTAINER      Port: 5432
      (works only when this container is attached to a Governata network above)

  ▸ From the host, or if not on a shared network (Docker Desktop):
      Host: host.docker.internal    Port: $HOST_PORT     (connector in Docker)
      Host: localhost               Port: $HOST_PORT     (psql / GUI on your Mac)

  Quick verify from your Mac:
      psql "postgresql://$RO_USER:$RO_PASS@localhost:$HOST_PORT/$DB" -c '\dt'

  PII coverage: full_name, email, phone, ssn, date_of_birth, home_address,
                iban, account_number, routing_number, credit_card, cvv,
                national_id, passport, + free-text in support_tickets.body
  DSAR subjects (email): alice@, bob@, carol@, david@, eve@, frank.ford@, grace.gomez@example.com
INFO
