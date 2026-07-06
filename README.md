# seed/ — Privacy test-data seeding runbook

Scripts that populate a running Governata deployment with privacy test data
(RoPA, DSAR, DPIA, Consent, Notices, steward-validated findings) and drive
records through their real workflow states.

All commands below are run from the workspace root: `~/work/a_Governata`.

---

## ✅ Prerequisites (read before running)

| # | Requirement | Why | How to check |
|---|-------------|-----|--------------|
| 1 | **Platform deployed locally & running** | The seeders POST to the live API gateway — they do **not** stand up the platform | `curl -o /dev/null -w '%{http_code}\n' http://localhost:8080/api/v1/privacy/overview/statistics` → `403` (up, needs auth) or `200`. `000` = **down** |
| 2 | **Privacy module deployed** | Data goes into the privacy API | privacy container running (`docker ps \| grep privacy`) |
| 3 | **`jq` installed** | `seed-privacy-full.sh` uses it for id extraction + workflow chaining | `command -v jq` |
| 4 | **Runtime creds present** | Auth token is auto-sourced (zero config) | `~/work/a_Governata/governata-runtime/.env` and `.governata-bootstrap-state` exist |
| 5 | **Tenant bootstrapped** | Default is `GOOGLE` | tenant appears in `.governata-bootstrap-state` |
| 5b | **Tenant has ≥1 service catalogue** | RoPA / DSAR / DPIA are catalogue-scoped — creates 400 without a `service_catalog_id`. The seeder auto-fetches one | seeder prints `Using service_catalog_id: …`; if it warns none found, create a catalogue first |
| 6 | *(connector/scan only)* **connectors module deployed** | needed for `setup-test-pii-source.sh` and `--with-connector` | `docker network inspect governata_data_net` succeeds |

> **Do I need the full platform deployed?** — **Yes.** These scripts only *seed
> data into* a running deployment. To deploy first, follow the 7-step deploy
> runbook (STEP 0–5). Nothing here deploys anything.

**No manual auth needed** — token, tenant id, and client secret are sourced
automatically from the runtime. Default tenant is `GOOGLE`; pass another slug as
the first argument.

---

## 🚀 Commands

### Option A — one command via the harness (recommended)

Runs `setup-test-pii-source.sh` **and** the full seeder, with pass/fail summary:

```bash
bash governata-data-privacy/scripts/testing/privacy-test.sh seed
```

### Option B — run the scripts directly

```bash
# 1. (optional) Stand up the throwaway PII source DB for scans/discovery
seed/setup-test-pii-source.sh
#    → then add the pii-source connector in the UI (creds printed by the script)

# 2. Seed ALL privacy entities + drive their workflows (RoPA/DSAR/DPIA/Consent/Notices)
seed/seed-privacy-full.sh GOOGLE

# 2b. Same, but ALSO create the connector + kick a scan (needs connectors module)
seed/seed-privacy-full.sh GOOGLE --with-connector
```

### Option C — full server demo in one command

Brings up the reproducible `am_privacy_demo` scannable source (from
`governata_test_data`, replacing the throwaway `pii-source` container) **and** runs the
full seeder with the connector re-pointed at it — both lanes, in order:

```bash
seed/seed-privacy-server.sh GOOGLE
```

Requires the `am_privacy_demo` data to be generated once first (see the script header
for the `run.py` + `gen_spread.py` commands). Do **not** also run `amds register` for
`privacy_demo` afterwards — this wrapper's `--with-connector` already owns that connector.

### Seed a different tenant

```bash
seed/seed-privacy-full.sh <TENANT_SLUG>          # e.g. ACME
```

---

## 📜 The scripts

