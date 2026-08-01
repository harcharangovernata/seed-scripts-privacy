import { readFileSync } from 'node:fs'
import { z } from 'zod'
import type { PrivacyDemoManifest } from './types.js'

const field = z.object({
  key: z.string().min(1),
  name: z.string().min(1),
  dataType: z.string().min(1),
  category: z.string().min(1),
  confidence: z.number().min(0).max(1).optional(),
  status: z.enum(['pending', 'validated', 'rejected']),
  notes: z.string().optional(),
})

const conditionPredicate = z.object({
  kind: z.literal('predicate'),
  attribute: z.enum(['field.category', 'field.data_type', 'finding.status', 'system.environment']),
  operator: z.enum(['equals', 'not_equals', 'contains', 'in', 'exists']),
  value: z.union([z.string().min(1).max(256), z.array(z.string().min(1).max(256)).min(1).max(50)]).optional(),
}).strict().superRefine((predicate, context) => {
  if (predicate.operator === 'exists' && predicate.value !== undefined) {
    context.addIssue({ code: 'custom', path: ['value'], message: 'exists must not have a value' })
  }
  if (predicate.operator !== 'exists' && predicate.value === undefined) {
    context.addIssue({ code: 'custom', path: ['value'], message: `${predicate.operator} requires a value` })
  }
  if (predicate.operator === 'in' && !Array.isArray(predicate.value)) {
    context.addIssue({ code: 'custom', path: ['value'], message: 'in requires an array value' })
  }
  if (predicate.operator !== 'in' && predicate.operator !== 'exists' && typeof predicate.value !== 'string') {
    context.addIssue({ code: 'custom', path: ['value'], message: `${predicate.operator} requires a string value` })
  }
})

const conditionNode: z.ZodType = z.lazy(() => z.union([
  conditionPredicate,
  z.object({
    kind: z.literal('group'),
    operator: z.enum(['AND', 'OR']),
    children: z.array(conditionNode).min(1).max(20),
  }).strict(),
]))

const conditionPlan = z.object({
  schema_version: z.literal('privacy.condition-plan.v1'),
  root: conditionNode,
}).strict()

const policyBase = {
  key: z.string().min(1),
  name: z.string().min(1).max(200),
  description: z.string().min(1).max(2_000),
  purpose: z.string().min(1).max(1_000),
  reviewAfterDays: z.number().int().min(1).max(1_825),
  priority: z.number().int().min(0).max(1_000),
  conditionPlan,
}

const policy = z.discriminatedUnion('family', [
  z.object({
    ...policyBase,
    family: z.literal('masking'),
    template: z.object({ id: z.literal('data_masking'), version: z.literal('1.0.0') }).strict(),
    action: z.object({
      type: z.literal('mask'),
      method: z.enum(['full', 'partial', 'hash']),
      preserve_length: z.boolean(),
    }).strict(),
  }).strict(),
  z.object({
    ...policyBase,
    family: z.literal('retention'),
    template: z.object({ id: z.literal('data_retention'), version: z.literal('1.0.0') }).strict(),
    action: z.object({
      type: z.literal('retain'),
      retention_days: z.number().int().min(1).max(36_500),
    }).strict(),
  }).strict(),
  z.object({
    ...policyBase,
    family: z.literal('access'),
    template: z.object({ id: z.literal('access_control'), version: z.literal('1.0.0') }).strict(),
    action: z.object({
      type: z.literal('deny'),
      restricted_action: z.enum(['read', 'write', 'delete']),
      reason: z.string().trim().min(1).max(500),
    }).strict(),
  }).strict(),
])

const manifestSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().positive(),
  systems: z.array(z.object({
    key: z.string().min(1),
    name: z.string().min(1),
    type: z.string().min(1),
    description: z.string().min(1),
    datasets: z.array(z.object({
      key: z.string().min(1),
      name: z.string().min(1),
      type: z.string().min(1),
      fields: z.array(field).min(1),
    })).min(1),
  })).min(1),
  notices: z.array(z.object({
    key: z.string().min(1),
    purpose: z.string().min(1),
    effectiveAt: z.string().datetime(),
    bodyUri: z.string().optional(),
    notes: z.string().optional(),
  })),
  ropas: z.array(z.object({
    key: z.string().min(1),
    name: z.string().min(1),
    description: z.string().min(1),
    purpose: z.string().min(1),
    legalBasis: z.string().min(1),
    dataCategories: z.array(z.string()).min(1),
    dataSubjects: z.array(z.string()).min(1),
    recipients: z.array(z.object({
      name: z.string().min(1),
      scope: z.enum(['in_kingdom', 'cross_border']),
      recipientType: z.enum(['internal', 'processor', 'third_party_controller', 'public_authority', 'unspecified']),
      country: z.string().length(2).optional(),
    })).min(1),
    transfers: z.array(z.object({
      destinationCountry: z.string().length(2),
      transferMechanism: z.enum(['scc', 'bcr', 'adequacy_decision', 'certification', 'derogation']),
      notes: z.string().optional(),
    })).optional(),
    retentionPeriodDays: z.number().int().positive(),
    securityMeasures: z.array(z.string()).min(1),
    noticeKey: z.string().optional(),
    dpiaKey: z.string().optional(),
    highRiskAttestation: z.boolean().optional(),
    target: z.enum(['draft', 'published']),
  })),
  dpias: z.array(z.object({
    key: z.string().min(1),
    name: z.string().min(1),
    description: z.string().min(1),
    ropaKey: z.string().optional(),
    target: z.enum(['draft', 'published']),
    assessment: z.object({ likelihood: z.number().int().min(1).max(5), impact: z.number().int().min(1).max(5) }),
    risks: z.array(z.object({
      key: z.string().min(1),
      description: z.string().min(1),
      likelihood: z.number().int().min(1).max(5),
      impact: z.number().int().min(1).max(5),
      mitigations: z.array(z.object({
        key: z.string().min(1),
        description: z.string().min(1),
        status: z.enum(['planned', 'in_progress', 'implemented', 'not_applicable']),
      })),
    })).min(1),
  })),
  dsars: z.array(z.object({
    key: z.string().min(1),
    caseId: z.string().min(1),
    requestType: z.enum(['access', 'erasure', 'portability', 'rectification']),
    requesterName: z.string().min(1),
    requesterEmail: z.string().email(),
    target: z.enum(['open', 'identity_verified', 'data_collection', 'review', 'completed']),
    refusal: z.object({
      ground: z.enum(['art16_ns', 'art16_third_party', 'art16_court', 'art16_ip', 'excessive_pattern']),
      justification: z.string().min(30),
    }).optional(),
  })),
  policies: z.array(policy).length(3),
  settingsValidationGroup: z.string().optional(),
})

