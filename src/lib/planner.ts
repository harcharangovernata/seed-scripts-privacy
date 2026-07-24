import { readFileSync } from 'node:fs'
import { PrivacyApiClient, readCollection, readResource, unwrapData } from './api.js'
import { hashFile, hashValue, newPlanId, project, resolveRefs, stableStringify } from './normalize.js'
import type {
  AuthSession,
  JsonObject,
  ManifestDPIA,
  ManifestDSAR,
  ManifestRoPA,
  PlanAction,
  PrivacyDemoManifest,
  RuntimeConfig,
  SavedPlan,
  TargetBinding,
} from './types.js'

interface PlannerContext {
  config: RuntimeConfig
  manifest: PrivacyDemoManifest
  auth: AuthSession
  api: PrivacyApiClient
  catalogueId: string
  actions: PlanAction[]
  refs: Record<string, string>
  existing: Record<string, Record<string, unknown>>
  completedTasks: Record<string, Set<string>>
}

const SCOPED = (path: string, catalogueId: string): string => `${path}${path.includes('?') ? '&' : '?'}service_catalog_id=${encodeURIComponent(catalogueId)}`
const ref = (key: string): string => `\${ref:${key}}`

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function id(value: unknown, label: string): string {
  const found = string(object(value).id)
  if (!found) throw new Error(`${label}: response has no id`)
  return found
}

function exactBy(items: unknown[], predicate: (item: Record<string, unknown>) => boolean, label: string): Record<string, unknown> | undefined {
  const matches = items.map(object).filter(predicate)
  if (matches.length > 1) throw new Error(`${label}: ambiguous desired-state match (${matches.length})`)
  return matches[0]
}

function completedTaskTypes(body: unknown): Set<string> {
  return new Set(readCollection(body, 'events').map(object)
    .filter((event) => string(event.to_status) === 'completed')
    .map((event) => string(event.task_type))
    .filter(Boolean))
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical).sort((left, right) => stableStringify(left).localeCompare(stableStringify(right)))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined && entry !== null && entry !== '')
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonical(entry)]))
  }
  return value
}

function assertDesiredProjection(actual: Record<string, unknown>, expected: Record<string, unknown>, label: string): void {
  const actualProjection = project(actual, expected as JsonObject)
  if (stableStringify(canonical(actualProjection)) !== stableStringify(canonical(expected))) {
    throw new Error(`${label}: existing record drift requires a reset or manual review`)
  }
}

function assertNoUnmanaged(
  items: unknown[],
  isDesired: (item: Record<string, unknown>) => boolean,
  label: string,
  allowUnmanagedRecords = false,
): void {
  if (allowUnmanagedRecords) return
  const unmanaged = items.map(object).filter((item) => !isDesired(item))
  if (unmanaged.length) {
    const identities = unmanaged.slice(0, 5).map((item) => string(item.name) || string(item.case_id) || string(item.id) || 'unknown')
    throw new Error(`${label}: dedicated demo tenant contains unmanaged records: ${identities.join(', ')}`)
  }
}

function inferredAfter(kind: string, body: JsonObject | undefined): JsonObject {
  const statuses: Record<string, string> = {
    'set-finding-status': string(body?.status),
    'ropa-request-review': 'in_review',
    'ropa-approve': 'approved',
    'ropa-owner-accept': 'approved',
    'ropa-publish': 'published',
    'dpia-lock-risks': 'draft',
    'dpia-assess': 'in_review',
    'dpia-lock-mitigations': 'in_review',
    'dpia-approve': 'approved',
    'dpia-publish': 'published',
    'verify-dsar-identity': body?.verified === false ? 'rejected' : 'awaiting_data_collection',
  }
  const status = statuses[kind]
  return status ? { status } : (body ?? {})
}

function addAction(ctx: PlannerContext, input: Omit<PlanAction, 'id' | 'after'> & { after?: JsonObject }): PlanAction {
  const action: PlanAction = {
    ...input,
    after: input.after ?? inferredAfter(input.kind, input.body),
    id: `A${String(ctx.actions.length + 1).padStart(3, '0')}`,
  }
  ctx.actions.push(action)
  return action
}

function resourcePrecondition(path: string, resource: string, expected: JsonObject, missingOrNull: string[] = []): PlanAction['expectedBefore'] {
  return { kind: 'resource-projection', path, resource, expected, ...(missingOrNull.length ? { missingOrNull } : {}) }
}

function collectionPrecondition(path: string, collection: string, match: JsonObject, expectedCount: number): PlanAction['expectedBefore'] {
  return { kind: 'collection-count', path, collection, match, expectedCount }
}

function assertRoles(auth: AuthSession): void {
  const admin = auth.roles.some((role) => ['admin', 'super_admin'].includes(role))
  const dpo = admin || auth.roles.includes('privacy_dpo')
  if (!admin) throw new Error('The demo account must carry primary admin or super_admin for Privacy Notice creation')
  if (!dpo) throw new Error('The demo account must carry privacy_dpo, admin, or super_admin for workflow publication')
}

async function resolveCatalogue(api: PrivacyApiClient, configured?: string): Promise<string> {
  const response = await api.get('service-catalogues')
  const catalogues = readCollection(response.body, 'catalogues').map(object)
  const candidates = configured ? catalogues.filter((entry) => string(entry.id) === configured) : catalogues
  if (candidates.length !== 1) {
    throw new Error(configured ? `Configured service catalogue is not visible: ${configured}` : `Expected one visible service catalogue; found ${catalogues.length}. Set DEMO_SERVICE_CATALOGUE_ID.`)
  }
  return id(candidates[0], 'service catalogue')
}

