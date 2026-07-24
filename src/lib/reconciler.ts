import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ApiError, PrivacyApiClient, readCollection, readResource } from './api.js'
import { writePrivateJson, writeResultJson } from './artifacts.js'
import { validateApplyContracts } from './contracts.js'
import { hashFile, deepMatches, getPath, project, resolveRefs, stableStringify } from './normalize.js'
import { buildPlan } from './planner.js'
import type { AuthSession, Checkpoint, JsonObject, PlanAction, PrivacyDemoManifest, RuntimeConfig, SavedPlan } from './types.js'

export interface ApplyOptions {
  planPath: string
  expectNoChanges: boolean
}

export interface ApplyReport {
  planId: string
  target: { host: string; tenantId: string; serviceCatalogueId: string; deploymentVersion: string }
  actions: { total: number; creates: number; updates: number; transitions: number; recoveredUnknownOutcomes: number }
  completedActionIds: string[]
  completedAt: string
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function exactlyOne(items: unknown[], predicate: (entry: Record<string, unknown>) => boolean, label: string): Record<string, unknown> {
  const matches = items.map(object).filter(predicate)
  if (matches.length !== 1) throw new Error(`${label}: Inventory phase expected exactly one record, found ${matches.length}`)
  return matches[0]!
}

async function assertInventoryReady(
  api: PrivacyApiClient,
  manifest: PrivacyDemoManifest,
  catalogueId: string,
  allowUnmanagedRecords: boolean,
): Promise<void> {
  const scoped = (path: string): string => `${path}?service_catalog_id=${encodeURIComponent(catalogueId)}`
  const systems = await api.getAll(scoped('inventory/systems'), 'list')
  if (!allowUnmanagedRecords && systems.length !== manifest.systems.length) throw new Error(`Inventory phase gate: expected ${manifest.systems.length} systems, found ${systems.length}`)
  const systemIds: Record<string, string> = {}
  for (const desired of manifest.systems) {
    const found = exactlyOne(systems, (entry) => text(entry.name) === desired.name && text(entry.service_catalog_id) === catalogueId, desired.key)
    const systemId = text(found.id)
    if (!systemId) throw new Error(`${desired.key}: Inventory system has no id`)
    systemIds[desired.key] = systemId
    const detail = readResource((await api.get(`inventory/systems/${systemId}`)).body, 'system')
    if (!deepMatches(detail, { name: desired.name, system_type: desired.type, description: desired.description, service_catalog_id: catalogueId })) throw new Error(`${desired.key}: Inventory system detail drift`)
  }

  const desiredDatasets = manifest.systems.flatMap((system) => system.datasets.map((dataset) => ({ system, dataset })))
  const datasets = await api.getAll(scoped('inventory/datasets'), 'list')
  if (!allowUnmanagedRecords && datasets.length !== desiredDatasets.length) throw new Error(`Inventory phase gate: expected ${desiredDatasets.length} datasets, found ${datasets.length}`)
  for (const desired of desiredDatasets) {
    const found = exactlyOne(datasets, (entry) => text(entry.name) === desired.dataset.name && text(entry.system_id) === systemIds[desired.system.key], desired.dataset.key)
    const datasetId = text(found.id)
    if (!datasetId) throw new Error(`${desired.dataset.key}: Inventory dataset has no id`)
    const detail = readResource((await api.get(`inventory/datasets/${datasetId}`)).body, 'dataset')
    if (!deepMatches(detail, { name: desired.dataset.name, dataset_type: desired.dataset.type, system_id: systemIds[desired.system.key]!, service_catalog_id: catalogueId })) throw new Error(`${desired.dataset.key}: Inventory dataset detail drift`)
  }

  const desiredFields = manifest.systems.flatMap((system) => system.datasets.flatMap((dataset) => dataset.fields.map((field) => ({ system, dataset, field }))))
  const findings = await api.getAll(scoped('inventory/findings'), 'list')
  if (!allowUnmanagedRecords && findings.length !== desiredFields.length) throw new Error(`Inventory phase gate: expected ${desiredFields.length} findings, found ${findings.length}`)
  for (const desired of desiredFields) {
    const found = exactlyOne(findings, (entry) => {
      const field = object(entry.field)
      const dataset = object(field.dataset)
      const system = object(dataset.system)
      return text(entry.category) === desired.field.category && text(entry.steward_status) === desired.field.status && text(field.name) === desired.field.name && text(field.data_type) === desired.field.dataType && text(dataset.name) === desired.dataset.name && text(system.name) === desired.system.name
    }, desired.field.key)
    const findingId = text(found.id)
    if (!findingId) throw new Error(`${desired.field.key}: Inventory finding has no id`)
    const detail = readResource((await api.get(`inventory/findings/${findingId}`)).body, 'finding')
    if (!deepMatches(detail, { id: findingId, category: desired.field.category, steward_status: desired.field.status })) throw new Error(`${desired.field.key}: Inventory finding detail drift`)
  }
}

function assertSavedPlan(value: unknown): SavedPlan {
  const plan = object(value)
  if (plan.schemaVersion !== 1 || typeof plan.planId !== 'string' || typeof plan.expiresAt !== 'string') throw new Error('Invalid saved plan schema')
  if (!Array.isArray(plan.actions) || !plan.target || typeof plan.target !== 'object') throw new Error('Saved plan is missing target/actions')
  for (const raw of plan.actions) {
    const action = object(raw)
    if (typeof action.id !== 'string' || !['POST', 'PUT'].includes(String(action.method)) || !action.expectedBefore || !action.after) {
      throw new Error('Saved plan contains an invalid action')
    }
  }
  return value as SavedPlan
}

export function loadSavedPlan(path: string): SavedPlan {
  return assertSavedPlan(JSON.parse(readFileSync(path, 'utf8')))
}

function emptyCheckpoint(plan: SavedPlan): Checkpoint {
  return {
    schemaVersion: 1,
    planId: plan.planId,
    completedActionIds: [],
    refs: { ...plan.resolvedRefs },
    actionResults: {},
    updatedAt: new Date().toISOString(),
  }
}

function loadCheckpoint(path: string, plan: SavedPlan): Checkpoint {
  if (!existsSync(path)) return emptyCheckpoint(plan)
  if ((statSync(path).mode & 0o077) !== 0) throw new Error('Checkpoint must not be accessible by group or others')
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Checkpoint
  if (parsed.schemaVersion !== 1 || parsed.planId !== plan.planId || !Array.isArray(parsed.completedActionIds)) {
    throw new Error('Checkpoint does not belong to the saved plan')
  }
  parsed.actionResults ??= {}
  parsed.refs ??= { ...plan.resolvedRefs }
  const expectedPrefix = plan.actions.slice(0, parsed.completedActionIds.length).map((action) => action.id)
  if (stableStringify(parsed.completedActionIds) !== stableStringify(expectedPrefix)) throw new Error('Checkpoint completed actions are not a valid plan prefix')
  return parsed
}

async function matchingCollection(api: PrivacyApiClient, action: PlanAction, refs: Record<string, string>): Promise<Record<string, unknown>[]> {
  if (action.expectedBefore.kind !== 'collection-count') throw new Error(`${action.id}: not a collection precondition`)
  const before = resolveRefs(action.expectedBefore, refs)
  const items = await api.getAll(before.path, before.collection)
  return items.map(object).filter((entry) => deepMatches(entry, before.match))
}

async function assertExpectedBefore(api: PrivacyApiClient, action: PlanAction, refs: Record<string, string>): Promise<void> {
  const before = resolveRefs(action.expectedBefore, refs)
  if (before.kind === 'collection-count') {
    const matches = await matchingCollection(api, action, refs)
    if (matches.length !== before.expectedCount) {
      throw new Error(`${action.id} drift: expected ${before.expectedCount} collection matches, found ${matches.length}`)
    }
    return
  }
  const response = await api.get(before.path)
  const resource = readResource(response.body, before.resource)
  const actual = project(resource, before.expected)
  if (stableStringify(actual) !== stableStringify(before.expected)) {
    throw new Error(`${action.id} drift: expected-before ${stableStringify(before.expected)}, found ${stableStringify(actual)}`)
  }
  for (const path of before.missingOrNull ?? []) {
    if (getPath(resource, path) != null) throw new Error(`${action.id} drift: expected ${path} to be missing or null`)
  }
}

async function recoverUnknownOutcome(api: PrivacyApiClient, action: PlanAction, refs: Record<string, string>): Promise<Record<string, unknown> | undefined> {
  if (action.completionEvidence) {
    const evidence = resolveRefs(action.completionEvidence, refs)
    const response = await api.get(evidence.path)
    const matches = readCollection(response.body, evidence.collection).map(object).filter((entry) => deepMatches(entry, evidence.match))
    if (matches.length > 1) throw new Error(`${action.id}: ambiguous workflow completion evidence (${matches.length} matches)`)
    return matches[0]
  }
  const before = resolveRefs(action.expectedBefore, refs)
  if (before.kind === 'collection-count') {
    const matches = await matchingCollection(api, action, refs)
    if (matches.length === before.expectedCount + 1) return matches[0]
    if (matches.length > before.expectedCount + 1) throw new Error(`${action.id}: ambiguous outcome produced ${matches.length} matches`)
    return undefined
  }
  const response = await api.get(before.path)
  const resource = readResource(response.body, before.resource)
  const after = resolveRefs(action.after, refs)
  const expectedBeforeAtAfterShape = project(before.expected, after)
  if (stableStringify(expectedBeforeAtAfterShape) === stableStringify(after)) return undefined
  return deepMatches(resource, after) ? resource : undefined
}

async function assertCompletedAction(api: PrivacyApiClient, action: PlanAction, refs: Record<string, string>): Promise<void> {
  // The public API exposes no consent read endpoint. This endpoint is explicitly
  // idempotent per (tenant, case, actor), so the owner-only checkpoint is the
  // only available resume evidence until export_generation supplies a signed event.
  if (action.kind === 'record-dsar-export-consent') return
  if (action.completionEvidence) {
    const evidence = resolveRefs(action.completionEvidence, refs)
    const matches = readCollection((await api.get(evidence.path)).body, evidence.collection).map(object).filter((entry) => deepMatches(entry, evidence.match))
    if (matches.length !== 1) throw new Error(`${action.id}: checkpoint completion evidence expected once, found ${matches.length}`)
    return
  }
  const before = resolveRefs(action.expectedBefore, refs)
  if (before.kind === 'collection-count') {
    const matches = await matchingCollection(api, action, refs)
    if (matches.length !== before.expectedCount + 1) throw new Error(`${action.id}: checkpoint create result is missing or ambiguous`)
    if (action.capture) {
      const actualId = typeof matches[0]?.id === 'string' ? matches[0].id : ''
      if (!actualId || refs[action.capture.ref] !== actualId) throw new Error(`${action.id}: checkpoint captured reference does not match server state`)
    }
    return
  }
  const resource = readResource((await api.get(before.path)).body, before.resource)
  const after = resolveRefs(action.after, refs)
  if (!deepMatches(resource, after)) throw new Error(`${action.id}: checkpoint after-state no longer matches server state`)
}

function capturedId(responseBody: unknown, resource: string): string {
  const created = readResource(responseBody, resource)
  if (typeof created.id !== 'string' || !created.id) throw new Error(`Write response data.${resource} has no id`)
  return created.id
}

function countKinds(actions: PlanAction[]): Pick<ApplyReport['actions'], 'creates' | 'updates' | 'transitions'> {
  let creates = 0
  let updates = 0
  let transitions = 0
  for (const action of actions) {
    if (action.kind.startsWith('create-')) creates += 1
    else if (['update-system', 'set-finding-status', 'link-ropa-dpia', 'update-dpia-mitigation'].includes(action.kind)) updates += 1
    else transitions += 1
  }
  return { creates, updates, transitions }
}

function checkpointPath(planPath: string, planId: string): string {
  return join(dirname(planPath), `.checkpoint-${planId}.json`)
}

export async function applyPlan(config: RuntimeConfig, manifest: PrivacyDemoManifest, auth: AuthSession, options: ApplyOptions): Promise<ApplyReport> {
  const plan = loadSavedPlan(options.planPath)
  if (Date.parse(plan.expiresAt) <= Date.now()) throw new Error('Saved plan is expired; generate a fresh plan')
  if (plan.target.webUrl !== config.webUrl.origin || plan.target.tenantId !== auth.tenantId) throw new Error('Saved plan target does not match authenticated runtime')
  const contracts = validateApplyContracts(config, auth.tenantId)
  if (plan.target.writerReservationId !== contracts.reservation.reservationId) throw new Error('Saved plan writer reservation identity changed')
  if (new Date(contracts.reservation.expiresAt).getTime() <= Date.now()) throw new Error('Writer reservation expired before apply')
  if (plan.target.manifestHash !== hashFile(config.manifestPath)) throw new Error('Manifest changed after planning')

  const cpPath = checkpointPath(options.planPath, plan.planId)
  const checkpoint = loadCheckpoint(cpPath, plan)
  const completed = new Set(checkpoint.completedActionIds)
  const fresh = await buildPlan(config, manifest, auth)
  if (stableStringify(fresh.target) !== stableStringify(plan.target)) throw new Error('Target, deployment, profile, reset, or reservation binding changed after planning')
  if (completed.size === 0 && stableStringify(fresh.actions) !== stableStringify(plan.actions)) throw new Error('Server state changed after planning; generate a fresh plan')
  if (options.expectNoChanges && plan.actions.length !== 0) throw new Error(`Expected a no-change plan, but ${plan.actions.length} action(s) were planned`)

  const api = new PrivacyApiClient(config.apiUrl, auth.accessToken, auth.tenantId)
  for (const action of plan.actions.slice(0, checkpoint.completedActionIds.length)) await assertCompletedAction(api, action, checkpoint.refs)
  let recoveredUnknownOutcomes = 0
  let inventoryVerified = false
  for (const action of plan.actions) {
    if (completed.has(action.id)) continue
    if (!inventoryVerified && action.phase > 2) {
      await assertInventoryReady(api, manifest, plan.target.serviceCatalogueId, config.allowUnmanagedRecords)
      inventoryVerified = true
    }
    for (const dependency of action.dependencies) if (!completed.has(dependency)) throw new Error(`${action.id}: dependency ${dependency} is incomplete`)
    validateApplyContracts(config, auth.tenantId)
    if (config.resetContractPath && hashFile(config.resetContractPath) !== plan.target.resetContractHash) throw new Error('Reset contract changed during apply')
    if (config.writerReservationPath && hashFile(config.writerReservationPath) !== plan.target.writerReservationHash) throw new Error('Writer reservation changed during apply')
    if (Date.parse(plan.expiresAt) <= Date.now()) throw new Error('Saved plan expired during apply')
    await assertExpectedBefore(api, action, checkpoint.refs)
    const path = resolveRefs(action.path, checkpoint.refs)
    const body = resolveRefs(action.body ?? {}, checkpoint.refs)
    const idempotencyKey = `${plan.planId}_${action.id}`
    let status = 0
    let responseBody: unknown
    let recovered = false
    try {
      const response = action.method === 'POST'
        ? await api.post(path, body, idempotencyKey)
        : await api.put(path, body, idempotencyKey)
      status = response.status
      responseBody = response.body
    } catch (error) {
      if (error instanceof ApiError) throw error
      const recoveredResource = await recoverUnknownOutcome(api, action, checkpoint.refs)
      if (!recoveredResource) throw error
      responseBody = { data: { [action.capture?.resource ?? 'resource']: recoveredResource } }
      status = 299
      recovered = true
      recoveredUnknownOutcomes += 1
    }
    if (action.capture) checkpoint.refs[action.capture.ref] = capturedId(responseBody, action.capture.resource)
    completed.add(action.id)
    checkpoint.completedActionIds = [...completed]
    checkpoint.actionResults[action.id] = { status, ...(recovered ? { recoveredAfterUnknownOutcome: true } : {}) }
    checkpoint.updatedAt = new Date().toISOString()
    writePrivateJson(cpPath, checkpoint)
  }
  if (!inventoryVerified) await assertInventoryReady(api, manifest, plan.target.serviceCatalogueId, config.allowUnmanagedRecords)

  const counts = countKinds(plan.actions)
  const report: ApplyReport = {
    planId: plan.planId,
    target: {
      host: config.webUrl.hostname,
      tenantId: auth.tenantId,
      serviceCatalogueId: plan.target.serviceCatalogueId,
      deploymentVersion: plan.target.deploymentVersion,
    },
    actions: { total: plan.actions.length, ...counts, recoveredUnknownOutcomes },
    completedActionIds: checkpoint.completedActionIds,
    completedAt: new Date().toISOString(),
  }
  writeResultJson(join(config.resultsDir, 'apply.json'), report)
  return report
}
