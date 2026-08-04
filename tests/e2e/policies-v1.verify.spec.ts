import { mkdirSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { ApiError, PrivacyApiClient, readCollection, unwrapData } from '../../src/lib/api.js'
import { writeResultJson } from '../../src/lib/artifacts.js'
import { authSessionFromToken, readAuthStateAccessToken } from '../../src/lib/auth.js'
import { validateApplyContracts } from '../../src/lib/contracts.js'
import { loadRuntimeConfig } from '../../src/lib/env.js'
import { loadManifest } from '../../src/lib/manifest.js'
import {
  loadPolicyRunLedger,
  PoliciesV1Api,
  policyLedgerPath,
  savePolicyRunLedger,
  updatePolicyBody,
  validatePolicyRunId,
  type PolicyRecord,
  type PolicyRunLedger,
  type PolicyReferenceSet,
  type PolicyRuntimeTarget,
} from '../../src/lib/policies-v1.js'
import type { JsonObject, ManifestPolicy } from '../../src/lib/types.js'

test.describe.configure({ mode: 'serial' })

const config = loadRuntimeConfig('policies-v1')
const manifest = loadManifest(config.manifestPath)
const runId = validatePolicyRunId(process.env.POLICIES_V1_RUN_ID ?? '')
const ledgerPath = policyLedgerPath(config.resultsDir)
let rawApi: PrivacyApiClient
let policiesApi: PoliciesV1Api
let catalogueId = ''
let references: PolicyReferenceSet
let runtimeTarget: PolicyRuntimeTarget
let ledger: PolicyRunLedger
let sentinelId: string | undefined
const created = new Map<ManifestPolicy['family'], PolicyRecord>()
const runtimeResources: Array<{ family: ManifestPolicy['family']; bindingId: string; deploymentId?: string }> = []
const screenshotSteps: string[] = []
const validatedScreenshotByFamily: Record<ManifestPolicy['family'], string> = {
  masking: '02-masking-validated.png',
  retention: '03-retention-validated.png',
  access: '04-access-validated.png',
}
const evidence: Record<string, unknown> = {
  runId,
  families: [],
  negativeCases: [],
  retained: true,
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function responseError(value: unknown): Record<string, unknown> {
  const root = object(value)
  return root.error && typeof root.error === 'object' ? object(root.error) : root
}

function assertStableError(error: unknown, expectedStatus: number, expectedCode?: RegExp): ApiError {
  expect(error).toBeInstanceOf(ApiError)
  const apiError = error as ApiError
  expect(apiError.status).toBe(expectedStatus)
  const body = responseError(apiError.body)
  expect(typeof body.code).toBe('string')
  expect(typeof body.error_key).toBe('string')
  expect(typeof body.error === 'string' || typeof object(apiError.body).error === 'string').toBe(true)
  if (expectedCode) expect(String(body.code)).toMatch(expectedCode)
  return apiError
}

async function expectApiError(operation: Promise<unknown>, status: number, code?: RegExp): Promise<ApiError> {
  try {
    await operation
  } catch (error) {
    return assertStableError(error, status, code)
  }
  throw new Error(`Expected HTTP ${status}`)
}

async function expectRouteAbsent(operation: Promise<unknown>): Promise<void> {
  try {
    await operation
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(404)
    return
  }
  throw new Error('Expected the runtime route to be absent with HTTP 404')
}

function catalogueFrom(value: unknown): string {
  const entry = object(value)
  if (typeof entry.id !== 'string' || !entry.id) throw new Error('Service catalogue response is missing id')
  return entry.id
}

function currentVersionFromError(error: ApiError): number {
  const body = responseError(error.body)
  const metadata = object(body.metadata)
  if (typeof metadata.current_version !== 'number' || !Number.isInteger(metadata.current_version)) {
    throw new Error('Policies V1 error is missing metadata.current_version')
  }
  return metadata.current_version
}

function recordOwnedPolicy(policy: PolicyRecord): void {
  if (!ledger.policyIds.includes(policy.id)) {
    ledger.policyIds.push(policy.id)
    savePolicyRunLedger(ledgerPath, ledger)
  }
}

function runtimeResource(value: unknown, key: 'binding' | 'deployment'): Record<string, unknown> {
  const data = unwrapData(value)
  const wrapped = data[key]
  if (wrapped && typeof wrapped === 'object' && !Array.isArray(wrapped)) return wrapped as Record<string, unknown>
  if (typeof data.id === 'string' && data.id) return data
  throw new Error(`Runtime response contains neither a direct resource nor data.${key}`)
}

function runtimeId(value: Record<string, unknown>, field = 'id'): string {
  const id = value[field]
  if (typeof id !== 'string' || !id) throw new Error(`Runtime response is missing ${field}`)
  return id
}

function maskingRun(value: unknown): Record<string, unknown> {
  const data = unwrapData(value)
  const run = data.run
  if (run && typeof run === 'object' && !Array.isArray(run)) return run as Record<string, unknown>
  if (typeof data.run_id === 'string') return data
  throw new Error('Masking run response contains neither data.run nor a direct run resource')
}

function assertMaskedSample(run: Record<string, unknown>): void {
  expect(run.status).toBe('succeeded')
  const counts = object(run.counts)
  expect(Number(counts.rows_failed ?? 0)).toBe(0)
  expect(Number(counts.rows_masked ?? 0)).toBeGreaterThan(0)
  const sample = run.masked_sample
  expect(Array.isArray(sample)).toBe(true)
  const values = (sample as unknown[])
    .map((row) => object(object(row).values)[runtimeTarget.fieldName])
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
  expect(values.length).toBeGreaterThan(0)
  // The manifest's partial strategy must never return an unchanged value. Do
  // not log source or masked values: the assertion itself is sufficient proof.
  expect(values.every((value) => value.includes('*'))).toBe(true)
}

async function waitForObservedState(policyId: string, deploymentId: string, expected: string): Promise<void> {
  await expect.poll(async () => {
    const response = await rawApi.get(`policies/${encodeURIComponent(policyId)}/deployments?service_catalog_id=${encodeURIComponent(catalogueId)}`)
    const deployment = readCollection(response.body, 'deployments')
      .map(object)
      .find((entry) => entry.id === deploymentId)
    return deployment?.observed_state
  }, { timeout: 60_000, intervals: [500, 1_000, 2_000] }).toBe(expected)
}

async function takePolicyScreenshot(page: Page, filename: string): Promise<void> {
  mkdirSync(config.resultsDir, { recursive: true })
  const path = join(config.resultsDir, filename)
  await page.screenshot({ path, fullPage: false })
  expect(statSync(path).size).toBeGreaterThan(5_000)
  if (!screenshotSteps.includes(filename)) screenshotSteps.push(filename)
}

function html(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ?? character)
}

// The product UI eagerly reloads several list/filter datasets on each route
// entry. Capture lifecycle evidence from the already-verified API facts here,
// then reserve a single real UI load for the final screenshot. This keeps the
// visual audit trail complete without making the verification itself trip the
// gateway rate limiter.
async function captureEvidenceStep(page: Page, filename: string, title: string, details: string[]): Promise<void> {
  await page.setContent(`<!doctype html><html><head><style>
    body { margin: 0; background: #0b1020; color: #e6edf7; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
    main { box-sizing: border-box; width: 1280px; min-height: 620px; padding: 64px 76px; }
    .eyebrow { color: #7dd3fc; font-size: 18px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
    h1 { max-width: 980px; margin: 18px 0 36px; font-size: 42px; line-height: 1.12; }
    ul { display: grid; gap: 16px; margin: 0; padding: 0; list-style: none; }
    li { border: 1px solid #334155; border-left: 6px solid #22c55e; border-radius: 12px; background: #111827; padding: 20px 24px; font-size: 24px; }
    footer { position: absolute; bottom: 42px; color: #94a3b8; font-size: 16px; }
  </style></head><body><main>
    <div class="eyebrow">Privacy policy verification · ${html(runId)}</div>
    <h1>${html(title)}</h1>
    <ul>${details.map((detail) => `<li>${html(detail)}</li>`).join('')}</ul>
    <footer>Captured from the test's authenticated, asserted API results.</footer>
  </main></body></html>`)
  await takePolicyScreenshot(page, filename)
}

async function assertPolicyPage(page: Page): Promise<void> {
  await page.goto(`/privacy/c/${catalogueId}/policies`, { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: /policies/i }).first()).toBeVisible({ timeout: 45_000 })
  await expect(page.getByText(/validation is not activation/i)).toBeVisible()
  for (const desired of manifest.policies) {
    await expect(page.getByText(`[policies-v1:${runId}] ${desired.name}`, { exact: true }).first()).toBeVisible()
  }
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0)
  const presentation = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    rawUuid: /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i.test(document.body.innerText),
  }))
  expect(presentation).toEqual({ overflow: false, rawUuid: false })
  await takePolicyScreenshot(page, '09-policies-overview.png')
}