async function validateReadOnlyPrerequisites(ctx: PlannerContext): Promise<string> {
  const org = unwrapData((await ctx.api.get('org-profile')).body)
  if (org.complete !== true) throw new Error(`Org Profile is incomplete: ${JSON.stringify(org.missing_fields ?? [])}`)

  const requiresSubjectData = ctx.manifest.dsars.some((dsar) => ['data_collection', 'review', 'completed'].includes(dsar.target))
  if (requiresSubjectData) {
    const connectorStatus = unwrapData((await ctx.api.get('connector-status')).body)
    if (connectorStatus.connected !== true) {
      throw new Error('The desired DSAR workflow requires the deployed connector-backed subject-data adapter')
    }
  }

  const publishedSensitive = ctx.manifest.ropas.some((ropa) =>
    ropa.target === 'published' && (ropa.highRiskAttestation || ropa.dataCategories.some((category) => /^(spi|phi|pci\.|sensitive)/i.test(category))),
  )
  if (publishedSensitive) {
    const profile = object(org.profile)
    if (profile.ndgp_status !== 'registered' || !string(profile.ndgp_registration_id)) {
      throw new Error('Published sensitive processing requires registered NDGP status and registration ID')
    }
  }

  const settings = unwrapData((await ctx.api.get('settings/privacy')).body).settings
  if (!settings || typeof settings !== 'object') throw new Error('Privacy Settings response is missing data.settings')
  await ctx.api.get('settings/privacy/schema')
  if (ctx.config.confirmSettingsValidateReadOnly) {
    const validation = unwrapData((await ctx.api.post('settings/validate', {
      settings: settings as JsonObject,
      ...(ctx.manifest.settingsValidationGroup ? { group: ctx.manifest.settingsValidationGroup } : {}),
    })).body)
    if (validation.valid !== true) throw new Error(`Privacy Settings validation failed: ${stableStringify(validation.errors ?? {})}`)
  }
  return hashValue({ profile: org.profile, complete: org.complete, missing_fields: org.missing_fields })
}

async function targetBinding(config: RuntimeConfig, api: PrivacyApiClient, tenantId: string, catalogueId: string, orgProfileFingerprint: string): Promise<TargetBinding> {
  const health = unwrapData((await api.get(new URL(config.healthUrl).toString())).body)
  const deploymentVersion = config.deploymentVersionOverride || string(health.version)
  if (!deploymentVersion) throw new Error('Privacy health did not expose version; set DEMO_DEPLOYMENT_VERSION explicitly')
  if (!['ok', 'healthy', 'ready'].includes(string(health.status).toLowerCase())) throw new Error(`Privacy health is not ready: ${string(health.status) || 'missing status'}`)
  const fingerprintFields = {
    origin: config.healthUrl.origin,
    module: health.module,
    version: deploymentVersion,
    build_time: health.build_time,
  }
  return {
    webUrl: config.webUrl.origin,
    apiUrl: config.apiUrl.toString(),
    tenantId,
    serviceCatalogueId: catalogueId,
    reconciliationMode: config.allowUnmanagedRecords ? 'coexist' : 'exclusive',
    deploymentVersion,
    deploymentFingerprint: hashValue(fingerprintFields),
    orgProfileFingerprint,
    manifestHash: hashFile(config.manifestPath),
    resetContractHash: config.resetContractPath ? hashFile(config.resetContractPath) : 'missing',
    writerReservationHash: config.writerReservationPath ? hashFile(config.writerReservationPath) : 'missing',
    writerReservationId: config.writerReservationPath ? string(loadContract(config.writerReservationPath).reservationId) : 'missing',
  }
}

async function planInventory(ctx: PlannerContext): Promise<void> {
  const systemPath = SCOPED('inventory/systems', ctx.catalogueId)
  const systems = await ctx.api.getAll(systemPath, 'list')
  const datasetPath = SCOPED('inventory/datasets', ctx.catalogueId)
  const datasets = await ctx.api.getAll(datasetPath, 'list')
  const findingPath = SCOPED('inventory/findings', ctx.catalogueId)
  const findings = await ctx.api.getAll(findingPath, 'list')
  const desiredSystemNames = new Set(ctx.manifest.systems.map((system) => system.name))
  assertNoUnmanaged(systems, (entry) => desiredSystemNames.has(string(entry.name)), 'Inventory systems', ctx.config.allowUnmanagedRecords)
  const systemNamesById = new Map(systems.map((entry) => [string(object(entry).id), string(object(entry).name)]))
  const desiredDatasetKeys = new Set(ctx.manifest.systems.flatMap((system) => system.datasets.map((dataset) => `${system.name}\u0000${dataset.name}`)))
  assertNoUnmanaged(datasets, (entry) => {
    const dataset = object(entry)
    const systemName = string(object(dataset.system).name) || systemNamesById.get(string(dataset.system_id)) || ''
    return desiredDatasetKeys.has(`${systemName}\u0000${string(dataset.name)}`)
  }, 'Inventory datasets', ctx.config.allowUnmanagedRecords)
  const desiredFindingKeys = new Set(ctx.manifest.systems.flatMap((system) => system.datasets.flatMap((dataset) => dataset.fields.map((field) => `${system.name}\u0000${dataset.name}\u0000${field.name}\u0000${field.category}`))))
  assertNoUnmanaged(findings, (entry) => {
    const nestedField = object(entry.field)
    const nestedDataset = object(nestedField.dataset)
    const nestedSystem = object(nestedDataset.system)
    return desiredFindingKeys.has(`${string(nestedSystem.name)}\u0000${string(nestedDataset.name)}\u0000${string(nestedField.name)}\u0000${string(entry.category)}`)
  }, 'Inventory findings', ctx.config.allowUnmanagedRecords)

  for (const desired of ctx.manifest.systems) {
    const existing = exactBy(
      systems,
      (entry) => string(entry.name) === desired.name && string(entry.service_catalog_id) === ctx.catalogueId,
      `system ${desired.name}`,
    )
    let systemDependency: string[] = []
    if (existing) {
      ctx.refs[desired.key] = id(existing, desired.key)
      const expected = { name: string(existing.name), system_type: string(existing.system_type), description: string(existing.description) }
      const after = { name: desired.name, system_type: desired.type, description: desired.description }
      if (stableStringify(expected) !== stableStringify(after)) {
        const action = addAction(ctx, {
          phase: 1,
          kind: 'update-system',
          resourceKey: desired.key,
          description: `Update Inventory system ${desired.name}`,
          method: 'PUT',
          path: `inventory/systems/${ctx.refs[desired.key]}`,
          body: after,
          dependencies: [],
          expectedBefore: resourcePrecondition(`inventory/systems/${ctx.refs[desired.key]}`, 'system', expected),
        })
        systemDependency = [action.id]
      }
    } else {
      const action = addAction(ctx, {
        phase: 1,
        kind: 'create-system',
        resourceKey: desired.key,
        description: `Create Inventory system ${desired.name}`,
        method: 'POST',
        path: 'inventory/systems',
        body: {
          name: desired.name,
          system_type: desired.type,
          description: desired.description,
          service_catalog_id: ctx.catalogueId,
          metadata: { managed_by: 'privacy-demo', manifest: ctx.manifest.id },
        },
        dependencies: [],
        expectedBefore: collectionPrecondition(systemPath, 'list', { name: desired.name, service_catalog_id: ctx.catalogueId }, 0),
        capture: { ref: desired.key, resource: 'system' },
      })
      systemDependency = [action.id]
    }

    for (const dataset of desired.datasets) {
      const existingDataset = exactBy(datasets, (entry) => {
        const systemName = string(object(entry.system).name) || systemNamesById.get(string(entry.system_id)) || ''
        return systemName === desired.name && string(entry.name) === dataset.name
      }, dataset.key)
      if (existingDataset) assertDesiredProjection(existingDataset, {
        name: dataset.name,
        dataset_type: dataset.type,
        service_catalog_id: ctx.catalogueId,
      }, dataset.key)
      for (const field of dataset.fields) {
        const match: JsonObject = {
          category: field.category,
          field: { name: field.name, dataset: { name: dataset.name, system: { name: desired.name } } },
        }
        const existingFinding = exactBy(
          findings,
          (entry) => {
            const nestedField = object(entry.field)
            const nestedDataset = object(nestedField.dataset)
            const nestedSystem = object(nestedDataset.system)
            return string(entry.category) === field.category && string(nestedField.name) === field.name && string(nestedDataset.name) === dataset.name && string(nestedSystem.name) === desired.name
          },
          `finding ${desired.name}/${dataset.name}/${field.name}/${field.category}`,
        )
        let findingDependency = [...systemDependency]
        if (existingFinding) {
          ctx.refs[field.key] = id(existingFinding, field.key)
          const actualField = object(existingFinding.field)
          const actualDataset = object(actualField.dataset)
          assertDesiredProjection(actualField, { name: field.name, data_type: field.dataType, service_catalog_id: ctx.catalogueId }, field.key)
          assertDesiredProjection(actualDataset, { name: dataset.name, dataset_type: dataset.type, service_catalog_id: ctx.catalogueId }, dataset.key)
          assertDesiredProjection(existingFinding, { category: field.category, service_catalog_id: ctx.catalogueId }, field.key)
        } else {
          const create = addAction(ctx, {
            phase: 2,
            kind: 'create-manual-finding',
            resourceKey: field.key,
            description: `Create ${field.category} finding for ${dataset.name}.${field.name}`,
            method: 'POST',
            path: 'inventory/findings',
            body: {
              system_id: ref(desired.key),
              dataset_name: dataset.name,
              dataset_type: dataset.type,
              field_name: field.name,
              data_type: field.dataType,
              category: field.category,
              ...(field.confidence === undefined ? {} : { confidence: field.confidence }),
              notes: field.notes || `Managed by ${ctx.manifest.id}`,
            },
            dependencies: findingDependency,
            expectedBefore: collectionPrecondition(findingPath, 'list', match, 0),
            capture: { ref: field.key, resource: 'finding' },
          })
          findingDependency = [create.id]
        }

        const currentStatus = existingFinding ? string(existingFinding.steward_status) : 'pending'
        if (currentStatus !== field.status) {
          if (currentStatus !== 'pending') throw new Error(`${field.key}: finalized finding is ${currentStatus}, cannot reconcile to ${field.status}`)
          addAction(ctx, {
            phase: 2,
            kind: 'set-finding-status',
            resourceKey: field.key,
            description: `Set ${dataset.name}.${field.name} finding to ${field.status}`,
            method: 'PUT',
            path: `inventory/findings/${ref(field.key)}/status`,
            body: {
              status: field.status,
              notes: field.notes || `Managed by ${ctx.manifest.id}`,
              service_catalog_id: ctx.catalogueId,
              suppress_auto_origination: true,
            },
            dependencies: findingDependency,
            expectedBefore: resourcePrecondition(`inventory/findings/${ref(field.key)}`, 'finding', { id: ref(field.key), steward_status: 'pending' }),
            after: { steward_status: field.status },
          })
        }
      }
    }
  }
}

