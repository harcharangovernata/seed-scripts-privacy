import { PrivacyApiClient, readCollection, readResource, unwrapData } from './api.js'
import { project, stableStringify } from './normalize.js'
import type { AuthSession, JsonObject, PrivacyDemoManifest, RuntimeConfig } from './types.js'

export interface VerificationState {
  catalogueId: string
  systemIds: Record<string, string>
  datasetIds: Record<string, string>
  ropaIds: Record<string, string>
  dpiaIds: Record<string, string>
  dsarIds: Record<string, string>
  overviewKpis: Record<string, unknown>
  settings: Record<string, unknown>
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function exact(items: unknown[], predicate: (entry: Record<string, unknown>) => boolean, label: string): Record<string, unknown> {
  const matches = items.map(object).filter(predicate)
  if (matches.length !== 1) throw new Error(`${label}: expected exactly one, found ${matches.length}`)
  return matches[0] as Record<string, unknown>
}

function identifier(entry: Record<string, unknown>, label: string): string {
  const found = text(entry.id)
  if (!found) throw new Error(`${label}: missing id`)
  return found
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical).sort((left, right) => stableStringify(left).localeCompare(stableStringify(right)))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined && entry !== null && entry !== '')
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => [key, canonical(entry)]))
  return value
}

function assertProjection(actual: Record<string, unknown>, expected: Record<string, unknown>, label: string): void {
  if (stableStringify(canonical(project(actual, expected as JsonObject))) !== stableStringify(canonical(expected))) throw new Error(`${label}: desired-state content mismatch`)
}