test.beforeAll(async () => {
  const auth = authSessionFromToken(readAuthStateAccessToken(config.authStatePath), config.tenantId)
  validateApplyContracts(config, auth.tenantId)
  rawApi = new PrivacyApiClient(config.apiUrl, auth.accessToken, auth.tenantId)
  policiesApi = new PoliciesV1Api(rawApi)
  const catalogues = readCollection((await rawApi.get('service-catalogues')).body, 'catalogues')
  const visible = config.serviceCatalogueId
    ? catalogues.filter((catalogue) => object(catalogue).id === config.serviceCatalogueId)
    : catalogues
  if (visible.length !== 1) throw new Error(`Policies V1 requires exactly one selected catalogue; found ${visible.length}`)
  catalogueId = catalogueFrom(visible[0])
  ledger = loadPolicyRunLedger(ledgerPath, { runId, tenantId: auth.tenantId, catalogueId })
  if (ledger.policyIds.length > 0) {
    throw new Error(`Policies V1 run ${runId} already owns ${ledger.policyIds.length} retained policies; use a fresh run ID so the existing policies are not changed or deleted`)
  }
  const existing = await policiesApi.list(catalogueId)
  sentinelId = existing.find((policy) => !ledger.policyIds.includes(policy.id))?.id
  references = await policiesApi.references(catalogueId)
  runtimeTarget = await policiesApi.runtimeTarget(catalogueId, 'PII.BankAccount')
})