function assertUnique(values: string[], label: string): void {
  const normalized = values.map((value) => value.trim().toLowerCase())
  const duplicates = normalized.filter((value, index) => normalized.indexOf(value) !== index)
  if (duplicates.length) throw new Error(`${label} must be unique: ${[...new Set(duplicates)].join(', ')}`)
}

export function loadManifest(path: string): PrivacyDemoManifest {
  const parsed = manifestSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
  const keys = [
    ...parsed.systems.map((x) => x.key),
    ...parsed.systems.flatMap((x) => x.datasets.map((y) => y.key)),
    ...parsed.systems.flatMap((x) => x.datasets.flatMap((y) => y.fields.map((z) => z.key))),
    ...parsed.notices.map((x) => x.key),
    ...parsed.ropas.map((x) => x.key),
    ...parsed.dpias.map((x) => x.key),
    ...parsed.dpias.flatMap((x) => x.risks.map((y) => y.key)),
    ...parsed.dpias.flatMap((x) => x.risks.flatMap((y) => y.mitigations.map((z) => z.key))),
    ...parsed.dsars.map((x) => x.key),
    ...parsed.policies.map((x) => x.key),
  ]
  const duplicates = keys.filter((key, index) => keys.indexOf(key) !== index)
  if (duplicates.length) throw new Error(`Manifest keys must be globally unique: ${[...new Set(duplicates)].join(', ')}`)
  assertUnique(parsed.systems.map((system) => system.name), 'System names')
  assertUnique(parsed.notices.map((notice) => notice.purpose), 'Privacy Notice purposes')
  assertUnique(parsed.ropas.map((ropa) => ropa.name), 'RoPA names')
  assertUnique(parsed.dpias.map((dpia) => dpia.name), 'DPIA names')
  assertUnique(parsed.dsars.map((dsar) => dsar.caseId), 'DSAR case IDs')
  assertUnique(parsed.policies.map((policyDefinition) => policyDefinition.name), 'Policy names')
  if (new Set(parsed.policies.map((policyDefinition) => policyDefinition.family)).size !== 3) {
    throw new Error('Policies manifest must contain exactly one masking, retention, and access definition')
  }
  for (const system of parsed.systems) {
    assertUnique(system.datasets.map((dataset) => dataset.name), `${system.key} dataset names`)
    for (const dataset of system.datasets) assertUnique(
      dataset.fields.map((manifestField) => `${manifestField.name}\u0000${manifestField.category}`),
      `${dataset.key} field/category identities`,
    )
  }
  for (const dpia of parsed.dpias) {
    assertUnique(dpia.risks.map((risk) => risk.description), `${dpia.key} risk descriptions`)
    for (const risk of dpia.risks) assertUnique(risk.mitigations.map((mitigation) => mitigation.description), `${risk.key} mitigation descriptions`)
  }
  for (const ropa of parsed.ropas) {
    if (ropa.noticeKey && !parsed.notices.some((notice) => notice.key === ropa.noticeKey)) throw new Error(`Unknown noticeKey ${ropa.noticeKey}`)
    if (ropa.dpiaKey && !parsed.dpias.some((dpia) => dpia.key === ropa.dpiaKey)) throw new Error(`Unknown dpiaKey ${ropa.dpiaKey}`)
    if (ropa.target === 'published' && !ropa.noticeKey) throw new Error(`${ropa.key}: published RoPA requires noticeKey`)
    if (ropa.dpiaKey) {
      const linked = parsed.dpias.find((dpia) => dpia.key === ropa.dpiaKey)
      if (linked?.ropaKey !== ropa.key) throw new Error(`${ropa.key}: dpiaKey must point to a DPIA whose ropaKey points back`)
      if (ropa.target === 'published' && linked.target !== 'published') throw new Error(`${ropa.key}: published linked RoPA requires a published DPIA target`)
    }
  }
  for (const dpia of parsed.dpias) {
    if (dpia.ropaKey && !parsed.ropas.some((ropa) => ropa.key === dpia.ropaKey)) throw new Error(`Unknown ropaKey ${dpia.ropaKey}`)
  }
  return parsed as PrivacyDemoManifest
}
