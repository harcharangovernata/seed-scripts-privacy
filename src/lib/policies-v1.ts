import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ApiError, PrivacyApiClient, readCollection, unwrapData } from './api.js'
import { writePrivateJson } from './artifacts.js'
import type {
  JsonObject,
  ManifestPolicy,
  PolicyFamily,
  PolicyStatus,
  PolicyValidationStatus,
  PrivacyConditionPlan,
} from './types.js'

export interface PolicyTemplateReference {
  id: 'data_masking' | 'data_retention' | 'access_control'
  version: '1.0.0'
}

export interface PolicyRecord {
  id: string
  serviceCatalogueId: string
  policyType: PolicyFamily
  name: string
  status: PolicyStatus
  validationStatus: PolicyValidationStatus
  version: number
  raw: Record<string, unknown>
}

export interface PolicyReference {
  id: string
  label: string
}

export interface PolicyReferenceSet {
  taxonomyVersion: string
  categories: PolicyReference[]
  stewards: PolicyReference[]
}

export interface PolicyRuntimeTarget {
  platformAssetId: string
  label: string
  fieldAssetId: string
  fieldName: string
}

export type PolicyScopeMode = 'category-only' | 'field-only'

export interface PolicyRunLedger {
  schemaVersion: 1
  runId: string
  tenantId: string
  catalogueId: string
  policyIds: string[]
  createdAt: string
  updatedAt: string
}

export const POLICY_LEDGER_FILE = 'policies-v1-owned.json'

const families = new Set<PolicyFamily>(['masking', 'retention', 'access'])
const statuses = new Set<PolicyStatus>(['draft', 'validated'])
const validationStatuses = new Set<PolicyValidationStatus>(['not_validated', 'invalid', 'validated'])

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Policy response is missing ${field}`)
  return value
}

function integer(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new Error(`Policy response has invalid ${field}`)
  return value
}

function policyPayload(value: unknown): Record<string, unknown> {
  const data = unwrapData(value)
  if (data.policy && typeof data.policy === 'object' && !Array.isArray(data.policy)) return data.policy as Record<string, unknown>
  if (data.resource && typeof data.resource === 'object' && !Array.isArray(data.resource)) return data.resource as Record<string, unknown>
  return data
}

export function parsePolicy(value: unknown): PolicyRecord {
  const raw = policyPayload(value)
  const policyType = text(raw.policy_type, 'policy_type') as PolicyFamily
  const status = text(raw.status, 'status') as PolicyStatus
  const validationStatus = text(raw.validation_status, 'validation_status') as PolicyValidationStatus
  if (!families.has(policyType)) throw new Error(`Policy response has unsupported policy_type: ${policyType}`)
  if (!statuses.has(status)) throw new Error(`Policy response has unsupported status: ${status}`)
  if (!validationStatuses.has(validationStatus)) throw new Error(`Policy response has unsupported validation_status: ${validationStatus}`)
  return {
    id: text(raw.id, 'id'),
    serviceCatalogueId: text(raw.service_catalog_id, 'service_catalog_id'),
    policyType,
    name: text(raw.name, 'name'),
    status,
    validationStatus,
    version: integer(raw.version, 'version'),
    raw,
  }
}

function collection(value: unknown, keys: string[]): unknown[] {
  const data = unwrapData(value)
  for (const key of keys) {
    if (Array.isArray(data[key])) return data[key]
  }
  throw new Error(`Expected one of the response collections: ${keys.join(', ')}`)
}

function policyList(value: unknown): PolicyRecord[] {
  return collection(value, ['list', 'policies']).map(parsePolicy)
}

function reference(value: unknown, label: string): PolicyReference {
  const entry = object(value)
  const id = text(entry.id ?? entry.key ?? entry.value, `${label}.id`)
  const display = text(entry.label ?? entry.name ?? entry.display_name ?? id, `${label}.label`)
  return { id, label: display }
}

function encode(value: string): string {
  return encodeURIComponent(value)
}

function addUtcDays(days: number): string {
  const date = new Date()
  date.setUTCHours(0, 0, 0, 0)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

function templateObject(value: ManifestPolicy['template']): JsonObject {
  return { id: value.id, version: value.version }
}

function conditionPlanObject(value: PrivacyConditionPlan): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject
}

function actionObject(value: ManifestPolicy['action']): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject
}

function scopedCategory(desired: ManifestPolicy, references: PolicyReferenceSet): PolicyReference | undefined {
  const serializedPlan = JSON.stringify(desired.conditionPlan)
  return references.categories.find((item) => serializedPlan.includes(`\"value\":\"${item.id}\"`)) ?? references.categories[0]
}