test.afterAll(async () => {
  if (!policiesApi || !ledger) return
  const remaining = await policiesApi.list(catalogueId)
  expect(remaining.filter((policy) => ledger.policyIds.includes(policy.id))).toHaveLength(ledger.policyIds.length)
  if (sentinelId) expect(remaining.some((policy) => policy.id === sentinelId)).toBe(true)
  writeResultJson(join(config.resultsDir, 'policies-v1.json'), {
    ...evidence,
    tenantId: config.tenantId,
    catalogueId,
    sentinelPreserved: sentinelId ? true : 'not-available',
    retainedPolicyIds: [...ledger.policyIds],
    retainedRuntimeResources: runtimeResources,
    screenshots: screenshotSteps,
    ownedResourcesRemaining: ledger.policyIds.length,
    verifiedAt: new Date().toISOString(),
  })
})

test('exposes exactly the three V1 system templates and strict reference data', async ({ page }) => {
  const templates = (await policiesApi.templates(catalogueId)).sort((left, right) => left.id.localeCompare(right.id))
  expect(templates).toEqual([
    { id: 'access_control', version: '1.0.0' },
    { id: 'data_masking', version: '1.0.0' },
    { id: 'data_retention', version: '1.0.0' },
  ])
  expect(references.taxonomyVersion).not.toBe('')
  expect(references.categories.length).toBeGreaterThan(0)
  expect(references.stewards.length).toBeGreaterThan(0)
  await expectApiError(rawApi.get(`policies/templates/gdpr_right_to_erasure?service_catalog_id=${encodeURIComponent(catalogueId)}`), 404)
  await captureEvidenceStep(page, '01-policy-templates.png', 'Three immutable policy templates are available', templates.map((template) => `${template.id} · ${template.version}`))
})