async function planNotices(ctx: PlannerContext): Promise<void> {
  const path = 'notices'
  const notices = await ctx.api.getAll(path, 'notices')
  const noticeObjects = notices.map(object)
  const desiredPurposes = new Set(ctx.manifest.notices.map((notice) => notice.purpose.trim().toLowerCase()))
  assertNoUnmanaged(
    noticeObjects,
    (notice) => desiredPurposes.has(string(notice.purpose).trim().toLowerCase()) && !notice.superseded_at,
    'Privacy Notices',
    ctx.config.allowUnmanagedRecords,
  )
  const now = Date.now()
  let maxVersion = noticeObjects.reduce<number>((max, notice) => Math.max(max, Number(notice.version) || 0), 0)
  for (const desired of ctx.manifest.notices) {
    const live = noticeObjects.filter((notice) =>
      string(notice.purpose).trim().toLowerCase() === desired.purpose.trim().toLowerCase() &&
      !notice.superseded_at && Date.parse(string(notice.effective_at)) <= now,
    )
    if (live.length > 1) throw new Error(`${desired.key}: multiple live notices match purpose`)
    if (live.length === 1) {
      assertDesiredProjection(live[0]!, {
        purpose: desired.purpose,
        effective_at: desired.effectiveAt,
        ...(desired.bodyUri ? { body_uri: desired.bodyUri } : {}),
        notes: desired.notes || `Managed by ${ctx.manifest.id}`,
      }, desired.key)
      ctx.refs[desired.key] = id(live[0], desired.key)
      continue
    }
    const unsuperseded = noticeObjects.filter((notice) => string(notice.purpose).trim().toLowerCase() === desired.purpose.trim().toLowerCase() && !notice.superseded_at)
    if (unsuperseded.length) throw new Error(`${desired.key}: an unsuperseded non-live notice already exists and cannot be reconciled via public API`)
    maxVersion += 1
    addAction(ctx, {
      phase: 3,
      kind: 'create-notice',
      resourceKey: desired.key,
      description: `Create live Privacy Notice for ${desired.purpose}`,
      method: 'POST',
      path,
      body: {
        version: maxVersion,
        purpose: desired.purpose,
        effective_at: desired.effectiveAt,
        ...(desired.bodyUri ? { body_uri: desired.bodyUri } : {}),
        notes: desired.notes || `Managed by ${ctx.manifest.id}`,
      },
      dependencies: [],
      expectedBefore: collectionPrecondition(path, 'notices', { version: maxVersion }, 0),
      capture: { ref: desired.key, resource: 'notice' },
    })
  }
}