export async function verifyApiState(config: RuntimeConfig, manifest: PrivacyDemoManifest, auth: AuthSession): Promise<VerificationState> {
  const api = new PrivacyApiClient(config.apiUrl, auth.accessToken, auth.tenantId)
  const catalogues = readCollection((await api.get('service-catalogues')).body, 'catalogues')
  const catalogue = config.serviceCatalogueId
    ? exact(catalogues, (entry) => text(entry.id) === config.serviceCatalogueId, 'service catalogue')
    : exact(catalogues, () => true, 'service catalogue')
  const catalogueId = identifier(catalogue, 'service catalogue')
  const scoped = (path: string): string => `${path}?service_catalog_id=${encodeURIComponent(catalogueId)}`

  const systems = await api.getAll(scoped('inventory/systems'), 'list')
  if (!config.allowUnmanagedRecords && systems.length !== manifest.systems.length) throw new Error(`Inventory system count mismatch: ${systems.length}`)
  const systemIds: Record<string, string> = {}
  for (const desired of manifest.systems) {
    const found = exact(systems, (entry) => text(entry.name) === desired.name && text(entry.service_catalog_id) === catalogueId, desired.name)
    systemIds[desired.key] = identifier(found, desired.name)
  }

  const datasets = await api.getAll(scoped('inventory/datasets'), 'list')
  const desiredDatasets = manifest.systems.flatMap((system) => system.datasets.map((dataset) => ({ system, dataset })))
  if (!config.allowUnmanagedRecords && datasets.length !== desiredDatasets.length) throw new Error(`Inventory dataset count mismatch: ${datasets.length}`)
  const datasetIds: Record<string, string> = {}
  for (const desired of desiredDatasets) {
    const found = exact(datasets, (entry) => text(entry.name) === desired.dataset.name && text(entry.system_id) === systemIds[desired.system.key], desired.dataset.key)
    datasetIds[desired.dataset.key] = identifier(found, desired.dataset.key)
    const detail = readResource((await api.get(`inventory/datasets/${datasetIds[desired.dataset.key]}`)).body, 'dataset')
    assertProjection(detail, { name: desired.dataset.name, dataset_type: desired.dataset.type, system_id: systemIds[desired.system.key], service_catalog_id: catalogueId }, desired.dataset.key)
  }

  const findings = await api.getAll(scoped('inventory/findings'), 'list')
  const desiredFields = manifest.systems.flatMap((system) => system.datasets.flatMap((dataset) => dataset.fields.map((field) => ({ system, dataset, field }))))
  if (!config.allowUnmanagedRecords && findings.length !== desiredFields.length) throw new Error(`Inventory finding count mismatch: ${findings.length}`)
  for (const desired of desiredFields) {
    const found = exact(findings, (entry) => {
      const field = object(entry.field)
      const dataset = object(field.dataset)
      const system = object(dataset.system)
      return text(entry.category) === desired.field.category && text(entry.steward_status) === desired.field.status && text(field.name) === desired.field.name && text(field.data_type) === desired.field.dataType && text(dataset.name) === desired.dataset.name && text(dataset.dataset_type) === desired.dataset.type && text(system.name) === desired.system.name
    }, desired.field.key)
    readResource((await api.get(`inventory/findings/${identifier(found, desired.field.key)}`)).body, 'finding')
  }

  const notices = await api.getAll('notices', 'notices')
  if (!config.allowUnmanagedRecords && notices.length !== manifest.notices.length) throw new Error(`Privacy Notice count mismatch: ${notices.length}`)
  const noticeIds: Record<string, string> = {}
  for (const desired of manifest.notices) {
    const notice = exact(notices, (entry) => text(entry.purpose) === desired.purpose && !entry.superseded_at, desired.key)
    noticeIds[desired.key] = identifier(notice, desired.key)
    assertProjection(notice, {
      purpose: desired.purpose,
      effective_at: desired.effectiveAt,
      ...(desired.bodyUri ? { body_uri: desired.bodyUri } : {}),
      notes: desired.notes || `Managed by ${manifest.id}`,
    }, desired.key)
  }

  const ropas = await api.getAll(scoped('ropa'), 'list')
  if (!config.allowUnmanagedRecords && ropas.length !== manifest.ropas.length) throw new Error(`RoPA count mismatch: ${ropas.length}`)
  const ropaIds: Record<string, string> = {}
  for (const desired of manifest.ropas) {
    const found = exact(ropas, (entry) => text(entry.name) === desired.name && text(entry.status) === desired.target, desired.key)
    ropaIds[desired.key] = identifier(found, desired.key)
    const detail = readResource((await api.get(`ropa/${ropaIds[desired.key]}`)).body, 'activity')
    assertProjection(detail, {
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
      service_catalog_id: catalogueId,
      high_risk_attestation: desired.highRiskAttestation ?? false,
      ...(desired.noticeKey ? { privacy_notice_id: noticeIds[desired.noticeKey] } : {}),
    }, desired.key)
  }

  const dpias = await api.getAll(scoped('dpia'), 'list')
  if (!config.allowUnmanagedRecords && dpias.length !== manifest.dpias.length) throw new Error(`DPIA count mismatch: ${dpias.length}`)
  const dpiaIds: Record<string, string> = {}
  for (const desired of manifest.dpias) {
    const expectedStatus = desired.target === 'draft' ? 'awaiting_risks_identified' : desired.target
    const found = exact(dpias, (entry) => text(entry.name) === desired.name && text(entry.status) === expectedStatus, desired.key)
    const dpiaId = identifier(found, desired.key)
    dpiaIds[desired.key] = dpiaId
    const detail = readResource((await api.get(`dpia/${dpiaId}`)).body, 'case')
    assertProjection(detail, {
      name: desired.name,
      description: desired.description,
      service_catalog_id: catalogueId,
      ...(desired.ropaKey ? { processing_activity_id: ropaIds[desired.ropaKey] } : {}),
      ...(desired.target === 'published' ? { likelihood_score: desired.assessment.likelihood, impact_score: desired.assessment.impact } : {}),
    }, desired.key)
    const risks = readCollection((await api.get(`dpia/${dpiaId}/risks`)).body, 'risks')
    if (risks.length !== desired.risks.length) throw new Error(`${desired.key}: risk count mismatch`)
    for (const desiredRisk of desired.risks) {
      const risk = exact(risks, (entry) => text(entry.risk_description) === desiredRisk.description && entry.likelihood === desiredRisk.likelihood && entry.impact === desiredRisk.impact, desiredRisk.key)
      const mitigations = readCollection((await api.get(`dpia/risks/${identifier(risk, desiredRisk.key)}/mitigations`)).body, 'mitigations')
      if (mitigations.length !== desiredRisk.mitigations.length) throw new Error(`${desiredRisk.key}: mitigation count mismatch`)
      for (const desiredMitigation of desiredRisk.mitigations) {
        exact(mitigations, (entry) => text(entry.mitigation_description) === desiredMitigation.description && text(entry.implementation_status) === desiredMitigation.status, desiredMitigation.key)
      }
    }
  }
  for (const desired of manifest.ropas.filter((ropa) => ropa.dpiaKey)) {
    const detail = readResource((await api.get(`ropa/${ropaIds[desired.key]}`)).body, 'activity')
    if (text(detail.dpia_case_id) !== dpiaIds[desired.dpiaKey as string]) throw new Error(`${desired.key}: DPIA link mismatch`)
  }

  const dsars = await api.getAll(scoped('dsar'), 'list')
  if (!config.allowUnmanagedRecords && dsars.length !== manifest.dsars.length) throw new Error(`DSAR count mismatch: ${dsars.length}`)
  const statusFor = (target: string): string => ({
    open: 'open',
    identity_verified: 'awaiting_data_collection',
    data_collection: 'in_progress',
    review: 'awaiting_data_review',
    completed: 'completed',
  }[target] ?? target)
  const dsarIds: Record<string, string> = {}
  for (const desired of manifest.dsars) {
    const found = exact(dsars, (entry) => text(entry.case_id) === desired.caseId && text(entry.status) === statusFor(desired.target), desired.key)
    dsarIds[desired.key] = identifier(found, desired.key)
    const detail = readResource((await api.get(`dsar/${dsarIds[desired.key]}`)).body, 'case')
    assertProjection(detail, {
      case_id: desired.caseId,
      request_type: desired.requestType,
      requester_name: desired.requesterName,
      requester_email: desired.requesterEmail,
      service_catalog_id: catalogueId,
    }, desired.key)
    const identities = readCollection((await api.get(`dsar/${dsarIds[desired.key]}/identities`)).body, 'identities').map(object)
    const expectedIdentityCount = desired.target === 'open' ? 0 : 1
    if (identities.length !== expectedIdentityCount || identities.filter((identity) => text(identity.identity_type) === 'email' && text(identity.identity_value) === desired.requesterEmail).length !== expectedIdentityCount) {
      throw new Error(`${desired.key}: DSAR identities mismatch`)
    }
    if (desired.target !== 'open') {
      const events = readCollection((await api.get(`dsar/${dsarIds[desired.key]}/events`)).body, 'events').map(object)
      const once = (taskType: string, toStatus: string): void => {
        if (events.filter((event) => text(event.task_type) === taskType && text(event.to_status) === toStatus).length !== 1) throw new Error(`${desired.key}: DSAR ${taskType}/${toStatus} event mismatch`)
      }
      once('identity_verification', 'completed')
      if (desired.target === 'data_collection') once('data_collection', 'in_progress')
      if (['review', 'completed'].includes(desired.target)) once('data_collection', 'completed')
      if (desired.target === 'completed') {
        once('data_review', 'completed')
        once('redaction_review', 'completed')
        once('export_generation', 'completed')
        once('completion', 'completed')
      }
    }
  }

  // Localized responses wrap the overview twice:
  // { data: { resource: "overview_statistics", data: { kpis, ... } } }.
  // A second unwrap is harmless for deployments that return the stats directly.
  const overview = unwrapData(unwrapData((await api.get('overview/statistics?service_catalog_id=' + encodeURIComponent(catalogueId))).body))
  const overviewKpis = object(overview.kpis)
  const settings = unwrapData((await api.get('settings/privacy')).body).settings
  if (!settings || typeof settings !== 'object') throw new Error('Privacy Settings readback is missing')
  await api.get('settings/privacy/schema')
  if (config.confirmSettingsValidateReadOnly) {
    const validation = unwrapData((await api.post('settings/validate', { settings: settings as Record<string, never>, ...(manifest.settingsValidationGroup ? { group: manifest.settingsValidationGroup } : {}) })).body)
    if (validation.valid !== true) throw new Error(`Privacy Settings validation failed: ${stableStringify(validation.errors ?? {})}`)
  }
  return { catalogueId, systemIds, datasetIds, ropaIds, dpiaIds, dsarIds, overviewKpis, settings: object(settings) }
}
