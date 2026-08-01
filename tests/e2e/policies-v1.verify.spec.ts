import { mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { ApiError, PrivacyApiClient, readCollection, unwrapData } from '../../src/lib/api.js'
import { writeResultJson } from '../../src/lib/artifacts.js'
import { authSessionFromToken, readAuthStateAccessToken } from '../../src/lib/auth.js'
import { validateApplyContracts } from '../../src/lib/contracts.js'
import { loadRuntimeConfig } from '../../src/lib/env.js'
import { loadManifest } from '../../src/lib/manifest.js'
import {
  cleanupOwnedPolicies,
  loadPolicyRunLedger,
  PoliciesV1Api,
  policyLedgerPath,
  savePolicyRunLedger,
  updatePolicyBody,
  validatePolicyRunId,
  type PolicyRecord,
  type PolicyRunLedger,
  type PolicyReferenceSet,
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
let ledger: PolicyRunLedger
let sentinelId: string | undefined
const created = new Map<ManifestPolicy['family'], PolicyRecord>()
const evidence: Record<string, unknown> = {
  runId,
  families: [],
  negativeCases: [],
  cleanupPasses: 0,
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

async function assertPolicyPage(page: Page): Promise<void> {
  await page.goto(`/privacy/c/${catalogueId}/policies`, { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: /policies/i }).first()).toBeVisible({ timeout: 45_000 })
  await expect(page.getByText(/validated definition.*not enforced/i)).toBeVisible()
  for (const desired of manifest.policies) {
    await expect(page.getByText(`[policies-v1:${runId}] ${desired.name}`, { exact: true }).first()).toBeVisible()
  }
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0)
  const presentation = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    rawUuid: /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i.test(document.body.innerText),
  }))
  expect(presentation).toEqual({ overflow: false, rawUuid: false })
  mkdirSync(config.resultsDir, { recursive: true })
  const screenshot = join(config.resultsDir, 'policies-v1.png')
  await page.screenshot({ path: screenshot, fullPage: false })
  expect(statSync(screenshot).size).toBeGreaterThan(5_000)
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

  // A rerun with the same protected ledger first removes only resources the
  // previous attempt recorded as owned. No name-prefix or tenant-wide deletion
  // is permitted.
  await cleanupOwnedPolicies(policiesApi, ledger, ledgerPath)
  const existing = await policiesApi.list(catalogueId)
  sentinelId = existing.find((policy) => !ledger.policyIds.includes(policy.id))?.id
  references = await policiesApi.references(catalogueId)
})

test.afterAll(async () => {
  if (!policiesApi || !ledger) return
  const ownedIds = [...ledger.policyIds]
  await cleanupOwnedPolicies(policiesApi, ledger, ledgerPath)
  evidence.cleanupPasses = 1
  await cleanupOwnedPolicies(policiesApi, ledger, ledgerPath)
  evidence.cleanupPasses = 2
  const remaining = await policiesApi.list(catalogueId)
  expect(remaining.filter((policy) => ownedIds.includes(policy.id))).toEqual([])
  if (sentinelId) expect(remaining.some((policy) => policy.id === sentinelId)).toBe(true)
  writeResultJson(join(config.resultsDir, 'policies-v1.json'), {
    ...evidence,
    tenantId: config.tenantId,
    catalogueId,
    sentinelPreserved: sentinelId ? true : 'not-available',
    ownedResourcesRemaining: ledger.policyIds.length,
    verifiedAt: new Date().toISOString(),
  })
})

test('exposes exactly the three V1 system templates and strict reference data', async () => {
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
})

test('persists and validates one definition for each policy family', async () => {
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

    const configured = await policiesApi.update(catalogueId, draft.id, desired, runId, draft.version, references)
    expect(configured).toMatchObject({
      id: draft.id,
      status: 'draft',
      validationStatus: 'not_validated',
      version: 2,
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
  }

  const list = await policiesApi.list(catalogueId)
  for (const desired of manifest.policies) {
    const policy = created.get(desired.family)
    expect(policy).toBeDefined()
    expect(list.some((entry) => entry.id === policy?.id && entry.policyType === desired.family)).toBe(true)
  }
})

test('persists failed validation evidence and returns the authoritative version', async () => {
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
})

test('rejects runtime routes, unsafe input, stale writes, and scoped enumeration', async () => {
  const first = created.get('masking')
  const desired = manifest.policies.find((policy) => policy.family === 'masking')
  if (!first || !desired) throw new Error('Masking policy setup is missing')
  for (const suffix of ['compile', 'simulate', 'publish']) {
    await expectApiError(
      rawApi.post(`policies/${encodeURIComponent(first.id)}/${suffix}`, {
        service_catalog_id: catalogueId,
        expected_version: first.version,
      }),
      404,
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
    rawApi.put(`policies/${encodeURIComponent(first.id)}`, updatePolicyBody(catalogueId, desired, runId, first.version - 1, references)),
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
  await expectApiError(rawApi.get('policies'), 400)
  ;(evidence.negativeCases as unknown[]).push(
    'runtime-routes-404',
    'idempotency-required',
    'forbidden-dsl',
    'optimistic-locking',
    'validated-delete',
    'catalogue-non-enumeration',
    'catalogue-required',
  )
})

test('renders all three validated definitions in the scoped Policies UI', async ({ page }) => {
  await assertPolicyPage(page)
})