function ropaBody(ctx: PlannerContext, desired: ManifestRoPA): JsonObject {
  return {
    name: desired.name,
    description: desired.description,
    purpose: desired.purpose,
    legal_basis: desired.legalBasis,
    data_categories: desired.dataCategories,
    data_subjects: desired.dataSubjects,
    recipient_list: desired.recipients.map((recipient) => ({
      name: recipient.name,
      scope: recipient.scope,
      recipient_type: recipient.recipientType,
      ...(recipient.country ? { country: recipient.country } : {}),
    })),
    transfers: (desired.transfers ?? []).map((transfer) => ({
      destination_country: transfer.destinationCountry,
      transfer_mechanism: transfer.transferMechanism,
      ...(transfer.notes ? { notes: transfer.notes } : {}),
    })),
    retention_period_days: desired.retentionPeriodDays,
    security_measures: desired.securityMeasures,
    service_catalog_id: ctx.catalogueId,
    high_risk_attestation: desired.highRiskAttestation ?? false,
    ...(desired.noticeKey ? { privacy_notice_id: ref(desired.noticeKey) } : {}),
  }
}

function ropaCompletion(desired: ManifestRoPA, taskType: string): NonNullable<PlanAction['completionEvidence']> {
  return { path: `ropa/${ref(desired.key)}/events`, collection: 'events', match: { task_type: taskType, to_status: 'completed' } }
}

function addRoPAWorkflow(ctx: PlannerContext, desired: ManifestRoPA, currentStatus: string, dependencies: string[], completed: Set<string>): void {
  if (!['draft', 'in_review', 'approved', 'published'].includes(currentStatus)) throw new Error(`${desired.key}: cannot reconcile unsupported RoPA status ${currentStatus}`)
  if (desired.target === 'draft') {
    if (currentStatus !== 'draft') throw new Error(`${desired.key}: draft target cannot rewind RoPA status ${currentStatus}`)
    return
  }
  if (currentStatus === 'published') return
  let deps = dependencies
  if (currentStatus === 'draft' && !completed.has('review_requested')) {
    const action = addAction(ctx, {
      phase: 7,
      kind: 'ropa-request-review',
      resourceKey: desired.key,
      description: `Request review for ${desired.name}`,
      method: 'POST',
      path: `ropa/${ref(desired.key)}/request-review`,
      body: {},
      dependencies: deps,
      expectedBefore: resourcePrecondition(`ropa/${ref(desired.key)}`, 'activity', { id: ref(desired.key), status: 'draft' }),
      completionEvidence: ropaCompletion(desired, 'review_requested'),
    })
    deps = [action.id]
    currentStatus = 'in_review'
  }
  if (currentStatus === 'in_review' && !completed.has('reviewer_approved')) {
    const action = addAction(ctx, {
      phase: 7,
      kind: 'ropa-approve',
      resourceKey: desired.key,
      description: `Approve ${desired.name}`,
      method: 'POST',
      path: `ropa/${ref(desired.key)}/approve`,
      body: { status: 'approved', comments: `Approved by ${ctx.manifest.id}` },
      dependencies: deps,
      expectedBefore: resourcePrecondition(`ropa/${ref(desired.key)}`, 'activity', { id: ref(desired.key), status: 'in_review' }),
      completionEvidence: ropaCompletion(desired, 'reviewer_approved'),
    })
    deps = [action.id]
    currentStatus = 'approved'
  }
  if (currentStatus === 'approved') {
    if (!completed.has('owner_accepted')) {
      const creator = string(ctx.existing[desired.key]?.created_by) || ctx.auth.userId
      if (creator !== ctx.auth.userId) throw new Error(`${desired.key}: owner acceptance requires the RoPA creator (${creator}); authenticated user is ${ctx.auth.userId}`)
      const accepted = addAction(ctx, {
        phase: 7,
        kind: 'ropa-owner-accept',
        resourceKey: desired.key,
        description: `Record owner acceptance for ${desired.name}`,
        method: 'POST',
        path: `ropa/${ref(desired.key)}/owner-accept`,
        body: { acknowledgement: 'I accept the documented residual risk for this demo activity.' },
        dependencies: deps,
        expectedBefore: resourcePrecondition(`ropa/${ref(desired.key)}`, 'activity', { id: ref(desired.key), status: 'approved' }),
        completionEvidence: ropaCompletion(desired, 'owner_accepted'),
      })
      deps = [accepted.id]
    }
    if (!completed.has('published')) addAction(ctx, {
      phase: 7,
      kind: 'ropa-publish',
      resourceKey: desired.key,
      description: `Publish ${desired.name}`,
      method: 'POST',
      path: `ropa/${ref(desired.key)}/publish`,
      body: { scope_summary: `${ctx.manifest.id} published demo activity` },
      dependencies: deps,
      expectedBefore: resourcePrecondition(`ropa/${ref(desired.key)}`, 'activity', { id: ref(desired.key), status: 'approved' }),
      completionEvidence: ropaCompletion(desired, 'published'),
    })
  }
}

async function planRoPAs(ctx: PlannerContext): Promise<void> {
  const path = SCOPED('ropa', ctx.catalogueId)
  const items = await ctx.api.getAll(path, 'list')
  const desiredNames = new Set(ctx.manifest.ropas.map((ropa) => ropa.name))
  assertNoUnmanaged(items, (entry) => desiredNames.has(string(entry.name)), 'RoPA', ctx.config.allowUnmanagedRecords)
  for (const desired of ctx.manifest.ropas) {
    const existing = exactBy(items, (entry) => string(entry.name) === desired.name, `RoPA ${desired.name}`)
    if (existing) {
      ctx.refs[desired.key] = id(existing, desired.key)
      const detail = readResource((await ctx.api.get(`ropa/${ctx.refs[desired.key]}`)).body, 'activity')
      ctx.existing[desired.key] = detail
      let expected: JsonObject
      try {
        expected = resolveRefs(ropaBody(ctx, desired), ctx.refs)
      } catch {
        throw new Error(`${desired.key}: existing RoPA depends on a notice that does not yet exist; reset the dedicated tenant`)
      }
      assertDesiredProjection(detail, expected, desired.key)
      ctx.completedTasks[desired.key] = completedTaskTypes((await ctx.api.get(`ropa/${ctx.refs[desired.key]}/events`)).body)
      continue
    }
    const dependencies = desired.noticeKey ? ctx.actions.filter((action) => action.resourceKey === desired.noticeKey).map((action) => action.id) : []
    const create = addAction(ctx, {
      phase: 4,
      kind: 'create-ropa',
      resourceKey: desired.key,
      description: `Create RoPA ${desired.name}`,
      method: 'POST',
      path: 'ropa',
      body: ropaBody(ctx, desired),
      dependencies,
      expectedBefore: collectionPrecondition(path, 'list', { name: desired.name }, 0),
      capture: { ref: desired.key, resource: 'activity' },
    })
    ctx.existing[desired.key] = { status: 'draft', created_by: ctx.auth.userId }
    ctx.completedTasks[desired.key] = new Set()
  }
}

