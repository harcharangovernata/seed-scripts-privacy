export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }
export type JsonObject = { [key: string]: JsonValue }

export type FindingStatus = 'pending' | 'validated' | 'rejected'
export type WorkflowTarget = 'draft' | 'published'
export type DSARTarget = 'open' | 'identity_verified' | 'data_collection' | 'review' | 'completed'

export interface ManifestField {
  key: string
  name: string
  dataType: string
  category: string
  confidence?: number
  status: FindingStatus
  notes?: string
}

export interface ManifestDataset {
  key: string
  name: string
  type: string
  fields: ManifestField[]
}

export interface ManifestSystem {
  key: string
  name: string
  type: string
  description: string
  datasets: ManifestDataset[]
}

export interface ManifestNotice {
  key: string
  purpose: string
  effectiveAt: string
  bodyUri?: string
  notes?: string
}

export interface ManifestRecipient {
  name: string
  scope: 'in_kingdom' | 'cross_border'
  recipientType: 'internal' | 'processor' | 'third_party_controller' | 'public_authority' | 'unspecified'
  country?: string
}

export interface ManifestTransfer {
  destinationCountry: string
  transferMechanism: 'scc' | 'bcr' | 'adequacy_decision' | 'certification' | 'derogation'
  notes?: string
}

export interface ManifestRoPA {
  key: string
  name: string
  description: string
  purpose: string
  legalBasis: string
  dataCategories: string[]
  dataSubjects: string[]
  recipients: ManifestRecipient[]
  transfers?: ManifestTransfer[]
  retentionPeriodDays: number
  securityMeasures: string[]
  noticeKey?: string
  dpiaKey?: string
  highRiskAttestation?: boolean
  target: WorkflowTarget
}

export interface ManifestMitigation {
  key: string
  description: string
  status: 'planned' | 'in_progress' | 'implemented' | 'not_applicable'
}

export interface ManifestRisk {
  key: string
  description: string
  likelihood: number
  impact: number
  mitigations: ManifestMitigation[]
}

export interface ManifestDPIA {
  key: string
  name: string
  description: string
  ropaKey?: string
  target: WorkflowTarget
  assessment: { likelihood: number; impact: number }
  risks: ManifestRisk[]
}

export interface ManifestDSAR {
  key: string
  caseId: string
  requestType: 'access' | 'erasure' | 'portability' | 'rectification'
  requesterName: string
  requesterEmail: string
  target: DSARTarget
  refusal?: { ground: 'art16_ns' | 'art16_third_party' | 'art16_court' | 'art16_ip' | 'excessive_pattern'; justification: string }
}

export type PolicyFamily = 'masking' | 'retention' | 'access'
export type PolicyStatus = 'draft' | 'validated'
export type PolicyValidationStatus = 'not_validated' | 'invalid' | 'validated'

export interface PrivacyConditionPredicate {
  kind: 'predicate'
  attribute: 'field.category' | 'field.data_type' | 'finding.status' | 'system.environment'
  operator: 'equals' | 'not_equals' | 'contains' | 'in' | 'exists'
  value?: string | string[]
}

export interface PrivacyConditionGroup {
  kind: 'group'
  operator: 'AND' | 'OR'
  children: PrivacyConditionNode[]
}

export type PrivacyConditionNode = PrivacyConditionGroup | PrivacyConditionPredicate

export interface PrivacyConditionPlan {
  schema_version: 'privacy.condition-plan.v1'
  root: PrivacyConditionNode
}

interface ManifestPolicyBase {
  key: string
  name: string
  description: string
  purpose: string
  reviewAfterDays: number
  priority: number
  conditionPlan: PrivacyConditionPlan
}

export interface ManifestMaskingPolicy extends ManifestPolicyBase {
  family: 'masking'
  template: { id: 'data_masking'; version: '1.0.0' }
  action: { type: 'mask'; method: 'full' | 'partial' | 'hash'; preserve_length: boolean }
}

export interface ManifestRetentionPolicy extends ManifestPolicyBase {
  family: 'retention'
  template: { id: 'data_retention'; version: '1.0.0' }
  action: { type: 'retain'; retention_days: number }
}

export interface ManifestAccessPolicy extends ManifestPolicyBase {
  family: 'access'
  template: { id: 'access_control'; version: '1.0.0' }
  action: { type: 'deny'; restricted_action: 'read' | 'write' | 'delete'; reason: string }
}

export type ManifestPolicy = ManifestMaskingPolicy | ManifestRetentionPolicy | ManifestAccessPolicy

export interface PrivacyDemoManifest {
  id: string
  version: number
  systems: ManifestSystem[]
  notices: ManifestNotice[]
  ropas: ManifestRoPA[]
  dpias: ManifestDPIA[]
  dsars: ManifestDSAR[]
  policies: ManifestPolicy[]
  settingsValidationGroup?: string
}

export interface TargetBinding {
  webUrl: string
  apiUrl: string
  tenantId: string
  serviceCatalogueId: string
  reconciliationMode: 'exclusive' | 'coexist'
  deploymentVersion: string
  deploymentFingerprint: string
  orgProfileFingerprint: string
  manifestHash: string
  resetContractHash: string
  writerReservationHash: string
  writerReservationId: string
}

export interface CollectionPrecondition {
  kind: 'collection-count'
  path: string
  collection: string
  match: JsonObject
  expectedCount: number
}

export interface ResourcePrecondition {
  kind: 'resource-projection'
  path: string
  resource: string
  expected: JsonObject
  missingOrNull?: string[]
}

export type ActionPrecondition = CollectionPrecondition | ResourcePrecondition

export interface PlanAction {
  id: string
  phase: number
  kind: string
  resourceKey: string
  description: string
  method: 'POST' | 'PUT'
  path: string
  body?: JsonObject
  dependencies: string[]
  expectedBefore: ActionPrecondition
  after: JsonObject
  capture?: { ref: string; resource: string }
  completionEvidence?: { path: string; collection: string; match: JsonObject }
}

export interface SavedPlan {
  schemaVersion: 1
  planId: string
  createdAt: string
  expiresAt: string
  target: TargetBinding
  manifest: { id: string; version: number }
  resolvedRefs: Record<string, string>
  actions: PlanAction[]
}

export interface Checkpoint {
  schemaVersion: 1
  planId: string
  completedActionIds: string[]
  refs: Record<string, string>
  actionResults: Record<string, { status: number; recoveredAfterUnknownOutcome?: boolean }>
  updatedAt: string
}

export interface RuntimeConfig {
  command: 'plan' | 'apply' | 'verify' | 'policies-v1'
  webUrl: URL
  apiUrl: URL
  healthUrl: URL
  tenantId?: string
  serviceCatalogueId?: string
  user?: string
  passwordFile?: string
  accessTokenFile?: string
  authStatePath: string
  manifestPath: string
  resultsDir: string
  planTtlMinutes: number
  resetContractPath?: string
  writerReservationPath?: string
  deploymentVersionOverride?: string
  allowHttpLocalhost: boolean
  allowCrossOriginApi: boolean
  allowUnmanagedRecords: boolean
  confirmSettingsValidateReadOnly: boolean
}

export interface AuthSession {
  accessToken: string
  tenantId: string
  userId: string
  roles: string[]
}

export interface ApiResponse<T = unknown> {
  status: number
  headers: Headers
  body: T
}