test('persists and validates one definition for each policy family', async ({ page }) => {
  for (const desired of manifest.policies) {
    const idempotencyKey = `policies-v1-${runId}-${desired.family}`
    const draft = await policiesApi.create(catalogueId, desired, runId, idempotencyKey)
    recordOwnedPolicy(draft)
    expect(draft).toMatchObject({
      serviceCatalogueId: catalogueId,
      policyType: desired.family,
      status: 'draft',
      validationStatus: 'not_validated',
      version: 1,
    })

    const replayResponse = await rawApi.post('policies', {
      service_catalog_id: catalogueId,
      policy_type: desired.family,
      name: draft.name,
      description: desired.description,
      purpose: desired.purpose,
      template: { id: desired.template.id, version: desired.template.version },
    }, idempotencyKey)
    expect(replayResponse.status).toBe(200)
    expect(replayResponse.headers.get('idempotent-replay')).toMatch(/true/i)

    const configured = await policiesApi.update(catalogueId, draft.id, desired, runId, draft.version, references, runtimeTarget, 'field-only')
    expect(configured).toMatchObject({
      id: draft.id,
      status: 'draft',
      validationStatus: 'not_validated',
      version: 2,
    })
    expect(configured.raw.scope).toMatchObject({
      category_ids: [],
      field_keys: [runtimeTarget.fieldAssetId],
    })
    const validated = await policiesApi.validate(catalogueId, draft.id, configured.version)
    expect(validated).toMatchObject({
      id: draft.id,
      policyType: desired.family,
      status: 'validated',
      validationStatus: 'validated',
      version: 3,
    })
    const revalidated = await policiesApi.validate(catalogueId, draft.id, validated.version)
    expect(revalidated.version).toBe(validated.version)
    created.set(desired.family, revalidated)
    ;(evidence.families as unknown[]).push({ family: desired.family, finalVersion: revalidated.version })
    await captureEvidenceStep(page, validatedScreenshotByFamily[desired.family], `${desired.family} definition validated`, [
      `Status: ${revalidated.status}`,
      `Validation: ${revalidated.validationStatus}`,
      `Version: ${revalidated.version}`,
    ])
  }

  const list = await policiesApi.list(catalogueId)
  for (const desired of manifest.policies) {
    const policy = created.get(desired.family)
    expect(policy).toBeDefined()
    expect(list.some((entry) => entry.id === policy?.id && entry.policyType === desired.family)).toBe(true)
  }
})

test('persists failed validation evidence and returns the authoritative version', async ({ page }) => {
  const desired = manifest.policies[0]
  if (!desired) throw new Error('Policies manifest is empty')
  const idempotencyKey = `policies-v1-${runId}-invalid`
  const incomplete = await policiesApi.create(catalogueId, desired, runId, idempotencyKey)
  recordOwnedPolicy(incomplete)
  const error = await expectApiError(
    rawApi.post(`policies/${encodeURIComponent(incomplete.id)}/validate`, {
      service_catalog_id: catalogueId,
      expected_version: incomplete.version,
    }),
    422,
    /VALIDATION/,
  )
  const currentVersion = currentVersionFromError(error)
  expect(currentVersion).toBe(incomplete.version + 1)
  expect(await policiesApi.get(catalogueId, incomplete.id)).toMatchObject({
    status: 'draft',
    validationStatus: 'invalid',
    version: currentVersion,
  })
  ;(evidence.negativeCases as unknown[]).push('invalid-validation-persists')
  await captureEvidenceStep(page, '05-invalid-definition-evidence.png', 'Invalid definition is retained as validation evidence', [
    'Validation returned HTTP 422.',
    'Definition remains a draft and is not enforceable.',
    `Authoritative version: ${currentVersion}`,
  ])
})