function planRoPAWorkflows(ctx: PlannerContext): void {
  for (const desired of ctx.manifest.ropas) {
    const dependencies = ctx.actions
      .filter((action) => action.resourceKey === desired.key && ['create-ropa', 'link-ropa-dpia'].includes(action.kind))
      .map((action) => action.id)
    addRoPAWorkflow(ctx, desired, string(ctx.existing[desired.key]?.status) || 'draft', dependencies, ctx.completedTasks[desired.key] ?? new Set())
  }
}

function dpiaCompletion(desired: ManifestDPIA, taskType: string): NonNullable<PlanAction['completionEvidence']> {
  return { path: `dpia/${ref(desired.key)}/events`, collection: 'events', match: { task_type: taskType, to_status: 'completed' } }
}

function addDPIAWorkflow(ctx: PlannerContext, desired: ManifestDPIA, currentStatus: string, dependencies: string[], completed: Set<string>): void {
  const supported = ['draft', 'awaiting_risks_identified', 'awaiting_assessment_completed', 'awaiting_reviewer_approved', 'approved', 'published']
  if (!supported.includes(currentStatus)) throw new Error(`${desired.key}: cannot reconcile unsupported DPIA status ${currentStatus}`)
  if (desired.target === 'draft') {
    if (!['draft', 'awaiting_risks_identified'].includes(currentStatus)) throw new Error(`${desired.key}: draft target cannot rewind DPIA status ${currentStatus}`)
    return
  }
  if (currentStatus === 'published') return
  let deps = dependencies
  let expectedStatus = currentStatus
  if (!completed.has('risks_identified')) {
    const lockRisks = addAction(ctx, {
      phase: 5,
      kind: 'dpia-lock-risks',
      resourceKey: desired.key,
      description: `Lock risks for ${desired.name}`,
      method: 'POST',
      path: `dpia/${ref(desired.key)}/risks/lock`,
      body: {},
      dependencies: deps,
      expectedBefore: resourcePrecondition(`dpia/${ref(desired.key)}`, 'case', { id: ref(desired.key), status: expectedStatus }),
      after: { status: 'awaiting_assessment_completed' },
      completionEvidence: dpiaCompletion(desired, 'risks_identified'),
    })
    deps = [lockRisks.id]
    expectedStatus = 'awaiting_assessment_completed'
  }
  if (!completed.has('assessment_completed')) {
    const assess = addAction(ctx, {
      phase: 5,
      kind: 'dpia-assess',
      resourceKey: desired.key,
      description: `Assess ${desired.name}`,
      method: 'POST',
      path: `dpia/${ref(desired.key)}/assess`,
      body: { likelihood_score: desired.assessment.likelihood, impact_score: desired.assessment.impact },
      dependencies: deps,
      expectedBefore: resourcePrecondition(`dpia/${ref(desired.key)}`, 'case', { id: ref(desired.key), status: expectedStatus }),
      after: { status: 'awaiting_reviewer_approved' },
      completionEvidence: dpiaCompletion(desired, 'assessment_completed'),
    })
    deps = [assess.id]
    expectedStatus = 'awaiting_reviewer_approved'
  }
  if (!completed.has('mitigations_proposed')) {
    const lockMitigations = addAction(ctx, {
      phase: 5,
      kind: 'dpia-lock-mitigations',
      resourceKey: desired.key,
      description: `Lock mitigations for ${desired.name}`,
      method: 'POST',
      path: `dpia/${ref(desired.key)}/mitigations/lock`,
      body: {},
      dependencies: deps,
      expectedBefore: resourcePrecondition(`dpia/${ref(desired.key)}`, 'case', { id: ref(desired.key), status: expectedStatus }),
      after: { status: expectedStatus },
      completionEvidence: dpiaCompletion(desired, 'mitigations_proposed'),
    })
    deps = [lockMitigations.id]
  }
  if (!completed.has('reviewer_approved')) {
    const approve = addAction(ctx, {
      phase: 5,
      kind: 'dpia-approve',
      resourceKey: desired.key,
      description: `Approve ${desired.name}`,
      method: 'POST',
      path: `dpia/${ref(desired.key)}/approve`,
      body: {},
      dependencies: deps,
      expectedBefore: resourcePrecondition(`dpia/${ref(desired.key)}`, 'case', { id: ref(desired.key), status: expectedStatus }),
      after: { status: 'approved' },
      completionEvidence: dpiaCompletion(desired, 'reviewer_approved'),
    })
    deps = [approve.id]
    expectedStatus = 'approved'
  }
  if (!completed.has('published')) addAction(ctx, {
    phase: 5,
    kind: 'dpia-publish',
    resourceKey: desired.key,
    description: `Publish ${desired.name}`,
    method: 'POST',
    path: `dpia/${ref(desired.key)}/publish`,
    body: { scope_summary: `${ctx.manifest.id} published risk assessment` },
    dependencies: deps,
    expectedBefore: resourcePrecondition(`dpia/${ref(desired.key)}`, 'case', { id: ref(desired.key), status: expectedStatus }),
    after: { status: 'published' },
    completionEvidence: dpiaCompletion(desired, 'published'),
  })
}

