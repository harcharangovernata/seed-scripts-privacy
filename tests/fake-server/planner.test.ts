import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writePrivateJson } from '../../src/lib/artifacts.js'
import { loadManifest } from '../../src/lib/manifest.js'
import { buildPlan } from '../../src/lib/planner.js'
import { applyPlan } from '../../src/lib/reconciler.js'
import type { AuthSession, RuntimeConfig } from '../../src/lib/types.js'

const servers: ReturnType<typeof createServer>[] = []
const roots: string[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }))
})

function send(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

async function runtime(
  duplicateSystem = false,
  settingsValid = true,
  confirmSettingsValidateReadOnly = true,
  connectorConnected = true,
  unmanagedSystem = false,
): Promise<{ config: RuntimeConfig; methods: string[]; root: string }> {
  const methods: string[] = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://test')
    const path = url.pathname.replace('/api/v1/privacy/', '')
    methods.push(`${request.method} ${path}`)
    if (path === 'health') {
      if (request.headers.authorization !== 'Bearer test-token' || request.headers['x-tenant-id'] !== 'tenant-1') {
        return send(response, { error: 'user context required' }, 403)
      }
      return send(response, { status: 'ok', module: 'privacy', version: '1.2.3', build_time: '2026-07-23T00:00:00Z', checks: { database: 'ok' } })
    }
    if (path === 'service-catalogues') return send(response, { data: { catalogues: [{ id: 'catalogue-1', name: 'Privacy Demo' }] } })
    if (path === 'org-profile') return send(response, { data: { profile: { organisation_name: 'Demo' }, found: true, complete: true, missing_fields: [] } })
    if (path === 'connector-status') return send(response, { connected: connectorConnected, connectors: [] })
    if (path === 'settings/privacy') return send(response, { data: { settings: { scanning_enabled: false } } })
    if (path === 'settings/privacy/schema') return send(response, { data: { schema: { type: 'object' } } })
    if (path === 'settings/validate' && request.method === 'POST') return send(response, { data: { valid: settingsValid, errors: settingsValid ? {} : { general: 'invalid' }, warnings: {} } })
    if (path === 'inventory/systems') {
      const list = duplicateSystem
        ? [
            { id: 'system-1', name: 'Customer CRM', system_type: 'saas', description: 'Customer profiles, preferences, and support relationships.', service_catalog_id: 'catalogue-1' },
            { id: 'system-2', name: 'Customer CRM', system_type: 'saas', description: 'Customer profiles, preferences, and support relationships.', service_catalog_id: 'catalogue-1' },
          ]
        : unmanagedSystem
          ? [{ id: 'system-existing', name: 'Clinical Records', system_type: 'database', description: 'Existing demo content.', service_catalog_id: 'catalogue-1' }]
          : []
      return send(response, { data: { list, total: list.length } })
    }
    if (path === 'notices') return send(response, { data: { notices: [], total: 0 } })
    if (['inventory/datasets', 'inventory/findings', 'ropa', 'dpia', 'dsar'].includes(path)) return send(response, { data: { list: [], total: 0 } })
    return send(response, { error: `unexpected ${request.method} ${path}` }, 500)
  })
  servers.push(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing test address')
  const root = mkdtempSync(join(tmpdir(), 'privacy-planner-'))
  roots.push(root)
  const base = new URL(`http://127.0.0.1:${address.port}/`)
  const config: RuntimeConfig = {
    command: 'plan',
    webUrl: base,
    apiUrl: new URL('/api/v1/privacy/', base),
    healthUrl: new URL('/api/v1/privacy/health', base),
    tenantId: 'tenant-1',
    serviceCatalogueId: 'catalogue-1',
    authStatePath: join(root, 'state.json'),
    manifestPath: join(process.cwd(), 'manifests/privacy-demo-v1.json'),
    resultsDir: join(root, 'results'),
    planTtlMinutes: 15,
    allowHttpLocalhost: true,
    allowCrossOriginApi: false,
    allowUnmanagedRecords: false,
    confirmSettingsValidateReadOnly,
  }
  return { config, methods, root }
}

const auth: AuthSession = { accessToken: 'test-token', tenantId: 'tenant-1', userId: 'user-1', roles: ['admin', 'privacy_dpo'] }

function addApplyContracts(config: RuntimeConfig, root: string): void {
  const resetPath = join(root, 'reset.json')
  const reservationPath = join(root, 'reservation.json')
  writeFileSync(resetPath, JSON.stringify({
    schemaVersion: 1,
    tenantId: 'tenant-1',
    owner: 'Platform Operations',
    procedure: 'Supported disposable tenant reprovision workflow',
    requiredRole: 'platform_admin',
    expectedMinutes: 10,
    rehearsedAt: new Date().toISOString(),
    evidenceUri: 'https://evidence.example/reset/1',
    postResetChecks: ['health ready', 'lists empty'],
  }), { mode: 0o600 })
  writeFileSync(reservationPath, JSON.stringify({
    schemaVersion: 1,
    reservationId: 'reservation-1',
    tenantId: 'tenant-1',
    owner: 'release-operator@example.test',
    targetHost: config.webUrl.hostname,
    issuedAt: new Date(Date.now() - 1_000).toISOString(),
    expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
  }), { mode: 0o600 })
  chmodSync(resetPath, 0o600)
  chmodSync(reservationPath, 0o600)
  config.resetContractPath = resetPath
  config.writerReservationPath = reservationPath
}

