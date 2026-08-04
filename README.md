# Privacy Playwright Tests

Remote-safe desired-state setup and live Playwright verification for the Governata Privacy demo. The supported entrypoint is `scripts/demo/privacy-demo.sh`; it replaces the repository's original seed-only workflow for deployed demo environments.

The harness:

- logs in through the deployed UI as the supplied user;
- plans every write without mutating the tenant;
- creates three Inventory systems, five datasets, realistic findings, Notices, RoPAs, DPIAs, and DSARs through public Privacy APIs;
- uses valid forward workflow transitions and keeps Privacy Settings read-only;
- verifies Overview, Inventory, RoPA, DSAR, DPIA, and Settings in Chromium at 1440×900;
- fails closed on target drift, ambiguous matches, missing recovery evidence, or loss of the writer reservation;
- proves an idempotent second run with `--expect-no-changes`.

## Purpose

Use this repository to prepare and verify a realistic Governata Privacy demo without relying on direct database writes or an unsafe collection of one-off seed commands. It has two jobs:

1. Reconcile a dedicated demo tenant to the versioned desired state in [`manifests/privacy-demo-v1.json`](manifests/privacy-demo-v1.json).
2. Prove that the deployed Privacy APIs and the six operator-facing screens agree with that desired state.

The result is a repeatable demo dataset, an auditable plan/apply record, six browser screenshots, and a final proof that running the reconciliation again would make no changes.

```text
platform-free checks
        |
        v
read-only plan -> operator inspection -> guarded apply -> API/UI verification
                                                        |
                                                        v
                                             zero-action second plan
```

## When to use these tests

Run the full workflow:

- after deploying or upgrading the Governata Privacy module;
- before a customer demonstration, acceptance session, or release rehearsal;
- after changes to Inventory, RoPA, DSAR, DPIA, Notices, Settings, authentication, routing, or workflow transitions;
- when validating a fresh disposable demo tenant;
- when you need API truth and UI presentation checked together;
- when you need evidence that the scripted setup is repeatable and produces no duplicate records.

Do not run `apply`:

- against a production tenant or a tenant containing user-owned Privacy records;
- without a tested reset/reprovision procedure;
- while another person or automation can write to the same tenant;
- when the target uses HTTP instead of HTTPS, except an explicitly enabled localhost test;
- as a replacement for connector provisioning, discovery, or platform deployment.

`plan`, `verify`, and `ci` are non-business-mutating operations. `apply` creates and advances demo records and therefore requires the explicit reset and writer-reservation contracts described below.

## Repeat this process for a new deployment