async function planDPIAs(ctx: PlannerContext): Promise<void> {
  const path = SCOPED('dpia', ctx.catalogueId)
  const items = await ctx.api.getAll(path, 'list')
  const desiredNames = new Set(ctx.manifest.dpias.map((dpia) => dpia.name))
  assertNoUnmanaged(items, (entry) => desiredNames.has(string(entry.name)), 'DPIA', ctx.config.allowUnmanagedRecords)
  for (const desired of ctx.manifest.dpias) {
    const existing = exactBy(items, (entry) => string(entry.name) === desired.name, `DPIA ${desired.name}`)
    let dependencies: string[] = []
    let currentStatus = 'draft'
    if (existing) {
      ctx.refs[desired.key] = id(existing, desired.key)
      const detail = readResource((await ctx.api.get(`dpia/${ctx.refs[desired.key]}`)).body, 'case')
      ctx.existing[desired.key] = detail
      currentStatus = string(detail.status) || 'draft'
      const expectedDetail: JsonObject = {
        name: desired.name,
        description: desired.description,
        service_catalog_id: ctx.catalogueId,
        ...(['awaiting_reviewer_approved', 'approved', 'published'].includes(currentStatus) ? {
          likelihood_score: desired.assessment.likelihood,
          impact_score: desired.assessment.impact,
        } : {}),
      }
      if (desired.ropaKey) {
        const ropaId = ctx.refs[desired.ropaKey]
        if (!ropaId) throw new Error(`${desired.key}: existing DPIA depends on a RoPA that does not yet exist; reset the dedicated tenant`)
        expectedDetail.processing_activity_id = ropaId
      }
      assertDesiredProjection(detail, expectedDetail, desired.key)
      ctx.completedTasks[desired.key] = completedTaskTypes((await ctx.api.get(`dpia/${ctx.refs[desired.key]}/events`)).body)
    } else {
      if (desired.ropaKey) dependencies = ctx.actions.filter((action) => action.resourceKey === desired.ropaKey && action.kind === 'create-ropa').map((action) => action.id)
      const create = addAction(ctx, {
        phase: 5,
        kind: 'create-dpia',
        resourceKey: desired.key,
        description: `Create DPIA ${desired.name}`,
        method: 'POST',
        path: 'dpia',
        body: {
          name: desired.name,
          description: desired.description,
          service_catalog_id: ctx.catalogueId,
          ...(desired.ropaKey ? { processing_activity_id: ref(desired.ropaKey) } : {}),
        },
        dependencies,
        expectedBefore: collectionPrecondition(path, 'list', { name: desired.name }, 0),
        capture: { ref: desired.key, resource: 'case' },
      })
      dependencies = [create.id]
      currentStatus = 'awaiting_risks_identified'
      ctx.existing[desired.key] = { status: currentStatus, created_by: ctx.auth.userId }
      ctx.completedTasks[desired.key] = new Set(['draft_started'])
    }

    const existingRisks = existing ? await ctx.api.getAll(`dpia/${ctx.refs[desired.key]}/risks`, 'risks') : []
    const desiredRiskDescriptions = new Set(desired.risks.map((risk) => risk.description))
    assertNoUnmanaged(existingRisks, (entry) => desiredRiskDescriptions.has(string(entry.risk_description)), `${desired.key} risks`)
    for (const risk of desired.risks) {
      const foundRisk = exactBy(existingRisks, (entry) => string(entry.risk_description) === risk.description, `${desired.key}/${risk.key}`)
      let riskDependencies = [...dependencies]
      if (foundRisk) {
        ctx.refs[risk.key] = id(foundRisk, risk.key)
        assertDesiredProjection(foundRisk, { risk_description: risk.description, likelihood: risk.likelihood, impact: risk.impact }, risk.key)
      } else {
        if (!['draft', 'awaiting_risks_identified'].includes(currentStatus)) throw new Error(`${risk.key}: missing risk cannot be added after DPIA left its risk-identification stage`)
        const createRisk = addAction(ctx, {
          phase: 5,
          kind: 'create-dpia-risk',
          resourceKey: risk.key,
          description: `Add risk to ${desired.name}: ${risk.description}`,
          method: 'POST',
          path: `dpia/${ref(desired.key)}/risks`,
          body: { description: risk.description, likelihood: risk.likelihood, impact: risk.impact },
          dependencies: riskDependencies,
          expectedBefore: collectionPrecondition(`dpia/${ref(desired.key)}/risks`, 'risks', { risk_description: risk.description }, 0),
          capture: { ref: risk.key, resource: 'risk' },
        })
        riskDependencies = [createRisk.id]
      }
      const existingMitigations = foundRisk ? await ctx.api.getAll(`dpia/risks/${ctx.refs[risk.key]}/mitigations`, 'mitigations') : []
      const desiredMitigationDescriptions = new Set(risk.mitigations.map((mitigation) => mitigation.description))
      assertNoUnmanaged(existingMitigations, (entry) => desiredMitigationDescriptions.has(string(entry.mitigation_description)), `${risk.key} mitigations`)
      for (const mitigation of risk.mitigations) {
        const foundMitigation = exactBy(existingMitigations, (entry) => string(entry.mitigation_description) === mitigation.description, mitigation.key)
        if (foundMitigation) {
          ctx.refs[mitigation.key] = id(foundMitigation, mitigation.key)
          assertDesiredProjection(foundMitigation, { mitigation_description: mitigation.description, implementation_status: mitigation.status }, mitigation.key)
          continue
        }
        if (!['draft', 'awaiting_risks_identified', 'awaiting_assessment_completed', 'awaiting_reviewer_approved'].includes(currentStatus)) throw new Error(`${mitigation.key}: missing mitigation cannot be added in DPIA status ${currentStatus}`)
        const createMitigation = addAction(ctx, {
          phase: 5,
          kind: 'create-dpia-mitigation',
          resourceKey: mitigation.key,
          description: `Add mitigation to ${desired.name}: ${mitigation.description}`,
          method: 'POST',
          path: `dpia/risks/${ref(risk.key)}/mitigations`,
          body: { description: mitigation.description, implementation_status: mitigation.status },
          dependencies: riskDependencies,
          expectedBefore: collectionPrecondition(`dpia/risks/${ref(risk.key)}/mitigations`, 'mitigations', { mitigation_description: mitigation.description }, 0),
          capture: { ref: mitigation.key, resource: 'mitigation' },
        })
        riskDependencies = [createMitigation.id]
      }
      dependencies.push(...riskDependencies)
    }
    dependencies = [...new Set(dependencies)]
    addDPIAWorkflow(ctx, desired, currentStatus, dependencies, ctx.completedTasks[desired.key] ?? new Set())

    if (desired.ropaKey) {
      const ropa = ctx.manifest.ropas.find((entry) => entry.key === desired.ropaKey)
      if (!ropa) throw new Error(`${desired.key}: unknown ropaKey ${desired.ropaKey}`)
      const existingRoPA = ctx.existing[desired.ropaKey]
      const linkedDPIA = string(existingRoPA?.dpia_case_id)
      const existingDPIAId = ctx.refs[desired.key]
      if (linkedDPIA && existingDPIAId && linkedDPIA !== existingDPIAId) throw new Error(`${desired.ropaKey}: already linked to a different DPIA`)
      if (linkedDPIA && linkedDPIA === existingDPIAId) continue
      const ropaStatus = existingRoPA ? string(existingRoPA.status) : 'draft'
      if (ropaStatus !== 'draft') throw new Error(`${desired.ropaKey}: DPIA link can only be reconciled while the RoPA is draft`)
      const linkDependency = ctx.actions.filter((action) => action.resourceKey === desired.key && action.kind === 'dpia-publish').map((action) => action.id)
      addAction(ctx, {
        phase: 6,
        kind: 'link-ropa-dpia',
        resourceKey: desired.ropaKey,
        description: `Link published ${desired.name} to ${ropa.name}`,
        method: 'PUT',
        path: `ropa/${ref(desired.ropaKey)}`,
        body: { dpia_case_id: ref(desired.key) },
        dependencies: linkDependency.length ? linkDependency : dependencies,
        expectedBefore: resourcePrecondition(`ropa/${ref(desired.ropaKey)}`, 'activity', { id: ref(desired.ropaKey), status: 'draft' }, ['dpia_case_id']),
        after: { dpia_case_id: ref(desired.key) },
      })
    }
  }
}