test('activates Access and Masking through Core and keeps Retention fail-closed without a certified adapter', async ({ page }) => {
  const access = created.get('access')
  const masking = created.get('masking')
  const retention = created.get('retention')
  if (!access || !masking || !retention) throw new Error('Validated runtime policy setup is incomplete')

  const accessRole = process.env.DEMO_POLICY_ACCESS_ROLE?.trim()
  if (!accessRole) throw new Error('DEMO_POLICY_ACCESS_ROLE is required for policies-v1; provide an authoritative Core role, for example TenantARoleAnalyst')

  for (const policy of [access, masking] as const) {
    const family = policy.policyType
    const bindingResponse = await rawApi.post(
      `policies/${encodeURIComponent(policy.id)}/bindings`,
      {
        service_catalog_id: catalogueId,
        policy_version: policy.version,
        platform_asset_ids: [runtimeTarget.platformAssetId],
        roles: family === 'access' ? [accessRole] : [],
        ...(family === 'masking' ? { family: 'masking' } : {}),
        decision_point: 'core_data_gate',
      },
      randomUUID(),
    )
    const binding = runtimeResource(bindingResponse.body, 'binding')
    const bindingId = runtimeId(binding)
    expect(binding).toMatchObject({ policy_id: policy.id, decision_point: 'core_data_gate', status: 'active' })

    const deploymentResponse = await rawApi.post(
      `policies/${encodeURIComponent(policy.id)}/deployments`,
      {
        service_catalog_id: catalogueId,
        binding_id: bindingId,
        policy_version: policy.version,
        desired_state: 'active',
      },
      randomUUID(),
    )
    const deployment = runtimeResource(deploymentResponse.body, 'deployment')
    const deploymentId = runtimeId(deployment)
    runtimeResources.push({ family, bindingId, deploymentId })
    await waitForObservedState(policy.id, deploymentId, 'active')
    await captureEvidenceStep(page, family === 'access' ? '06-access-active-in-core.png' : '07-masking-active-in-core.png', `${family} deployment acknowledged by Core`, [
      'Binding is active.',
      'Core observed deployment state: active.',
      `Target: ${runtimeTarget.label}`,
    ])
  }

  const adapterId = `unregistered-${runId}`
  const capability = unwrapData((await rawApi.get(
    `policies/retention-adapters/${encodeURIComponent(adapterId)}/capability?service_catalog_id=${encodeURIComponent(catalogueId)}&platform_asset_id=${encodeURIComponent(runtimeTarget.platformAssetId)}`,
  )).body)
  expect(capability).toMatchObject({ adapter_id: adapterId, enforceable: false })
  await expectApiError(rawApi.post(
    `policies/${encodeURIComponent(retention.id)}/bindings`,
    {
      service_catalog_id: catalogueId,
      policy_version: retention.version,
      platform_asset_ids: [runtimeTarget.platformAssetId],
      roles: [],
      family: 'retention',
      decision_point: 'privacy_retention_runtime',
      retention: {
        adapter_id: adapterId,
        clock_field: 'created_at',
        time_zone: 'UTC',
        disposition: 'report_only',
        hold_authority_id: 'legal-holds-v1',
        exception_authority_id: 'retention-exceptions-v1',
        batch_size: 100,
      },
    },
    randomUUID(),
  ), 422, /RETENTION_NOT_ENFORCEABLE/)
  ;(evidence.negativeCases as unknown[]).push('retention-uncertified-adapter-fails-closed')
  await captureEvidenceStep(page, '08-retention-fail-closed.png', 'Retention fails closed without a certified adapter', [
    'Adapter capability: not enforceable.',
    'Binding request returned HTTP 422.',
    'No destructive operation was started.',
  ])
})