| Script | What it does | Needs |
|--------|--------------|-------|
| `seed-privacy-server.sh [TENANT]` | **Full server demo, one command.** Lane A: `make -C governata_test_data up-platform` (brings up `am_privacy_demo`). Lane B: runs `seed-privacy-full.sh --with-connector` re-pointed at `am_privacy_demo`. Single connector owner — don't also `amds register` privacy_demo | docker · `jq` · platform up · `am_privacy_demo` generated |
| `seed-privacy-full.sh [TENANT] [--with-connector]` | **Main seeder.** RoPA (+ structured recipients + cross-border transfers + DPO approve/publish) · DSAR (+full lifecycle→completed) · DPIA (+risk + mitigations + assess/approve/publish) · Consent (+withdraw) · Notices · steward finding validation · optional connector+scan (defaults to `am_privacy_demo`; override via `PII_*` env) | gateway up · `jq` |
| `seed-privacy-inventory-tables.sh [TENANT]` | Adds **more tables (datasets) to the Personal Data Inventory** tree (6 extra: `transactions`, `support_tickets`, `insurance_claims`, `employee_payroll`, `marketing_contacts`, `user_credentials`), each with a real column set. Datasets via API; columns via psql. **Field classification stays `pending`** — it's owned by the platform Concept Registry reconciler and only a real scan sets PII labels. Idempotent | gateway up · `jq` · psql container |
| `setup-test-pii-source.sh` | Stands up a throwaway `pii-source` Postgres (`customers_db`) with realistic PII across `customers/accounts/orders/employees`. Idempotent | `governata_data_net` network (connectors deployed) |
| `seed-privacy-demo-data.sh [TENANT]` | Original minimal seeder (4 RoPA, 4 DSAR, 3 DPIA — drafts only). Fallback; superseded by `-full` | gateway up |

> **Incidents & Policies are intentionally not seeded** (features not used at the
> frontend). Their endpoints exist — re-add sections to `seed-privacy-full.sh` if
> that changes.

---

## 🔎 Verify it worked

- **Script output** ends with `Done. ✔ N ok · ⚠ N skipped`. Each row prints
  `✔`/`⚠` with an HTTP code.
- **In the UI**: RoPA / DSAR / DPIA / Consent / Notices screens should now show
  rows, with the first RoPA/DPIA **approved+published** and the access DSAR
  **completed**. Detail tabs are populated too: RoPA **Recipients** (in-kingdom +
  cross-border) and **Transfers** (SCC / adequacy-decision), and DPIA
  **Mitigations** (planned / in_progress / implemented).
- **Via API**:
  ```bash
  bash governata-data-privacy/scripts/testing/privacy-test.sh api read
  ```

---

## 🩹 Troubleshooting

| Symptom | Cause → fix |
|---------|-------------|
| `ERROR: runtime env not found` / `bootstrap state not found` | Platform not deployed / wrong root. Deploy first; ensure `~/work/a_Governata/governata-runtime/` exists |
| Every row `⚠ 000` | Gateway down — platform not running (check prereq #1) |
| `⚠ 401` on everything | Token failed — tenant not bootstrapped, or Keycloak (`:8081`) down |
| RoPA/DPIA `approve`/`publish` → `⚠ 403` | Seeding user lacks the **DPO role**. Creates still succeed; only the workflow steps skip |
| Notices → `⚠ 409` | Notice `version` already exists (re-run) — harmless |
| RoPA/DSAR/DPIA create → `⚠ 400 service_catalog_id required` | Tenant has no service catalogue for the seeder to attach. Create one first (RoPA/DSAR/DPIA are catalogue-scoped) |
| RoPA `request-review` → `⚠ 422` (notice / security_measures) | Handled by the seeder: it mints a purpose-matching current notice and uses valid `security_measures` enum values. If you edit those payloads, keep the notice `purpose` == activity `purpose` and use enum values (`encryption_at_rest`, `rbac`, …) |
| Steward section `⚠ SKIP no findings` | Findings need a **completed scan**. Run `--with-connector` (or the connectors module + a real scan) first |
| `ERROR: jq is required` | `brew install jq` |

---

## ⚠️ Notes & limits

- **Additive, run once per fresh deploy.** RoPA/DSAR/DPIA have no API DELETE, so
  re-running adds duplicates. Keyed entities (notice `version`, consent
  `subject_id`) don't duplicate. **No `--clean` teardown** — a real one needs raw
  `psql` against the shared DB, deliberately not shipped.
- **Two approval types, both seeded:** *DPO approval* = RoPA/DPIA `approve` verb
  (needs DPO role); *steward approval* = validating a detection **finding**
  (`PUT /inventory/findings/:id/status`). Different endpoints.
- **Local scan caveat:** local pii-source scans currently fail, so the steward
  section and `--with-connector` discovery may SKIP even when wired.

## Related platform seeds (live in their own repos — not here)

| Script | Location | Note |
|--------|----------|------|
| `seed-database.sh` | `governata-test-scripts/` | Enterprise Postgres seed for DQ + privacy + MDM. Standalone |
| `seed_demo_reference_data.go` | `governata-test-scripts/magefiles/` | `mage` target; Go package file — run via `mage` |