function expectedDSARStatus(target: ManifestDSAR['target']): string {
  const statuses: Record<ManifestDSAR['target'], string> = {
    open: 'open',
    identity_verified: 'awaiting_data_collection',
    data_collection: 'in_progress',
    review: 'awaiting_data_review',
    completed: 'completed',
  }
  return statuses[target]
}

function dsarCompletion(desired: ManifestDSAR, taskType: string, toStatus = 'completed'): NonNullable<PlanAction['completionEvidence']> {
  return { path: `dsar/${ref(desired.key)}/events`, collection: 'events', match: { task_type: taskType, to_status: toStatus } }
}

function addDSARTransitions(
  ctx: PlannerContext,
  desired: ManifestDSAR,
  currentStatus: string,
  dependencies: string[],
  eventKeys: Set<string>,
  hasIdentity: boolean,
): void {
  const statusRanks: Record<string, number> = {
    open: 0,
    awaiting_data_collection: 1,
    in_progress: 2,
    awaiting_data_review: 3,
    awaiting_redaction_review: 4,
    awaiting_export_generation: 5,
    awaiting_completion: 6,
    completed: 7,
  }
  const targetRanks: Record<ManifestDSAR['target'], number> = { open: 0, identity_verified: 1, data_collection: 2, review: 3, completed: 7 }
  const currentRank = statusRanks[currentStatus]
  if (currentRank === undefined) throw new Error(`${desired.key}: cannot reconcile unsupported DSAR status ${currentStatus}`)
  if (currentRank > targetRanks[desired.target]) throw new Error(`${desired.key}: target ${desired.target} cannot rewind DSAR status ${currentStatus}`)
  if (desired.target === 'open') return

  let deps = dependencies
  let expectedStatus = currentStatus
  if (!hasIdentity) {
    const identity = addAction(ctx, {
      phase: 8,
      kind: 'add-dsar-identity',
      resourceKey: desired.key,
      description: `Add identity to ${desired.caseId}`,
      method: 'POST',
      path: `dsar/${ref(desired.key)}/identities`,
      body: { identity_type: 'email', identity_value: desired.requesterEmail },
      dependencies: deps,
      expectedBefore: collectionPrecondition(`dsar/${ref(desired.key)}/identities`, 'identities', { identity_type: 'email', identity_value: desired.requesterEmail }, 0),
    })
    deps = [identity.id]
  }
  if (!eventKeys.has('identity_verification:completed')) {
    const verify = addAction(ctx, {
      phase: 8,
      kind: 'verify-dsar-identity',
      resourceKey: desired.key,
      description: `Verify identity for ${desired.caseId}`,
      method: 'POST',
      path: `dsar/${ref(desired.key)}/verify-identity`,
      body: { verified: true, verification_notes: `Managed by ${ctx.manifest.id}` },
      dependencies: deps,
      expectedBefore: resourcePrecondition(`dsar/${ref(desired.key)}`, 'case', { id: ref(desired.key), status: 'open' }),
      after: { status: 'awaiting_data_collection' },
      completionEvidence: dsarCompletion(desired, 'identity_verification'),
    })
    deps = [verify.id]
    expectedStatus = 'awaiting_data_collection'
  }
  if (desired.target === 'identity_verified') return

  if (!eventKeys.has('data_collection:in_progress') && !eventKeys.has('data_collection:completed')) {
    const start = addAction(ctx, {
      phase: 8,
      kind: 'start-dsar-data-collection',
      resourceKey: desired.key,
      description: `Start connector-backed data collection for ${desired.caseId}`,
      method: 'POST',
      path: `dsar/${ref(desired.key)}/data-collection/start`,
      body: {},
      dependencies: deps,
      expectedBefore: resourcePrecondition(`dsar/${ref(desired.key)}`, 'case', { id: ref(desired.key), status: expectedStatus }),
      after: { status: 'in_progress' },
      completionEvidence: dsarCompletion(desired, 'data_collection', 'in_progress'),
    })
    deps = [start.id]
    expectedStatus = 'in_progress'
  }
  if (desired.target === 'data_collection') return

  if (!eventKeys.has('data_collection:completed')) {
    const completeCollection = addAction(ctx, {
      phase: 8,
      kind: 'complete-dsar-data-collection',
      resourceKey: desired.key,
      description: `Complete connector-backed data collection for ${desired.caseId}`,
      method: 'POST',
      path: `dsar/${ref(desired.key)}/data-collection/complete`,
      body: {},
      dependencies: deps,
      expectedBefore: resourcePrecondition(`dsar/${ref(desired.key)}`, 'case', { id: ref(desired.key), status: expectedStatus }),
      after: { status: 'awaiting_data_review' },
      completionEvidence: dsarCompletion(desired, 'data_collection'),
    })
    deps = [completeCollection.id]
    expectedStatus = 'awaiting_data_review'
  }
  if (desired.target === 'review') return

  if (!eventKeys.has('data_review:completed')) {
    const review = addAction(ctx, {
      phase: 8,
      kind: 'approve-dsar-data-review',
      resourceKey: desired.key,
      description: `Approve collected data for ${desired.caseId}`,
      method: 'POST',
      path: `dsar/${ref(desired.key)}/data-review/approve`,
      body: { notes: `Reviewed for ${ctx.manifest.id}` },
      dependencies: deps,
      expectedBefore: resourcePrecondition(`dsar/${ref(desired.key)}`, 'case', { id: ref(desired.key), status: expectedStatus }),
      after: { status: 'awaiting_redaction_review' },
      completionEvidence: dsarCompletion(desired, 'data_review'),
    })
    deps = [review.id]
    expectedStatus = 'awaiting_redaction_review'
  }
  if (!eventKeys.has('redaction_review:completed')) {
    const redaction = addAction(ctx, {
      phase: 8,
      kind: 'complete-dsar-redaction-review',
      resourceKey: desired.key,
      description: `Complete redaction review for ${desired.caseId}`,
      method: 'POST',
      path: `dsar/${ref(desired.key)}/redaction-review/complete`,
      body: { notes: `No additional redaction required for ${ctx.manifest.id}` },
      dependencies: deps,
      expectedBefore: resourcePrecondition(`dsar/${ref(desired.key)}`, 'case', { id: ref(desired.key), status: expectedStatus }),
      after: { status: 'awaiting_export_generation' },
      completionEvidence: dsarCompletion(desired, 'redaction_review'),
    })
    deps = [redaction.id]
    expectedStatus = 'awaiting_export_generation'
  }
  if (!eventKeys.has('export_generation:completed')) {
    const consent = addAction(ctx, {
      phase: 8,
      kind: 'record-dsar-export-consent',
      resourceKey: desired.key,
      description: `Record explicit DSAR completeness consent for ${desired.caseId}`,
      method: 'POST',
      path: `dsar/${ref(desired.key)}/export-consent`,
      body: {
        acknowledged: true,
        acknowledgement: 'I acknowledge that this DSAR completeness view may include data hidden from my ordinary role view.',
      },
      dependencies: deps,
      expectedBefore: resourcePrecondition(`dsar/${ref(desired.key)}`, 'case', { id: ref(desired.key), status: expectedStatus }),
      after: { status: expectedStatus },
    })
    const exportAction = addAction(ctx, {
      phase: 8,
      kind: 'generate-dsar-export',
      resourceKey: desired.key,
      description: `Generate the reviewed export for ${desired.caseId}`,
      method: 'POST',
      path: `dsar/${ref(desired.key)}/export`,
      body: {},
      dependencies: [consent.id],
      expectedBefore: resourcePrecondition(`dsar/${ref(desired.key)}`, 'case', { id: ref(desired.key), status: expectedStatus }),
      after: { status: 'awaiting_completion' },
      completionEvidence: dsarCompletion(desired, 'export_generation'),
    })
    deps = [exportAction.id]
    expectedStatus = 'awaiting_completion'
  }
  if (!eventKeys.has('completion:completed')) addAction(ctx, {
    phase: 8,
    kind: 'complete-dsar',
    resourceKey: desired.key,
    description: `Complete ${desired.caseId}`,
    method: 'POST',
    path: `dsar/${ref(desired.key)}/fulfill`,
    body: {},
    dependencies: deps,
    expectedBefore: resourcePrecondition(`dsar/${ref(desired.key)}`, 'case', { id: ref(desired.key), status: expectedStatus }),
    after: { status: 'completed' },
    completionEvidence: dsarCompletion(desired, 'completion'),
  })
}

