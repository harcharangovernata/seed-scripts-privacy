import { mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { authSessionFromToken, readAuthStateAccessToken } from '../../src/lib/auth.js'
import { writeResultJson } from '../../src/lib/artifacts.js'
import { loadRuntimeConfig } from '../../src/lib/env.js'
import { loadManifest } from '../../src/lib/manifest.js'
import { privacyScreenTitle } from '../../src/lib/privacy-screens.js'
import { verifyApiState, type VerificationState } from '../../src/lib/verify-state.js'

const config = loadRuntimeConfig('verify')
const manifest = loadManifest(config.manifestPath)
let state: VerificationState
const screenshots: Array<{ screen: string; path: string; bytes: number }> = []
const runtimeWarnings: string[] = []

function isOptionalTelemetryUrl(input: string): boolean {
  try {
    const url = new URL(input)
    return url.hostname === 'localhost' && url.port === '15018' && url.pathname === '/v1/traces'
  } catch {
    return false
  }
}

function isExpectedOptionalPrivacyResponse(input: string, status?: number): boolean {
  try {
    const url = new URL(input)
    if (
      url.pathname === '/api/v1/privacy/inventory/fields'
      && url.searchParams.has('dataset_id')
    ) return status === undefined || status === 400
    if (/^\/api\/v1\/privacy\/dsar\/[0-9a-f-]{36}\/refusal$/i.test(url.pathname)) {
      return status === undefined || status === 404
    }
    if (/^\/api\/v1\/privacy\/dsar\/[0-9a-f-]{36}\/collected-data$/i.test(url.pathname)) {
      return status === undefined || status === 409
    }
    return false
  } catch {
    return false
  }
}

function installFailureGuards(page: Page): () => void {
  const failures: string[] = []
  page.on('pageerror', (error) => failures.push(`pageerror: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error') {
      const location = message.location()
      const diagnostic = `console: ${message.text()}${location.url ? ` (${location.url}:${location.lineNumber})` : ''}`
      if (isOptionalTelemetryUrl(location.url) || isExpectedOptionalPrivacyResponse(location.url)) runtimeWarnings.push(diagnostic)
      else failures.push(diagnostic)
    }
  })
  page.on('requestfailed', (request) => {
    const diagnostic = `requestfailed: ${request.failure()?.errorText ?? 'unknown error'} ${request.url()}`
    if (isOptionalTelemetryUrl(request.url())) runtimeWarnings.push(diagnostic)
    else failures.push(diagnostic)
  })
  page.on('response', (response) => {
    if (response.url().includes('/api/v1/privacy/') && response.status() >= 400) {
      const diagnostic = `HTTP ${response.status()} ${new URL(response.url()).pathname}`
      if (isExpectedOptionalPrivacyResponse(response.url(), response.status())) runtimeWarnings.push(diagnostic)
      else failures.push(diagnostic)
    }
  })
  return () => expect(failures, failures.join('\n')).toEqual([])
}

async function openScreen(page: Page, suffix: string, heading: RegExp): Promise<void> {
  await page.goto(`/privacy/c/${state.catalogueId}${suffix}`, { waitUntil: 'domcontentloaded' })
  await expect(privacyScreenTitle(page, heading)).toBeVisible({ timeout: 45_000 })
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0)
  await expect(page.getByText(/^Loading(?: tables)?…?$/i)).toHaveCount(0)
}

async function assertPresentation(page: Page, screen: string): Promise<void> {
  await expect(page.locator('body')).not.toContainText(/failed to load|something went wrong|unexpected error/i)
  const problems = await page.evaluate(() => {
    const bodyText = document.body.innerText
    const overflow = document.documentElement.scrollWidth > window.innerWidth + 1
    const rawUuid = /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i.test(bodyText)
    const untranslated = /\b(?:privacy|common)\.[a-z0-9_]+(?:\.[a-z0-9_]+)+\b/i.test(bodyText)
    const brokenImages = Array.from(document.images).filter((image) => image.complete && image.naturalWidth === 0).length
    const clippedControls = Array.from(document.querySelectorAll<HTMLElement>('button, a, input, select')).flatMap((element) => {
      const style = getComputedStyle(element)
      if (style.display === 'none' || style.visibility === 'hidden') return []
      const box = element.getBoundingClientRect()
      const intersects = box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth
      if (!intersects || (box.left >= -1 && box.right <= innerWidth + 1)) return []
      let ancestor = element.parentElement
      while (ancestor) {
        const overflowX = getComputedStyle(ancestor).overflowX
        if ((overflowX === 'auto' || overflowX === 'scroll') && ancestor.scrollWidth > ancestor.clientWidth) return []
        ancestor = ancestor.parentElement
      }
      return [{
        tag: element.tagName.toLowerCase(),
        label: element.getAttribute('aria-label') || element.textContent?.trim().slice(0, 80) || '',
        left: Math.round(box.left),
        right: Math.round(box.right),
      }]
    })
    return { overflow, rawUuid, untranslated, brokenImages, clippedControls }
  })
  expect(problems).toEqual({ overflow: false, rawUuid: false, untranslated: false, brokenImages: 0, clippedControls: [] })
  mkdirSync(config.resultsDir, { recursive: true })
  const path = join(config.resultsDir, `${screen}.png`)
  const buffer = await page.screenshot({ path, fullPage: false })
  expect(buffer.subarray(1, 4).toString()).toBe('PNG')
  expect(buffer.readUInt32BE(16)).toBe(1440)
  expect(buffer.readUInt32BE(20)).toBe(900)
  expect(statSync(path).size).toBeGreaterThan(5_000)
  screenshots.push({ screen, path, bytes: statSync(path).size })
}

function statusLabel(status: string): RegExp {
  return new RegExp(status.replaceAll('_', '[ _]'), 'i')
}

async function exactRow(page: Page, label: string): Promise<ReturnType<Page['getByRole']>> {
  const row = page.getByRole('row').filter({ has: page.getByText(label, { exact: true }) }).first()
  await expect(row).toBeVisible()
  return row
}

test.beforeAll(async () => {
  const token = readAuthStateAccessToken(config.authStatePath)
  const auth = authSessionFromToken(token, config.tenantId)
  state = await verifyApiState(config, manifest, auth)
})

test.afterAll(() => {
  if (!state) return
  writeResultJson(join(config.resultsDir, 'verify.json'), {
      tenantId: config.tenantId,
      catalogueId: state.catalogueId,
      screens: screenshots,
      warnings: [...new Set(runtimeWarnings)],
      verifiedAt: new Date().toISOString(),
  })
})

test('overview KPIs match API truth', async ({ page }) => {
  const assertNoRuntimeFailures = installFailureGuards(page)
  await openScreen(page, '', /^Privacy Overview$/i)
  const metrics: Array<[RegExp, string]> = [
    [/systems/i, 'total_systems'],
    [/datasets|tables/i, 'total_datasets'],
    [/fields|columns/i, 'total_fields'],
    [/open.*dsar/i, 'open_dsar_count'],
    [/open.*dpia/i, 'open_dpia_count'],
    [/pending.*findings/i, 'pending_findings'],
  ]
  for (const [label, key] of metrics) {
    const value = state.overviewKpis[key]
    expect(typeof value).toBe('number')
    const card = page.getByRole('button').filter({ hasText: label }).first()
    await expect(card).toBeVisible()
    await expect(card).toContainText(String(value))
  }
  await assertPresentation(page, 'overview')
  assertNoRuntimeFailures()
})

test('inventory shows all populated datasets, findings, and a working detail view', async ({ page }) => {
  const assertNoRuntimeFailures = installFailureGuards(page)
  await openScreen(page, '/inventory', /^Privacy Inventory$/i)
  for (const dataset of manifest.systems.flatMap((system) => system.datasets)) {
    await expect(page.getByText(dataset.name, { exact: true }).first()).toBeVisible()
  }
  await expect(page.getByText(/PII tags pending/i)).toBeVisible()
  const customerDataset = manifest.systems[0]?.datasets[0]
  if (!customerDataset) throw new Error('Manifest has no customer dataset')
  const customerCard = page.getByRole('button').filter({ hasText: customerDataset.name }).first()
  await expect(customerCard).toBeVisible()
  await assertPresentation(page, 'inventory')
  await customerCard.click()
  await expect(page).toHaveURL(new RegExp(`[?&]table=${state.datasetIds[customerDataset.key]}(?:&|$)`))
  await expect(page.getByText(customerDataset.name, { exact: true }).first()).toBeVisible()
  for (const field of customerDataset.fields) await expect(page.getByText(field.name, { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: /^Findings$/i }).click()
  for (const status of new Set(customerDataset.fields.map((field) => field.status))) await expect(page.getByText(statusLabel(status)).first()).toBeVisible()
  assertNoRuntimeFailures()
})

test('RoPA renders every activity and its desired state with required detail navigation', async ({ page }) => {
  const assertNoRuntimeFailures = installFailureGuards(page)
  await openScreen(page, '/ropa', /^Records of Processing Activities$/i)
  for (const desired of manifest.ropas) {
    const row = await exactRow(page, desired.name)
    await expect(row).toContainText(statusLabel(desired.target))
  }
  await assertPresentation(page, 'ropa')
  const selected = manifest.ropas[0]
  if (!selected) throw new Error('Manifest has no RoPA')
  await (await exactRow(page, selected.name)).click()
  await expect(page).toHaveURL(new RegExp(`/privacy/c/${state.catalogueId}/ropa/${state.ropaIds[selected.key]}/?$`))
  await expect(page.getByText(selected.name, { exact: true }).first()).toBeVisible()
  await expect(page.locator('body')).toContainText(selected.purpose)
  assertNoRuntimeFailures()
})

test('DSAR renders all four personas and lifecycle states with required detail navigation', async ({ page }) => {
  const assertNoRuntimeFailures = installFailureGuards(page)
  await openScreen(page, '/dsar', /^Data Subject Access Requests$/i)
  const expectedStatus = (target: string): string => ({
    open: 'open',
    identity_verified: 'awaiting_data_collection',
    data_collection: 'in_progress',
    review: 'awaiting_data_review',
    completed: 'completed',
  }[target] ?? target)
  for (const desired of manifest.dsars) {
    const row = await exactRow(page, desired.requesterName)
    await expect(row).toContainText(statusLabel(expectedStatus(desired.target)))
  }
  await assertPresentation(page, 'dsar')
  const selected = manifest.dsars[0]
  if (!selected) throw new Error('Manifest has no DSAR')
  await (await exactRow(page, selected.requesterName)).click()
  await expect(page).toHaveURL(new RegExp(`/privacy/c/${state.catalogueId}/dsar/${state.dsarIds[selected.key]}/?$`))
  await expect(page.locator('body')).toContainText(selected.requesterName)
  await expect(page.locator('body')).toContainText(selected.requesterEmail)
  await expect(page.locator('body')).toContainText(statusLabel(selected.requestType))
  assertNoRuntimeFailures()
})

test('DPIA renders all assessments and desired states with required detail navigation', async ({ page }) => {
  const assertNoRuntimeFailures = installFailureGuards(page)
  await openScreen(page, '/dpia', /^Data Protection Impact Assessments$/i)
  for (const desired of manifest.dpias) {
    const row = await exactRow(page, desired.name)
    await expect(row).toContainText(desired.target === 'draft' ? /draft|awaiting risks/i : statusLabel(desired.target))
  }
  await assertPresentation(page, 'dpia')
  const selected = manifest.dpias[0]
  if (!selected) throw new Error('Manifest has no DPIA')
  await (await exactRow(page, selected.name)).click()
  await expect(page).toHaveURL(new RegExp(`/privacy/c/${state.catalogueId}/dpia/${state.dpiaIds[selected.key]}/?$`))
  await expect(page.getByText(selected.name, { exact: true }).first()).toBeVisible()
  await page.getByRole('tab', { name: /^Risks$/i }).click()
  await expect(page.locator('body')).toContainText(selected.risks[0]?.description ?? '')
  assertNoRuntimeFailures()
})

test('settings renders current read-only validated configuration', async ({ page }) => {
  const assertNoRuntimeFailures = installFailureGuards(page)
  await openScreen(page, '/settings', /^Privacy Settings$/i)
  await expect(page.getByRole('button', { name: /general/i }).first()).toBeVisible()
  await expect(page.getByText(/jurisdiction/i).first()).toBeVisible()
  await expect(page.locator('#privacy-settings-default-taxonomy')).toBeVisible()
  const taxonomy = String(state.settings.general_default_taxonomy || 'gdpr')
  await expect(page.locator('#privacy-settings-default-taxonomy')).toContainText(new RegExp(taxonomy, 'i'))
  await assertPresentation(page, 'settings')
  assertNoRuntimeFailures()
})