export function ownedPolicyName(runId: string, name: string): string {
  return `[policies-v1:${runId}] ${name}`
}

export function validatePolicyRunId(value: string): string {
  const runId = value.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/.test(runId)) {
    throw new Error('POLICIES_V1_RUN_ID must be 8-64 ASCII letters, numbers, underscores, or hyphens')
  }
  return runId
}

export function createPolicyBody(catalogueId: string, desired: ManifestPolicy, runId: string): JsonObject {
  return {
    service_catalog_id: catalogueId,
    policy_type: desired.family,
    name: ownedPolicyName(runId, desired.name),
    description: desired.description,
    purpose: desired.purpose,
    template: templateObject(desired.template),
  }
}

export function updatePolicyBody(
  catalogueId: string,
  desired: ManifestPolicy,
  runId: string,
  expectedVersion: number,
  references: PolicyReferenceSet,
  runtimeTarget?: PolicyRuntimeTarget,
  scopeMode: PolicyScopeMode = 'category-only',
): JsonObject {
  const category = scopedCategory(desired, references)
  const steward = references.stewards[0]
  if (scopeMode === 'category-only' && !category) throw new Error('Policies V1 requires at least one authoritative category reference')
  if (scopeMode === 'field-only' && !runtimeTarget) throw new Error('Policies V1 field-only scope requires a canonical runtime field')
  if (!steward) throw new Error('Policies V1 requires at least one authoritative steward reference')
  return {
    service_catalog_id: catalogueId,
    expected_version: expectedVersion,
    policy_type: desired.family,
    name: ownedPolicyName(runId, desired.name),
    description: desired.description,
    purpose: desired.purpose,
    owner_id: steward.id,
    review_at: addUtcDays(desired.reviewAfterDays),
    template: templateObject(desired.template),
    ...(runtimeTarget
      ? {
          data_scope: {
            kind: 'table',
            platform_asset_id: runtimeTarget.platformAssetId,
          },
        }
      : {}),
    scope: scopeMode === 'field-only'
      ? {
          // A canonical field is an equally valid scope boundary. Do not make
          // the editor invent a category when the author deliberately chose a
          // field-only policy.
          taxonomy_version: '',
          category_ids: [],
          field_keys: [runtimeTarget!.fieldAssetId],
        }
      : {
          taxonomy_version: references.taxonomyVersion,
          // Prefer the category explicitly referenced by the condition plan so
          // the condition cannot escape that authoritative boundary.
          category_ids: [category!.id],
        },
    condition_plan: conditionPlanObject(desired.conditionPlan),
    action: actionObject(desired.action),
    priority: desired.priority,
  }
}

function editableBody(record: PolicyRecord, expectedVersion: number): JsonObject {
  const raw = record.raw
  const result: JsonObject = {
    service_catalog_id: record.serviceCatalogueId,
    expected_version: expectedVersion,
    policy_type: record.policyType,
    name: record.name,
    description: `${typeof raw.description === 'string' ? raw.description : ''} [cleanup draft]`.trim(),
    purpose: typeof raw.purpose === 'string' ? raw.purpose : 'Policies V1 cleanup',
    priority: typeof raw.priority === 'number' ? raw.priority : 100,
  }
  for (const key of ['owner_id', 'review_at', 'template', 'scope', 'condition_plan', 'action'] as const) {
    const value = raw[key]
    if (value !== undefined && value !== null) result[key] = value as JsonObject[string]
  }
  return result
}