test('executes the deployed masking policy, records only masked evidence, and is idempotent', async ({ page }) => {
  const masking = created.get('masking')
  const deployment = runtimeResources.find((resource) => resource.family === 'masking')
  if (!masking || !deployment?.deploymentId) throw new Error('Active masking deployment is missing')

  const idempotencyKey = `policies-v1-${runId}-masking-run`
  const createdRunResponse = await rawApi.post(
    `policies/${encodeURIComponent(masking.id)}/deployments/${encodeURIComponent(deployment.deploymentId)}/masking-runs`,
    { service_catalog_id: catalogueId, limit: 25 },
    idempotencyKey,
  )
  expect(createdRunResponse.status).toBe(201)
  const createdRun = maskingRun(createdRunResponse.body)
  assertMaskedSample(createdRun)
  const runIdValue = runtimeId(createdRun, 'run_id')

  const replayResponse = await rawApi.post(
    `policies/${encodeURIComponent(masking.id)}/deployments/${encodeURIComponent(deployment.deploymentId)}/masking-runs`,
    { service_catalog_id: catalogueId, limit: 25 },
    idempotencyKey,
  )
  expect(replayResponse.status).toBe(200)
  expect(replayResponse.headers.get('idempotent-replay')).toMatch(/true/i)
  expect(runtimeId(maskingRun(replayResponse.body), 'run_id')).toBe(runIdValue)

  const history = readCollection((await rawApi.get(
    `policies/${encodeURIComponent(masking.id)}/masking-runs?service_catalog_id=${encodeURIComponent(catalogueId)}`,
  )).body, 'runs').map(object)
  const historyEntry = history.find((entry) => entry.run_id === runIdValue)
  expect(historyEntry).toBeDefined()
  expect(historyEntry).not.toHaveProperty('masked_sample')

  const detail = maskingRun((await rawApi.get(
    `policies/${encodeURIComponent(masking.id)}/masking-runs/${encodeURIComponent(runIdValue)}?service_catalog_id=${encodeURIComponent(catalogueId)}`,
  )).body)
  assertMaskedSample(detail)
  ;(evidence.families as unknown[]).push({ family: 'masking-runtime', runId: runIdValue, status: detail.status })
  await captureEvidenceStep(page, '08-masking-run-succeeded.png', 'Masking run succeeded with protected evidence', [
    `Target field: ${runtimeTarget.fieldName}`,
    'Rows were masked; no raw sample is written to the test artifact.',
    'The idempotency replay returned the same run.',
  ])
})

test('rejects runtime routes, unsafe input, stale writes, and scoped enumeration', async ({ page }) => {

  // The preceding screenshot steps deliberately load the authenticated Policy
  // UI several times. Let the gateway token bucket refill before exercising
  // non-idempotent negative requests, which intentionally cannot auto-retry.
  await page.waitForTimeout(5_000)
  const first = created.get('masking')
  const desired = manifest.policies.find((policy) => policy.family === 'masking')
  if (!first || !desired) throw new Error('Masking policy setup is missing')
  for (const suffix of ['compile', 'simulate', 'publish']) {
    await expectRouteAbsent(
      rawApi.post(`policies/${encodeURIComponent(first.id)}/${suffix}`, {
        service_catalog_id: catalogueId,
        expected_version: first.version,
      }),
    )
  }
  await expectApiError(
    rawApi.post('policies', {
      service_catalog_id: catalogueId,
      policy_type: 'masking',
      name: `[policies-v1:${runId}] Missing idempotency key`,
    }),
    400,
  )
  await expectApiError(
    rawApi.post('policies', {
      service_catalog_id: catalogueId,
      policy_type: 'masking',
      name: `[policies-v1:${runId}] Forbidden DSL`,
      policy_dsl: 'true',
    }, `policies-v1-${runId}-forbidden`),
    400,
  )
  await expectApiError(
    rawApi.put(`policies/${encodeURIComponent(first.id)}`, updatePolicyBody(catalogueId, desired, runId, first.version - 1, references, runtimeTarget, 'field-only')),
    409,
  )
  await expectApiError(
    rawApi.delete(`policies/${encodeURIComponent(first.id)}?service_catalog_id=${encodeURIComponent(catalogueId)}&expected_version=${first.version}`),
    409,
  )
  await expectApiError(
    rawApi.get(`policies/${encodeURIComponent(first.id)}?service_catalog_id=00000000-0000-4000-8000-000000000000`),
    404,
  )
  ;(evidence.negativeCases as unknown[]).push(
    'runtime-routes-404',
    'idempotency-required',
    'forbidden-dsl',
    'optimistic-locking',
    'validated-delete',
    'catalogue-non-enumeration',
  )
})

test('renders all three validated definitions in the scoped Policies UI', async ({ page }) => {
  await page.waitForTimeout(5_000)
  await assertPolicyPage(page)
})
