import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadManifest } from '../../src/lib/manifest.js'
import {
  createPolicyRunLedger,
  loadPolicyRunLedger,
  ownedPolicyName,
  parsePolicy,
  savePolicyRunLedger,
  updatePolicyBody,
  validatePolicyRunId,
} from '../../src/lib/policies-v1.js'

const roots: string[] = []
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })))

describe('Policies V1 verification contract', () => {
  it('keeps the manifest discriminated across exactly three policy families', () => {
    const policies = loadManifest('manifests/privacy-demo-v1.json').policies
    expect(policies.map((policy) => policy.family)).toEqual(['masking', 'retention', 'access'])
    expect(policies.map((policy) => `${policy.template.id}@${policy.template.version}`)).toEqual([
      'data_masking@1.0.0',
      'data_retention@1.0.0',
      'access_control@1.0.0',
    ])
  })

  const runtimeTarget = {
    platformAssetId: '10000000-0000-4000-8000-000000000001',
    label: 'Customers',
    fieldAssetId: '10000000-0000-4000-8000-000000000002',
    fieldName: 'account_number',
  }

  it('builds a complete category-scoped update without DSL or runtime bindings', () => {
    const desired = loadManifest('manifests/privacy-demo-v1.json').policies[0]
    if (!desired) throw new Error('missing policy fixture')
    const body = updatePolicyBody(
      'catalogue-1',
      desired,
      'run_20260727',
      4,
      {
        taxonomyVersion: '2026.07',
        categories: [{ id: 'PII.Email', label: 'Email' }],
        stewards: [{ id: 'steward-1', label: 'Privacy Steward' }],
      },
      runtimeTarget,
    )
    expect(body).toMatchObject({
      service_catalog_id: 'catalogue-1',
      expected_version: 4,
      policy_type: 'masking',
      name: ownedPolicyName('run_20260727', desired.name),
      data_scope: { kind: 'table', platform_asset_id: '10000000-0000-4000-8000-000000000001' },
      scope: { taxonomy_version: '2026.07', category_ids: ['PII.Email'] },
      action: { type: 'mask', method: 'partial', preserve_length: true },
    })
    expect(body).not.toHaveProperty('policy_dsl')
    expect(body).not.toHaveProperty('compiled_policy')
    expect(body).not.toHaveProperty('execution_target')
  })

  it('supports a field-only scope without requiring a category', () => {
    const desired = loadManifest('manifests/privacy-demo-v1.json').policies[0]
    if (!desired) throw new Error('missing policy fixture')
    const body = updatePolicyBody(
      'catalogue-1',
      desired,
      'run_20260727',
      4,
      {
        taxonomyVersion: '2026.07',
        categories: [],
        stewards: [{ id: 'steward-1', label: 'Privacy Steward' }],
      },
      runtimeTarget,
      'field-only',
    )
    expect(body).toMatchObject({
      scope: {
        taxonomy_version: '',
        category_ids: [],
        field_keys: [runtimeTarget.fieldAssetId],
      },
    })
  })

  it('rejects field-only scope when the canonical field is unavailable', () => {
    const desired = loadManifest('manifests/privacy-demo-v1.json').policies[0]
    if (!desired) throw new Error('missing policy fixture')
    expect(() => updatePolicyBody(
      'catalogue-1', desired, 'run_20260727', 4,
      { taxonomyVersion: '2026.07', categories: [], stewards: [{ id: 'steward-1', label: 'Privacy Steward' }] },
      undefined,
      'field-only',
    )).toThrow(/canonical runtime field/)
  })

  it('parses bare and wrapped policy resources strictly', () => {
    const value = {
      id: 'policy-1',
      service_catalog_id: 'catalogue-1',
      policy_type: 'retention',
      name: 'Retention',
      status: 'draft',
      validation_status: 'invalid',
      version: 2,
    }
    expect(parsePolicy({ data: { policy: value } })).toMatchObject({
      id: 'policy-1',
      policyType: 'retention',
      validationStatus: 'invalid',
      version: 2,
    })
    expect(() => parsePolicy({ ...value, policy_type: 'sharing' })).toThrow(/unsupported policy_type/)
  })

  it('binds an ownership ledger to one run, tenant, and catalogue', () => {
    const root = mkdtempSync(join(tmpdir(), 'policies-v1-ledger-'))
    roots.push(root)
    const path = join(root, 'owned.json')
    const ledger = createPolicyRunLedger('run_20260727', 'tenant-1', 'catalogue-1')
    ledger.policyIds.push('policy-1')
    savePolicyRunLedger(path, ledger)
    expect(loadPolicyRunLedger(path, {
      runId: 'run_20260727',
      tenantId: 'tenant-1',
      catalogueId: 'catalogue-1',
    }).policyIds).toEqual(['policy-1'])
    expect(() => loadPolicyRunLedger(path, {
      runId: 'run_20260728',
      tenantId: 'tenant-1',
      catalogueId: 'catalogue-1',
    })).toThrow(/different run, tenant, or catalogue/)
  })

  it('rejects run IDs that cannot be used as bounded ownership markers', () => {
    expect(validatePolicyRunId('run_20260727')).toBe('run_20260727')
    expect(() => validatePolicyRunId('short')).toThrow(/8-64/)
    expect(() => validatePolicyRunId('../../tenant')).toThrow(/8-64/)
    expect(() => validatePolicyRunId('run id with spaces')).toThrow(/8-64/)
  })
})