describe('desired-state planner', () => {
  it('produces a dependency-ordered, fully bound plan without mutating settings', async () => {
    const { config, methods } = await runtime()
    const plan = await buildPlan(config, loadManifest(config.manifestPath), auth)
    expect(plan.actions.length).toBeGreaterThan(20)
    expect(plan.actions.every((action) => action.expectedBefore && action.after)).toBe(true)
    expect(plan.actions.map((action) => action.phase)).toEqual([...plan.actions.map((action) => action.phase)].sort((a, b) => a - b))
    const index = new Map(plan.actions.map((action, actionIndex) => [action.id, actionIndex]))
    for (const [actionIndex, action] of plan.actions.entries()) {
      for (const dependency of action.dependencies) expect(index.get(dependency)).toBeLessThan(actionIndex)
    }
    const kindsFor = (key: string): string[] => plan.actions.filter((action) => action.resourceKey === key).map((action) => action.kind)
    expect(kindsFor('dsar.alice-access')).toEqual([
      'create-dsar',
      'add-dsar-identity',
      'verify-dsar-identity',
      'start-dsar-data-collection',
      'complete-dsar-data-collection',
      'approve-dsar-data-review',
      'complete-dsar-redaction-review',
      'record-dsar-export-consent',
      'generate-dsar-export',
      'complete-dsar',
    ])
    const dpiaPublish = plan.actions.find((action) => action.resourceKey === 'dpia.payment-processing' && action.kind === 'dpia-publish')
    const dpiaLink = plan.actions.find((action) => action.resourceKey === 'ropa.payment-processing' && action.kind === 'link-ropa-dpia')
    expect(dpiaLink?.dependencies).toContain(dpiaPublish?.id)
    expect(plan.actions.some((action) => action.path.includes('inventory/datasets'))).toBe(false)
    expect(methods).toContain('POST settings/validate')
    expect(methods).toContain('GET connector-status')
    expect(methods.some((entry) => /^PUT settings\//.test(entry))).toBe(false)
    expect(plan.target.deploymentVersion).toBe('1.2.3')
    expect(plan.target.manifestHash).toMatch(/^[a-f0-9]{64}$/)
  })

  it('fails planning on duplicate stable identities', async () => {
    const { config } = await runtime(true)
    await expect(buildPlan(config, loadManifest(config.manifestPath), auth)).rejects.toThrow(/ambiguous desired-state match/)
  })

  it('keeps strict isolation by default and can explicitly coexist with unrelated demo records', async () => {
    const strict = await runtime(false, true, true, true, true)
    await expect(buildPlan(strict.config, loadManifest(strict.config.manifestPath), auth)).rejects.toThrow(/unmanaged records: Clinical Records/)

    const coexist = await runtime(false, true, true, true, true)
    coexist.config.allowUnmanagedRecords = true
    const plan = await buildPlan(coexist.config, loadManifest(coexist.config.manifestPath), auth)
    expect(plan.target.reconciliationMode).toBe('coexist')
    expect(plan.actions.some((action) => action.description.includes('Clinical Records'))).toBe(false)
    expect(plan.actions.filter((action) => action.kind === 'create-system')).toHaveLength(3)
  })

  it('keeps settings validation POST opt-in and fails closed on an invalid response', async () => {
    const disabled = await runtime(false, true, false)
    await buildPlan(disabled.config, loadManifest(disabled.config.manifestPath), auth)
    expect(disabled.methods).not.toContain('POST settings/validate')

    const invalid = await runtime(false, false, true)
    await expect(buildPlan(invalid.config, loadManifest(invalid.config.manifestPath), auth)).rejects.toThrow(/Settings validation failed/)
  })

  it('fails planning before writes when connector-backed DSAR collection is unavailable', async () => {
    const { config, methods } = await runtime(false, true, true, false)
    await expect(buildPlan(config, loadManifest(config.manifestPath), auth)).rejects.toThrow(/connector-backed subject-data adapter/)
    expect(methods.some((entry) => /^(POST|PUT) /.test(entry))).toBe(false)
  })

  it('rejects a non-empty no-change apply before any business write', async () => {
    const { config, methods, root } = await runtime()
    addApplyContracts(config, root)
    const manifest = loadManifest(config.manifestPath)
    const plan = await buildPlan(config, manifest, auth)
    const path = join(root, 'plan.json')
    writePrivateJson(path, plan)
    config.command = 'apply'
    const before = methods.length
    await expect(applyPlan(config, manifest, auth, { planPath: path, expectNoChanges: true })).rejects.toThrow(/Expected a no-change plan/)
    const applyMethods = methods.slice(before)
    expect(applyMethods.filter((entry) => /^(POST|PUT) /.test(entry))).toEqual(['POST settings/validate'])
  })

  it('rejects an expired plan before contacting the deployment', async () => {
    const { config, methods, root } = await runtime()
    const manifest = loadManifest(config.manifestPath)
    const plan = await buildPlan(config, manifest, auth)
    plan.expiresAt = new Date(Date.now() - 1).toISOString()
    const path = join(root, 'expired.json')
    writePrivateJson(path, plan)
    const before = methods.length
    await expect(applyPlan(config, manifest, auth, { planPath: path, expectNoChanges: false })).rejects.toThrow(/expired/)
    expect(methods).toHaveLength(before)
  })
})