Use this runbook whenever a new Governata deployment or replacement demo server needs the same Privacy dataset. The detailed command reference appears later in [How to run the full deployed-server test](#how-to-run-the-full-deployed-server-test).

### 1. Collect the deployment handover information

Record these values before opening the write window:

| Information | Example or source |
| --- | --- |
| Governata UI URL | `https://new-demo.example.com/` |
| SSH target and private-key path | Required only when the UI or Privacy health endpoint is reachable through SSH. |
| Demo tenant UUID | The tenant selected by the login account. |
| Demo admin login | An `admin` or `super_admin` user that can publish DPO workflows. |
| Existing server password | The current unchanged login password, entered into a mode-0600 file outside the repository. Never place it in a command, README, or environment variable. |
| Service catalogue UUID | The catalogue to receive the Privacy data. |
| Reset/reprovision evidence | The approved procedure, recent rehearsal timestamp, and evidence URI used in the reset contract. |
| Exclusive writer window | Owner, reservation ID, target hostname, and expiration time. |
| Deployment version or health route | Normally read from the Privacy health response. |
| Backup and restore evidence | Required by the deployment owner before writing to a persistent final-demo server. The harness does not create or restore backups. |

Decide which server condition applies:

- **Fresh dedicated demo deployment:** use strict mode. Reset/reprovision it to the documented clean baseline before planning.
- **Persistent demo deployment with unrelated Privacy records:** take and restore-test an approved backup, then set `DEMO_ALLOW_UNMANAGED_RECORDS=1`. The harness leaves unrelated top-level records alone, but refuses stable-identity collisions.
- **Production or customer-owned tenant:** do not run `apply`.

### 2. Prepare the test runner

Clone or update this repository on the machine that will run the tests, then run:

```bash
npm ci
npx playwright install chromium
scripts/testing/privacy-test.sh ci
```

On a fresh Ubuntu test runner, use `npx playwright install --with-deps chromium` so the operating-system dependencies are installed too. Do not continue until `ci` passes.

### 3. Use the existing server login without resetting its password

The harness never resets, changes, or provisions the server account password. The local password file only supplies the account's existing password to the real UI login.

Copy the existing password into an owner-only local file outside the repository:

```bash
export PRIVACY_DEMO_SECRET_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/governata/privacy-demo"
install -d -m 700 "$PRIVACY_DEMO_SECRET_DIR"
install -m 600 /dev/null "$PRIVACY_DEMO_SECRET_DIR/password"
read -rsp "Demo account password: " PRIVACY_DEMO_PASSWORD
printf '%s\n' "$PRIVACY_DEMO_PASSWORD" > "$PRIVACY_DEMO_SECRET_DIR/password"
unset PRIVACY_DEMO_PASSWORD
echo
```

Export the new deployment's values in the same shell that will run the harness:

```bash
export DEMO_WEB_URL="https://new-demo.example.com/"
export DEMO_USER="privacy-demo@example.com"
export DEMO_PASSWORD_FILE="$PRIVACY_DEMO_SECRET_DIR/password"
export DEMO_TENANT_ID="00000000-0000-0000-0000-000000000000"
export DEMO_SERVICE_CATALOGUE_ID="11111111-1111-1111-1111-111111111111"
```

If this is an approved persistent demo server containing unrelated records, also export:

```bash
export DEMO_ALLOW_UNMANAGED_RECORDS=1
```

Do not reset the server password as part of this workflow. If the account cannot log in, stop and have the platform owner provide a different working account or resolve the authentication problem through the platform's normal access-management process.

### 4. Establish access when the deployment is SSH-only

Skip this step when the HTTPS UI and Privacy health endpoint are directly reachable. Otherwise establish the localhost web tunnel and read-only health relay in [SSH-only access](#ssh-only-access-establish-the-web-tunnel-and-live-health-relay), keep that shell open, and use the localhost URLs shown there.

When a tunnel is used, the writer reservation's `targetHost` must equal the hostname in `DEMO_WEB_URL`, normally `127.0.0.1`. Put the actual server identity in the contract's operational evidence, not in `targetHost`.

### 5. Prepare the safety contracts

Create or update the reset contract and short-lived writer reservation exactly as described in [Reset and writer contracts](#reset-and-writer-contracts):

```bash
[ -e "$PRIVACY_DEMO_SECRET_DIR/reset-contract.json" ] ||
  install -m 600 /dev/null "$PRIVACY_DEMO_SECRET_DIR/reset-contract.json"
[ -e "$PRIVACY_DEMO_SECRET_DIR/writer-reservation.json" ] ||
  install -m 600 /dev/null "$PRIVACY_DEMO_SECRET_DIR/writer-reservation.json"

export DEMO_RESET_CONTRACT="$PRIVACY_DEMO_SECRET_DIR/reset-contract.json"
export DEMO_WRITER_RESERVATION="$PRIVACY_DEMO_SECRET_DIR/writer-reservation.json"
```

The reset rehearsal must be no more than 90 days old. The reservation must identify this tenant and target hostname and remain valid for the whole plan/apply window. One operator or automation owns that window; all other writers must be paused.

For a persistent final-demo server, complete the deployment owner's backup and restore verification before proceeding. Contract files are evidence and coordination controls; they do not reset, back up, or lock the remote platform by themselves.

### 6. Plan, inspect, apply, and verify

Create a unique evidence directory:

```bash
PRIVACY_DEMO_RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)"
export PRIVACY_DEMO_RESULTS_DIR="$PWD/test-results/privacy-demo/$PRIVACY_DEMO_RUN_ID"
mkdir -p "$PRIVACY_DEMO_RESULTS_DIR"
```

Generate and inspect the read-only plan:

```bash
scripts/testing/privacy-test.sh plan \
  --out "$PRIVACY_DEMO_RESULTS_DIR/plan.json"

jq '.actions | length' "$PRIVACY_DEMO_RESULTS_DIR/plan.json"
jq -r '.actions[] | [.id, (.phase | tostring), .kind, .description] | @tsv' \
  "$PRIVACY_DEMO_RESULTS_DIR/plan.json"
```

Confirm that the target, catalogue, and actions are correct. Derive the exact confirmation hostname and apply the saved plan:

```bash
PRIVACY_DEMO_TARGET_HOST="$(node -p 'new URL(process.argv[1]).hostname' "$DEMO_WEB_URL")"

scripts/testing/privacy-test.sh apply \
  --plan "$PRIVACY_DEMO_RESULTS_DIR/plan.json" \
  --confirm-host "$PRIVACY_DEMO_TARGET_HOST" \
  --confirm-tenant "$DEMO_TENANT_ID" \
  --confirm-demo-tenant "$DEMO_TENANT_ID"
```

Run API and Chromium verification:

```bash
scripts/testing/privacy-test.sh verify
```

### 7. Prove idempotence without overwriting the first-run evidence

Use a separate result directory for the second plan so the original `apply.json`, screenshots, and reports remain intact:

```bash
export PRIVACY_DEMO_PRIMARY_RESULTS_DIR="$PRIVACY_DEMO_RESULTS_DIR"
export PRIVACY_DEMO_RESULTS_DIR="$PRIVACY_DEMO_PRIMARY_RESULTS_DIR/idempotence"
mkdir -p "$PRIVACY_DEMO_RESULTS_DIR"

scripts/testing/privacy-test.sh plan \
  --out "$PRIVACY_DEMO_RESULTS_DIR/plan.json"

jq '.actions | length' "$PRIVACY_DEMO_RESULTS_DIR/plan.json"
```

The result must be `0`. Enforce it through the guarded apply path:

```bash
scripts/testing/privacy-test.sh apply \
  --plan "$PRIVACY_DEMO_RESULTS_DIR/plan.json" \
  --confirm-host "$PRIVACY_DEMO_TARGET_HOST" \
  --confirm-tenant "$DEMO_TENANT_ID" \
  --confirm-demo-tenant "$DEMO_TENANT_ID" \
  --expect-no-changes
```

Restore the primary evidence path when finished:

```bash
export PRIVACY_DEMO_RESULTS_DIR="$PRIVACY_DEMO_PRIMARY_RESULTS_DIR"
unset PRIVACY_DEMO_PRIMARY_RESULTS_DIR
```

### 8. Preserve evidence and close the write window

Keep the primary run directory and its `idempotence/` child together. Review `plan.json`, `apply.json`, `verify.json`, the Playwright reports, and six screenshots. Then expire or release the external writer reservation, remove the local password file according to your credential-handling policy, and stop any SSH tunnel or health relay.

Use this rerun decision table:

| Situation | Safe next action |
| --- | --- |
| Brand-new deployment or reprovisioned tenant | Run the complete workflow with a fresh results directory, contracts, reservation, and plan. |
| Existing populated demo server needs a health check | Run `ci`, then `verify`; do not run `apply` merely to check it. |
| Desired-state manifest changed | Acquire a new writer window, create a fresh plan, inspect it, then apply and verify. |
| Apply stopped partway through | Rerun the same apply command only when the plan and all target bindings remain unchanged; see [Recovery and reruns](#recovery-and-reruns). |
| Plan expired, reservation changed, or another writer changed state | Create a fresh reservation and plan. Do not reuse or edit the old plan. |
| Deployment was upgraded in place | Run `verify` first. Generate a new plan only if the approved demo data must be reconciled. |

## Command model

| Command | Contacts deployment | Writes Privacy business data | Purpose |
| --- | --- | --- | --- |
| `scripts/testing/privacy-test.sh ci` | No | No | Type-checks the harness and runs unit, fake-server, security, and shell tests. |
| `scripts/testing/privacy-test.sh plan --out <file>` | Yes | No | Logs in through the UI, checks deployment prerequisites, reads current server state, and saves the exact proposed actions. |
| `scripts/testing/privacy-test.sh apply --plan <file> ...` | Yes | Yes | Revalidates the target and executes an approved, unexpired plan serially. |
| `scripts/testing/privacy-test.sh verify` | Yes | No | Verifies the desired API state and all six Privacy screens in headless Chromium. |
| `scripts/testing/privacy-test.sh policies-v1 ...` | Yes | Yes, retained | Serially creates and verifies Masking, Retention, and Access policies, negative API boundaries, runtime behavior, and scoped UI presentation. Created policies are intentionally retained for manual inspection. |
| `scripts/testing/privacy-test.sh demo-unit` | No | No | Alias for the platform-free local test suite. |

For deployed environments, use `scripts/testing/privacy-test.sh` as the operator entrypoint. It delegates to `scripts/demo/privacy-demo.sh`, which owns authentication cleanup, local locking, artifact placement, and secret scanning.

Apply option reference:

| Option | Meaning |
| --- | --- |
| `--plan <path>` | Existing saved plan inside `PRIVACY_DEMO_RESULTS_DIR`. |
| `--confirm-host <hostname>` | Must exactly equal the hostname in `DEMO_WEB_URL`. |
| `--confirm-tenant <uuid>` | Must exactly equal the authenticated tenant. |
| `--confirm-demo-tenant <uuid>` | Second explicit declaration that the selected tenant is disposable demo scope. |
| `--expect-no-changes` | Requires the saved plan to contain zero actions and stops before writes otherwise. |

`plan` accepts `--out <path>`, which must be inside `PRIVACY_DEMO_RESULTS_DIR`. `verify` accepts no positional options.

### Policies V1 acceptance

Run Policies V1 only inside the same protected demo-tenant write window required by `apply`. It requires the reset contract, writer reservation, explicit catalogue, and all three target confirmations:

```bash
POLICIES_V1_RUN_ID="$(date -u +policies_%Y%m%dT%H%M%SZ)"
# A role that exists in Core for the selected tenant. It is intentionally not
# guessed by the test; a stale or made-up role must fail closed.
export DEMO_POLICY_ACCESS_ROLE="TenantARoleAnalyst"

scripts/testing/privacy-test.sh policies-v1 \
  --run-id "$POLICIES_V1_RUN_ID" \
  --confirm-host "$PRIVACY_DEMO_TARGET_HOST" \
  --confirm-tenant "$DEMO_TENANT_ID" \
  --confirm-demo-tenant "$DEMO_TENANT_ID"
```

The command writes only policies carrying that run marker and records every returned policy ID in a protected ownership ledger. It intentionally does not delete those policies: the validated definitions and runtime artifacts remain available for manual inspection after the run. Always use a fresh run ID. Reusing a ledger that already owns policies fails before mutation so an earlier run cannot be changed or cleaned up accidentally. Keep the ledger with the test evidence; it is the durable record of every created policy ID.

The acceptance suite covers category-scoped and field-only policy definitions, template validation, optimistic locking, Core acknowledgements for Access and Masking, an actual masking run plus its idempotency replay, and Retention's fail-closed adapter boundary. `DEMO_POLICY_ACCESS_ROLE` must be an authoritative Core role configured for the target tenant; the suite refuses a guessed role because that would make an Access “success” meaningless. A direct allow/deny assertion at every consuming module remains a separate contract test: it needs two real caller identities with the same source-data permission but different Core roles.

## Install and platform-free checks

Node.js 22 or newer is required.

```bash
npm ci
npx playwright install chromium
npm run demo-unit
```

`demo-unit` runs the dedicated TypeScript compiler gate, unit and fake-server tests, Bash syntax checks, ShellCheck when installed, and authentication-cleanup checks. It does not contact a Governata deployment. CI invokes the same suite through `scripts/testing/privacy-test.sh ci`.

On an Ubuntu server, install Chromium and its operating-system dependencies with:

```bash
npx playwright install --with-deps chromium
```

## Deployed-platform prerequisites

Before running `plan`, confirm all of the following:

- `DEMO_WEB_URL` is reachable from the machine running the tests and uses HTTPS.
- The target is a dedicated demo tenant that can be reset without affecting production or customer data.
- The demo account can log in through the real deployed UI and carries `admin` or `super_admin`; workflow publication must also be DPO-capable.
- Privacy Inventory, Notices, RoPA, DSAR, DPIA, and Settings features are enabled for the tenant.
- The Organization Profile is complete. Published sensitive processing also requires registered NDGP status and a registration ID.
- Exactly one service catalogue is visible, or `DEMO_SERVICE_CATALOGUE_ID` identifies the intended catalogue.
- The connector-backed subject-data adapter reports available through `GET /api/v1/privacy/connector-status`. The completed and review-stage DSAR examples need it.
- The tenant is at the expected clean baseline. The planner refuses unmanaged or duplicate Privacy records rather than adopting them.
- A deployment owner has provided the reset and writer-reservation contracts described below.

The harness does not deploy Governata, create a tenant, create connectors, import connector credentials, run discovery, or execute the reset procedure. Those are platform-operator responsibilities.

## Runtime configuration

Create the password file outside the repository and make it owner-readable only. This file stores the existing login password for the duration of the run; creating it does not reset or change the server password. Never put the password or token on the command line.

The following example creates it without storing the password in shell history. Replace `/secure/privacy-demo` with an owner-only location available on the test runner:

```bash
install -d -m 700 /secure/privacy-demo
install -m 600 /dev/null /secure/privacy-demo/password

read -rsp "Demo account password: " PRIVACY_DEMO_PASSWORD
printf '%s\n' "$PRIVACY_DEMO_PASSWORD" > /secure/privacy-demo/password
unset PRIVACY_DEMO_PASSWORD
echo
```

```bash
export DEMO_WEB_URL="https://demo.example.com"
export DEMO_USER="privacy-demo@example.com"
export DEMO_PASSWORD_FILE="/secure/privacy-demo/password"
export DEMO_TENANT_ID="00000000-0000-0000-0000-000000000000"
```

Required deployment variables:

| Variable | Required for | Purpose |
| --- | --- | --- |
| `DEMO_WEB_URL` | `plan`, `apply`, `verify` | HTTPS origin of the deployed Governata UI. |
| `DEMO_USER` | Remote `plan`, `apply`, `verify` | Real UI login account used for both API and browser checks. |
| `DEMO_PASSWORD_FILE` | Remote `plan`, `apply`, `verify` | Mode-0600 file containing only the account password. |
| `DEMO_TENANT_ID` | Remote execution | Exact dedicated demo-tenant UUID; compared with the authenticated token when present. |
| `DEMO_RESET_CONTRACT` | `apply` | Path to the rehearsed reset/reprovision evidence contract. |
| `DEMO_WRITER_RESERVATION` | `apply` | Path to the active cross-machine writer reservation. |

Optional variables:

| Variable | Purpose |
| --- | --- |
| `DEMO_API_URL` | Privacy API base. Defaults to `/api/v1/privacy/` on `DEMO_WEB_URL`. |
| `DEMO_HEALTH_URL` | Privacy health endpoint. Defaults to `health` under `DEMO_API_URL`. |
| `DEMO_SERVICE_CATALOGUE_ID` | Required when the user can see more than one catalogue. |
| `DEMO_DEPLOYMENT_VERSION` | Explicit version only when the health response cannot expose one. |
| `DEMO_PLAN_TTL_MINUTES` | Saved-plan lifetime from 1–60 minutes; default 15. |
| `PRIVACY_DEMO_MANIFEST` | Alternate versioned manifest; default `manifests/privacy-demo-v1.json`. |
| `PRIVACY_DEMO_RESULTS_DIR` | Explicit result directory. The wrapper otherwise creates a per-run directory. |
| `DEMO_ALLOW_HTTP_LOCALHOST=1` | Allows HTTP only for localhost development. Remote HTTP is always refused. |
| `DEMO_ALLOW_CROSS_ORIGIN_API=1` | Explicitly allows a separately hosted HTTPS API or health endpoint. Credentials are sent only to `DEMO_API_URL`'s origin. |
| `DEMO_ALLOW_UNMANAGED_RECORDS=1` | Coexistence mode for an existing demo-only tenant. Unrelated top-level records are left untouched; collisions with manifest identities still fail. Default is strict exclusive ownership. |
| `DEMO_CONFIRM_SETTINGS_VALIDATE_READ_ONLY=1` | Enables `POST /settings/validate` only after the deployment owner confirms that endpoint is side-effect-free. The default uses GET/schema checks only. |

The wrapper manages `PRIVACY_DEMO_AUTH_STATE` internally. Do not point it at a persistent or shared authentication file.

`DEMO_ACCESS_TOKEN_FILE` exists only for controlled localhost plan/apply tests. Remote plan, apply, and all verification use the real UI login.

The Playwright authentication state is created in an owner-only temporary directory, never placed in results, and removed on success, failure, or signal.

The completed and in-review DSAR examples require the deployment's connector-backed subject-data adapter to be available. Planning checks `GET /connector-status` and fails before any business write when it is unavailable. The harness does not create connectors, import connector credentials, or run discovery.

## Reset and writer contracts

Remote `apply` is disabled unless both deployment-owned contracts exist. These documents are evidence and coordination contracts; they are not credentials. They must not be group- or world-writable.

Create the files, then edit the example values to match the real tenant and deployment process:

```bash
install -m 600 /dev/null /secure/privacy-demo/reset-contract.json
install -m 600 /dev/null /secure/privacy-demo/writer-reservation.json
```

`DEMO_RESET_CONTRACT` points to JSON shaped like:

```json
{
  "schemaVersion": 1,
  "tenantId": "00000000-0000-0000-0000-000000000000",
  "owner": "Demo Platform Operations",
  "procedure": "Run the supported tenant reprovision workflow PRIVACY-DEMO-RESET",
  "requiredRole": "platform_admin",
  "expectedMinutes": 15,
  "rehearsedAt": "RECENT-UTC-TIMESTAMP",
  "evidenceUri": "https://operations.example.com/evidence/privacy-demo-reset",
  "postResetChecks": ["Privacy health is ready", "Privacy business lists are empty"]
}
```

`rehearsedAt` must describe a successful rehearsal no more than 90 days old. The harness validates the contract but does not execute the procedure. Reset or reprovision the dedicated tenant through that procedure before the first plan when the tenant is not already clean.

`DEMO_WRITER_RESERVATION` points to a short-lived, deployment-owned reservation:

```json
{
  "schemaVersion": 1,
  "reservationId": "privacy-demo-YYYYMMDD-01",
  "tenantId": "00000000-0000-0000-0000-000000000000",
  "owner": "release-operator@example.com",
  "targetHost": "demo.example.com",
  "issuedAt": "CURRENT-UTC-TIMESTAMP",
  "expiresAt": "FUTURE-UTC-TIMESTAMP"
}
```

Use real ISO-8601 UTC timestamps in the saved JSON. `targetHost` is the hostname only, without `https://` or a path. `expiresAt` must remain in the future for the complete plan/apply operation.

```bash
export DEMO_RESET_CONTRACT="/secure/privacy-demo/reset-contract.json"
export DEMO_WRITER_RESERVATION="/secure/privacy-demo/writer-reservation.json"
```

Generate the plan while the same reservation is active. The plan binds its ID and file hash; changing or renewing the reservation requires a fresh plan.

## How to run the full deployed-server test

Run these steps in order from the repository root. Keep the same environment, results directory, reset contract, and active writer reservation throughout the run.

### SSH-only access: establish the web tunnel and live health relay

Use this setup when the platform is reachable through SSH but the Privacy module health endpoint is private or the public gateway returns `403` for `/api/v1/privacy/health`. Run it from a dedicated local shell and keep that shell open for the entire harness run.

```bash
export DEMO_SSH_TARGET="ubuntu@SERVER_IP"
export DEMO_SSH_IDENTITY_FILE="$HOME/.ssh/id_ed25519"

# Change these only when the deployment uses different container/service names.
export DEMO_SSH_RELAY_CONTAINER="governata-api-server"
export DEMO_SSH_HEALTH_UPSTREAM="http://governata_modules_privacy_1:8080/health"
export DEMO_SSH_HEALTH_PROXY_PORT="15174"

ssh \
  -i "$DEMO_SSH_IDENTITY_FILE" \
  -o BatchMode=yes \
  -o ExitOnForwardFailure=yes \
  -N -L 15173:127.0.0.1:5173 \
  "$DEMO_SSH_TARGET" &
PRIVACY_DEMO_SSH_PID=$!

node scripts/demo/ssh-health-proxy.mjs &
PRIVACY_DEMO_HEALTH_PID=$!

cleanup_privacy_ssh() {
  kill "$PRIVACY_DEMO_HEALTH_PID" "$PRIVACY_DEMO_SSH_PID" 2>/dev/null || true
  wait "$PRIVACY_DEMO_HEALTH_PID" "$PRIVACY_DEMO_SSH_PID" 2>/dev/null || true
}
trap cleanup_privacy_ssh EXIT HUP INT TERM

export DEMO_WEB_URL="http://127.0.0.1:15173/"
export DEMO_API_URL="http://127.0.0.1:15173/api/v1/privacy/"
export DEMO_HEALTH_URL="http://127.0.0.1:15174/health"
export DEMO_ALLOW_HTTP_LOCALHOST=1
export DEMO_ALLOW_CROSS_ORIGIN_API=1

curl -fsS "${DEMO_WEB_URL%/}/login" >/dev/null
curl -fsS "$DEMO_HEALTH_URL"
```

The relay binds only to local `127.0.0.1`. Each health request runs a read-only `podman exec ... curl` through SSH from a container that shares the Privacy network. The harness never forwards its bearer token, tenant header, or password to the health relay.

Set `DEMO_USER`, `DEMO_PASSWORD_FILE`, `DEMO_TENANT_ID`, and `DEMO_SERVICE_CATALOGUE_ID` as described above, then continue with the numbered steps below. For a persistent demo server that already contains unrelated records, `DEMO_ALLOW_UNMANAGED_RECORDS=1` permits read-only planning alongside them. Do not proceed to `apply` until the server is explicitly approved as resettable demo scope and has the required reset contract and exclusive writer reservation.

### 1. Validate the harness without contacting Governata

```bash
scripts/testing/privacy-test.sh ci
```

This must pass before using deployment credentials. It covers TypeScript compilation, manifest validation, pagination and retry behavior, planner safety, secret scanning, and shell cleanup behavior.

### 2. Prepare the dedicated tenant

Run the reset or reprovision procedure named in `DEMO_RESET_CONTRACT` when the tenant is not already at a known clean baseline. Confirm that the Privacy health endpoint is ready, the intended catalogue exists, and no unrelated Privacy records remain.

Do not delete or edit Privacy workflow tables directly. If the planner reports unmanaged or ambiguous records, stop and use the supported reset procedure.

### 3. Select one results directory

```bash
PRIVACY_DEMO_RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)"
export PRIVACY_DEMO_RESULTS_DIR="$PWD/test-results/privacy-demo/$PRIVACY_DEMO_RUN_ID"
mkdir -p "$PRIVACY_DEMO_RESULTS_DIR"
```

The plan file must remain inside this directory. Apply checkpoints and verification reports are kept beside it.

### 4. Generate the read-only plan

```bash
scripts/testing/privacy-test.sh plan \
  --out "$PRIVACY_DEMO_RESULTS_DIR/plan.json"
```

Planning performs a real UI login, checks the six Privacy routes, validates tenant/catalogue/role/profile/health/connector prerequisites, reads all current records with pagination, and writes the proposed dependency-ordered actions. It does not create or advance Privacy business records.

If `jq` is installed, inspect the plan before applying it:

```bash
jq '.actions | length' "$PRIVACY_DEMO_RESULTS_DIR/plan.json"

jq -r '.actions[] | [.id, (.phase | tostring), .kind, .description] | @tsv' \
  "$PRIVACY_DEMO_RESULTS_DIR/plan.json"
```

### 5. Apply the saved plan

Derive the exact hostname used by the confirmation gate:

```bash
PRIVACY_DEMO_TARGET_HOST="$(node -p 'new URL(process.argv[1]).hostname' "$DEMO_WEB_URL")"
```

Then apply:

```bash
scripts/testing/privacy-test.sh apply \
  --plan "$PRIVACY_DEMO_RESULTS_DIR/plan.json" \
  --confirm-host "$PRIVACY_DEMO_TARGET_HOST" \
  --confirm-tenant "$DEMO_TENANT_ID" \
  --confirm-demo-tenant "$DEMO_TENANT_ID"
```

All confirmations must match exactly. Apply re-authenticates, revalidates deployment and contract fingerprints, checks every precondition immediately before its write, executes serially, and records a private checkpoint after every action.

### 6. Verify API truth and browser presentation

```bash
scripts/testing/privacy-test.sh verify
```

Verification logs in through the UI again, verifies the exact API state, and runs the six Chromium checks described under [What the tests verify](#what-the-tests-verify).

### 7. Prove a second run makes no changes

Keep the writer reservation active and unchanged, then follow [Prove idempotence without overwriting the first-run evidence](#7-prove-idempotence-without-overwriting-the-first-run-evidence).

The second plan must contain `0` actions. `--expect-no-changes` fails before a business write if any create, update, or workflow transition is present. If the reservation expires or changes, create a fresh reservation and generate a new plan before continuing.

## Safety and reconciliation behavior

- Strict mode requires a dedicated, resettable demo tenant and rejects unmanaged Privacy records.
- `DEMO_ALLOW_UNMANAGED_RECORDS=1` explicitly selects coexistence mode for an existing demo-only tenant. The harness neither deletes nor updates unrelated top-level records, and duplicate stable identities still fail.
- Every list operation is fully paginated and every stable identity must match zero or one record.
- The saved plan includes host, tenant, catalogue, health/deployment fingerprint, Org Profile fingerprint, manifest and contract hashes, expiry, action dependencies, expected-before projections, and intended after projections.
- Apply re-authenticates, recomputes global bindings, checks the current server state, and re-reads each action's expected-before projection immediately before writing.
- GET requests have bounded retry for transient failures. POST and PUT requests are never blindly retried. After an unknown write outcome, the harness re-reads stable identity and continues only when exactly one intended result exists.
- A checkpoint is written after every action. If safe reconciliation is ambiguous, stop and run the documented reset/reprovision procedure instead of deleting records or editing the database.
- A local tenant lock prevents two writers on one workstation. The writer reservation is the cross-machine exclusion control.
- Inventory datasets and fields are created through `POST /inventory/findings`, whose manual-finding contract safely find-or-creates them under the selected system. The current direct dataset-create endpoint does not reliably preserve catalogue scope and is intentionally not used.
- Privacy Settings is always loaded and schema-checked. The validation POST is opt-in through `DEMO_CONFIRM_SETTINGS_VALIDATE_READ_ONLY=1`; save and import endpoints are never called.

## What the tests verify

The workflow tests more than page rendering. It covers the harness locally, authenticates against the real deployment, plans and applies the desired state safely, verifies API truth, and then checks the operator-facing UI.

### Platform-free harness checks

`ci` and `demo-unit` verify:

- TypeScript compilation and the versioned manifest schema, stable keys, and cross-references;
- pagination, normalized API envelopes, bounded read retries, and idempotency behavior;
- planner ordering, prerequisites, target fingerprints, expected-before projections, and strict/coexistence behavior;
- fake-server reconciliation, unknown-write recovery, checkpoint resume, and zero-change second runs;
- shell syntax, cleanup on success/failure/signal, local locking, artifact allowlisting, and secret scanning;
- rejection of unsafe remote HTTP, permissive credential files, invalid contracts, mismatched confirmations, and expired plans or reservations.

### Deployment and authentication preflight

Every remote `plan`, `apply`, and `verify` uses the deployed UI login. Before any business write, the harness verifies:

- the authenticated token belongs to `DEMO_TENANT_ID`;
- the account has admin capability and the required DPO workflow capability;
- the selected service catalogue is visible to the account;
- Overview, Inventory, RoPA, DSAR, DPIA, and Settings routes are reachable;
- Privacy health and deployment version/build identity are available and bound into the plan;
- the Organization Profile is complete and published sensitive processing has the required NDGP registration;
- the connector-backed subject-data adapter is available for the staged DSAR examples;
- Privacy Settings and its schema are readable; Settings save and import endpoints are never used.

### Read-only planning and guarded apply

`plan` reads every paginated collection and compares it with the manifest by stable identity. It rejects ambiguous or duplicate matches, unmanaged records in strict mode, missing prerequisites, and target drift. The saved plan contains dependency-ordered creates, updates, and workflow transitions plus host, tenant, catalogue, deployment, profile, manifest, reset-contract, reservation, and expiry bindings. Planning performs no Privacy business-data writes.

`apply` requires three exact target confirmations, a valid reset contract, an unexpired matching writer reservation, and the local tenant lock. It re-authenticates, recomputes the plan bindings, checks server state and every action's precondition immediately before writing, executes serially with idempotency keys, and writes a private checkpoint after every action. It never deletes records and never saves or imports Privacy Settings.

### Exact demo data created and reconciled

The default manifest creates or reconciles:

- 3 systems: Customer CRM, Payments Platform, and HR Information System;
- 5 datasets: customer profiles, support cases, payment transactions, refund requests, and employee directory;
- 11 fields/findings with realistic PII classifications and pending, validated, or rejected steward states;
- 1 Privacy Notice;
- 5 RoPAs, including draft and published workflow examples and the required Notice/DPIA links;
- 2 DPIAs, containing 2 risks and 4 mitigations with varied implementation states;
- 4 DSARs for access, erasure, portability, and rectification, staged at completed, identity-verified, data-collection, and review points with their required lifecycle events.

API verification checks exact managed-record counts in strict mode, or exact manifest identities in coexistence mode. It then checks catalogue scope, full detail content, links, lifecycle states, risks, mitigations, DSAR identities and workflow events, Overview KPI truth, and read-only Settings/schema responses.

### Browser verification

| Screen | Assertions |
| --- | --- |
| Overview | KPI values for systems, datasets, fields, open DSARs, open DPIAs, and pending findings match API truth. |
| Inventory | All five managed dataset cards are present. Dataset detail navigation, expected fields, classifications, and steward states work in the UI; system/dataset/finding relationships are checked through the API. |
| RoPA | All five processing activities render with their desired states; the published activity opens its detail view with the expected purpose. |
| DSAR | Alice, Bob, Carol, and Grace render in completed, identity-verified, collection, and review states; detail navigation shows the expected requester name, email, request type, and workflow status. |
| DPIA | Both assessments render with the intended states; the published payment assessment opens and its Risks tab shows the expected risk content. Mitigation content and states are verified through the API. |
| Settings | The current read-only configuration, General group, jurisdiction, and default taxonomy render successfully. No save or import action is performed. |

Every screen is also checked for failed-load text, unexpected page or console errors, unexpected failed requests, unexpected Privacy API responses of 400 or higher, untranslated localization keys, raw UUID leakage, broken images, horizontal overflow, and clipped interactive controls. Each screenshot must be a non-empty 1440×900 PNG.

Four exact deployment-specific fallback conditions are recorded as warnings in `verify.json` rather than failures: unavailable browser telemetry at `http://localhost:15018/v1/traces`, `GET inventory/fields?dataset_id=…` returning `400`, an absent DSAR refusal returning `404`, and unavailable DSAR collected data returning `409`. Every other page error, failed request, console error, and Privacy API error remains fatal.

### Evidence and repeatability checks

The run produces a plan, apply report, checkpoint, API/UI verification report, Playwright HTML/JSON/JUnit reports, and six 1440×900 screenshots. Text artifacts are scanned for passwords, JWT-like values, authorization headers, cookies, and storage-state keys. A second plan must contain zero actions, and the guarded `--expect-no-changes` apply proves that the same desired state would perform no writes.

## Results

Allowlisted output includes:

- `plan.json`, `apply.json`, and `verify.json`;
- the non-secret private checkpoint;
- HTML, JSON, and JUnit Playwright reports;
- six fixed-viewport PNG screenshots;

Login/apply traces and videos are disabled. Diagnostic traces remain off. After every command, text artifacts are scanned for supplied secrets, JWT-like values, authorization headers, cookies, and storage-state keys. The `.auth` directory is never an artifact.

List the generated evidence with:

```bash
find "$PRIVACY_DEMO_RESULTS_DIR" -maxdepth 3 -type f | sort
```

Open the Playwright HTML report from `$PRIVACY_DEMO_RESULTS_DIR/html/index.html`. Machine-readable results are available in `playwright.json`, `junit.xml`, `apply.json`, and `verify.json`.

## Recovery and reruns

- A failed apply keeps a mode-0600 checkpoint in the results directory. If the target, manifest, reservation, reset contract, deployment fingerprint, and server state are unchanged, rerun the same apply command to validate completed actions and continue from the checkpoint.
- If the outcome of a write cannot be proven uniquely, the harness stops. Do not guess, manually mark the checkpoint complete, or edit workflow tables.
- If the plan expires, the reservation changes, another writer changes server state, or a completed action no longer matches, generate a fresh plan. Use the supported tenant reset procedure when state cannot be reconciled safely.
- The harness intentionally has no delete or cleanup command. Reset the disposable tenant through the deployment-owned procedure.
- Authentication state is ephemeral and removed after every command, including failures and signals. Run `verify` again rather than trying to reuse it.

## Troubleshooting

| Error or symptom | Meaning and action |
| --- | --- |
| `DEMO_WEB_URL is required` | Export the runtime variables in the same shell that runs the command. |
| `Refusing insecure remote URL` | Use HTTPS. HTTP is accepted only for localhost with `DEMO_ALLOW_HTTP_LOCALHOST=1`. |
| Password file permission error | Run `chmod 600 "$DEMO_PASSWORD_FILE"` and ensure the current user owns the file. |
| UI login remains on `/login` | Verify the supplied account, existing password, and deployed login route. Do not reset the server password for this workflow; use another authorized working account or ask the platform owner to resolve authentication. The harness does not bypass SSO or MFA challenges. |
| Demo account must carry admin or DPO capability | Use an `admin` or `super_admin` demo account with the workflow permissions required by the deployment. |
| Expected one visible service catalogue | Export `DEMO_SERVICE_CATALOGUE_ID` with the intended catalogue UUID. |
| Organization Profile is incomplete | Complete the required profile fields before planning. |
| Connector-backed subject-data adapter required | Restore the Privacy-to-Connectors integration and confirm `/api/v1/privacy/connector-status` reports `connected: true`. |
| `403` from `/api/v1/privacy/health` with `route permission not declared` in API logs | The deployed module permission manifest does not expose health through the gateway. Use the SSH health relay above or deploy a corrected Privacy permission manifest; do not bypass the health/build binding. |
| Browser telemetry requests to `http://localhost:15018/v1/traces` fail | The deployment points its optional OTLP browser exporter at a collector that is not available to the browser. Verification records this exact endpoint as a warning while continuing to fail on Privacy API errors, page errors, and every other failed request. Configure a browser-reachable collector or disable the exporter to remove the warning. |
| Verification reports optional Privacy API warnings | The deployed detail screens use documented fallbacks for `GET inventory/fields?dataset_id=…` returning `400`, an absent DSAR refusal returning `404`, and unavailable DSAR collected data returning `409`. Those exact method/path/status combinations are recorded in `verify.json`; every other Privacy API error still fails verification. |
| Dedicated tenant contains unmanaged records | Reset/reprovision the demo tenant or remove the collision through an approved platform workflow; do not edit the database for this test. |
| Saved plan is expired | Run `plan` again. The default lifetime is 15 minutes and can be set from 1–60 minutes with `DEMO_PLAN_TTL_MINUTES`. |
| Reservation expired or changed | Renew the deployment-owned reservation, update its JSON, and generate a fresh plan. |
| Server state changed after planning | Stop the other writer or automation, reacquire exclusivity, and generate a fresh plan. |
| Chromium is missing on a server | Run `npx playwright install --with-deps chromium`. |
| Artifact scan reports secret material | Treat the run as failed. Inspect and remove the unsafe artifact, rotate any exposed credential, and rerun into a clean results directory. |

## Desired dataset

[`manifests/privacy-demo-v1.json`](manifests/privacy-demo-v1.json) is the typed desired state. It contains only synthetic personas and stable presentation names:

- Customer CRM, Payments Platform, and HR Information System;
- customer profiles, support cases, payment transactions, refund requests, and employee directory datasets;
- varied pending, validated, and rejected findings;
- five RoPAs, including one published low-risk activity and the coherent customer-support, order-fulfilment, payment, and workforce stories;
- a published payment DPIA and a draft workforce DPIA with varied mitigation states;
- access, erasure, portability, and rectification DSARs in completed, identity-verified, collection-in-progress, and awaiting-review states.

## Legacy local seed scripts

The original root scripts remain for local development and historical compatibility. They are not the deployed-demo entrypoint and are not remote-safe:

| Script | Actual scope |
| --- | --- |
| `./scripts/local/setup-pii-source.sh` | Canonical wrapper that creates a synthetic local PostgreSQL source for connector discovery. |
| `./scripts/local/seed-privacy-stack.sh` | Canonical wrapper for the legacy local integration seed orchestration. |
| `./create-local-db.sh` | Compatibility name for the synthetic connector source; it does not create the Privacy service database. |
| `./seed-privacy-server.sh` | Compatibility name for legacy local integration orchestration. |
| `./seed-privacy-demo-data.sh` | Adds a small local demo dataset. |
| `./seed-privacy-full.sh` | Additive local API seed with legacy assumptions. |
| `./seed-privacy-inventory-tables.sh` | Legacy direct-database Inventory seed. |
| `./setup-test-pii-source.sh` | Creates a local PII source for discovery testing. |

There is no `seed/` directory and no supported `seed-privacy-full.sh` command for Demo. Use `scripts/demo/privacy-demo.sh` for plan/apply/verify. Do not run the legacy scripts against a remote tenant.