export class PoliciesV1Api {
  constructor(private readonly api: PrivacyApiClient) {}

  async list(catalogueId: string): Promise<PolicyRecord[]> {
    const response = await this.api.get(`policies?service_catalog_id=${encode(catalogueId)}&limit=100&offset=0`)
    return policyList(response.body)
  }

  async get(catalogueId: string, id: string): Promise<PolicyRecord> {
    return parsePolicy((await this.api.get(`policies/${encode(id)}?service_catalog_id=${encode(catalogueId)}`)).body)
  }

  async create(catalogueId: string, desired: ManifestPolicy, runId: string, idempotencyKey: string): Promise<PolicyRecord> {
    return parsePolicy((await this.api.post('policies', createPolicyBody(catalogueId, desired, runId), idempotencyKey)).body)
  }

  async update(
    catalogueId: string,
    id: string,
    desired: ManifestPolicy,
    runId: string,
    expectedVersion: number,
    references: PolicyReferenceSet,
    runtimeTarget?: PolicyRuntimeTarget,
    scopeMode: PolicyScopeMode = 'category-only',
  ): Promise<PolicyRecord> {
    const body = updatePolicyBody(catalogueId, desired, runId, expectedVersion, references, runtimeTarget, scopeMode)
    return parsePolicy((await this.api.put(`policies/${encode(id)}`, body)).body)
  }

  async validate(catalogueId: string, id: string, expectedVersion: number): Promise<PolicyRecord> {
    const body: JsonObject = { service_catalog_id: catalogueId, expected_version: expectedVersion }
    return parsePolicy((await this.api.post(`policies/${encode(id)}/validate`, body)).body)
  }

  async delete(catalogueId: string, id: string, expectedVersion: number): Promise<void> {
    await this.api.delete(`policies/${encode(id)}?service_catalog_id=${encode(catalogueId)}&expected_version=${expectedVersion}`)
  }

  async templates(catalogueId: string): Promise<PolicyTemplateReference[]> {
    const items = collection((await this.api.get(`policies/templates?service_catalog_id=${encode(catalogueId)}`)).body, ['list', 'templates'])
    return items.map((value) => {
      const item = object(value)
      return {
        id: text(item.id, 'template.id') as PolicyTemplateReference['id'],
        version: text(item.version, 'template.version') as '1.0.0',
      }
    })
  }

  async references(catalogueId: string): Promise<PolicyReferenceSet> {
    const categoriesBody = (await this.api.get(`policies/references/categories?service_catalog_id=${encode(catalogueId)}`)).body
    const categoryData = unwrapData(categoriesBody)
    const taxonomyVersion = text(categoryData.taxonomy_version, 'taxonomy_version')
    const categories = collection(categoriesBody, ['list', 'categories']).map((value) => reference(value, 'category'))
    const stewardsBody = (await this.api.get(`policies/references/stewards?service_catalog_id=${encode(catalogueId)}`)).body
    const stewards = collection(stewardsBody, ['list', 'stewards']).map((value) => reference(value, 'steward'))
    return { taxonomyVersion, categories, stewards }
  }