async function planDSARs(ctx: PlannerContext): Promise<void> {
  const path = SCOPED('dsar', ctx.catalogueId)
  const items = await ctx.api.getAll(path, 'list')
  const desiredCaseIds = new Set(ctx.manifest.dsars.map((dsar) => dsar.caseId))
  assertNoUnmanaged(items, (entry) => desiredCaseIds.has(string(entry.case_id)), 'DSAR', ctx.config.allowUnmanagedRecords)
  for (const desired of ctx.manifest.dsars) {
    const existing = exactBy(items, (entry) => string(entry.case_id) === desired.caseId, `DSAR ${desired.caseId}`)
    if (existing) {
      ctx.refs[desired.key] = id(existing, desired.key)
      const detail = readResource((await ctx.api.get(`dsar/${ctx.refs[desired.key]}`)).body, 'case')
      ctx.existing[desired.key] = detail
      assertDesiredProjection(detail, {
        case_id: desired.caseId,
        request_type: desired.requestType,
        requester_name: desired.requesterName,
        requester_email: desired.requesterEmail,
        service_catalog_id: ctx.catalogueId,
      }, desired.key)
      const status = string(detail.status) || 'open'
      const identities = readCollection((await ctx.api.get(`dsar/${ctx.refs[desired.key]}/identities`)).body, 'identities').map(object)
      const matchingIdentities = identities.filter((entry) => string(entry.identity_type) === 'email' && string(entry.identity_value) === desired.requesterEmail)
      const expectedIdentityCount = desired.target === 'open' ? 0 : status === 'open' ? matchingIdentities.length : 1
      if (identities.length !== expectedIdentityCount || matchingIdentities.length !== expectedIdentityCount || expectedIdentityCount > 1) {
        throw new Error(`${desired.key}: DSAR identities do not match the desired state`)
      }
      const events = readCollection((await ctx.api.get(`dsar/${ctx.refs[desired.key]}/events`)).body, 'events').map(object)
      const eventKeys = new Set(events.map((event) => `${string(event.task_type)}:${string(event.to_status)}`))
      if (events.length !== eventKeys.size) throw new Error(`${desired.key}: duplicate DSAR workflow events are ambiguous`)
      addDSARTransitions(ctx, desired, status, [], eventKeys, matchingIdentities.length === 1)
      continue
    }
    const create = addAction(ctx, {
      phase: 8,
      kind: 'create-dsar',
      resourceKey: desired.key,
      description: `Create DSAR ${desired.caseId}`,
      method: 'POST',
      path: 'dsar',
      body: {
        case_id: desired.caseId,
        request_type: desired.requestType,
        requester_name: desired.requesterName,
        requester_email: desired.requesterEmail,
        service_catalog_id: ctx.catalogueId,
      },
      dependencies: [],
      expectedBefore: collectionPrecondition(path, 'list', { case_id: desired.caseId }, 0),
      capture: { ref: desired.key, resource: 'case' },
    })
    addDSARTransitions(ctx, desired, 'open', [create.id], new Set(), false)
  }
}

export async function buildPlan(config: RuntimeConfig, manifest: PrivacyDemoManifest, auth: AuthSession): Promise<SavedPlan> {
  assertRoles(auth)
  const api = new PrivacyApiClient(config.apiUrl, auth.accessToken, auth.tenantId)
  const catalogueId = await resolveCatalogue(api, config.serviceCatalogueId)
  const ctx: PlannerContext = { config, manifest, auth, api, catalogueId, actions: [], refs: {}, existing: {}, completedTasks: {} }
  const orgProfileFingerprint = await validateReadOnlyPrerequisites(ctx)
  await planInventory(ctx)
  await planNotices(ctx)
  await planRoPAs(ctx)
  await planDPIAs(ctx)
  planRoPAWorkflows(ctx)
  await planDSARs(ctx)

  const target = await targetBinding(config, api, auth.tenantId, catalogueId, orgProfileFingerprint)
  const createdAt = new Date()
  const expiresAt = new Date(createdAt.getTime() + config.planTtlMinutes * 60_000)
  return {
    schemaVersion: 1,
    planId: newPlanId(),
    createdAt: createdAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    target,
    manifest: { id: manifest.id, version: manifest.version },
    resolvedRefs: ctx.refs,
    actions: ctx.actions.sort((a, b) => a.phase - b.phase || a.id.localeCompare(b.id)),
  }
}

export function loadContract(path: string): Record<string, unknown> {
  return object(JSON.parse(readFileSync(path, 'utf8')))
}