  async runtimeTarget(catalogueId: string, preferredCategory?: string): Promise<PolicyRuntimeTarget> {
    const response = await this.api.get(`inventory/datasets?service_catalog_id=${encode(catalogueId)}&limit=100&offset=0`)
    const items = collection(response.body, ['list', 'datasets'])
    const fieldsResponse = await this.api.get(`inventory/fields?service_catalog_id=${encode(catalogueId)}&limit=100&offset=0`)
    const fields = collection(fieldsResponse.body, ['list', 'fields']).map(object)
    const field = preferredCategory
      ? fields.find((item) => item.classification_category === preferredCategory && typeof item.platform_asset_id === 'string')
      : fields.find((item) => typeof item.platform_asset_id === 'string')
    if (!field || typeof field.dataset_id !== 'string' || typeof field.platform_asset_id !== 'string' || typeof field.name !== 'string') {
      if (preferredCategory) {
        throw new Error(`Policies V1 runtime verification requires a classified ${preferredCategory} field`)
      }
      throw new Error('Policies V1 runtime verification requires one inventory field with a canonical platform_asset_id')
    }
    const preferredDatasetID = field.dataset_id
    for (const value of items) {
      const item = object(value)
      if (preferredDatasetID && item.id !== preferredDatasetID) continue
      const platformAssetId = item.platform_asset_id
      if (typeof platformAssetId !== 'string' || !platformAssetId.trim()) continue
      const labelValue = item.name ?? item.display_name ?? platformAssetId
      return {
        platformAssetId: platformAssetId.trim(),
        label: typeof labelValue === 'string' && labelValue.trim() ? labelValue.trim() : platformAssetId.trim(),
        fieldAssetId: field.platform_asset_id.trim(),
        fieldName: field.name.trim(),
      }
    }
    throw new Error('Policies V1 runtime verification requires one inventory dataset with a canonical platform_asset_id')
  }

  async makeValidatedPolicyDraft(catalogueId: string, record: PolicyRecord): Promise<PolicyRecord> {
    if (record.status === 'draft') return record
    return parsePolicy((await this.api.put(`policies/${encode(record.id)}`, editableBody(record, record.version))).body)
  }
}

export function createPolicyRunLedger(runId: string, tenantId: string, catalogueId: string): PolicyRunLedger {
  const now = new Date().toISOString()
  return { schemaVersion: 1, runId, tenantId, catalogueId, policyIds: [], createdAt: now, updatedAt: now }
}

export function loadPolicyRunLedger(path: string, expected: Pick<PolicyRunLedger, 'runId' | 'tenantId' | 'catalogueId'>): PolicyRunLedger {
  if (!existsSync(path)) return createPolicyRunLedger(expected.runId, expected.tenantId, expected.catalogueId)
  const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<PolicyRunLedger>
  if (value.schemaVersion !== 1 || value.runId !== expected.runId || value.tenantId !== expected.tenantId || value.catalogueId !== expected.catalogueId) {
    throw new Error('Refusing to use a Policies V1 ownership ledger for a different run, tenant, or catalogue')
  }
  if (!Array.isArray(value.policyIds) || value.policyIds.some((id) => typeof id !== 'string' || !id)) {
    throw new Error('Policies V1 ownership ledger contains invalid policy IDs')
  }
  return value as PolicyRunLedger
}

export function savePolicyRunLedger(path: string, ledger: PolicyRunLedger): void {
  ledger.updatedAt = new Date().toISOString()
  writePrivateJson(path, ledger)
}

export function policyLedgerPath(resultsDir: string): string {
  return join(resultsDir, POLICY_LEDGER_FILE)
}

export async function cleanupOwnedPolicies(api: PoliciesV1Api, ledger: PolicyRunLedger, ledgerPath: string): Promise<void> {
  for (const id of [...ledger.policyIds]) {
    let policy: PolicyRecord
    try {
      policy = await api.get(ledger.catalogueId, id)
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        ledger.policyIds = ledger.policyIds.filter((ownedId) => ownedId !== id)
        savePolicyRunLedger(ledgerPath, ledger)
        continue
      }
      throw error
    }
    policy = await api.makeValidatedPolicyDraft(ledger.catalogueId, policy)
    await api.delete(ledger.catalogueId, policy.id, policy.version)
    ledger.policyIds = ledger.policyIds.filter((ownedId) => ownedId !== id)
    savePolicyRunLedger(ledgerPath, ledger)
  }
}
