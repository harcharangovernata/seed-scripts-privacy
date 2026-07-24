import { chmodSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { chromium, type Page } from '@playwright/test'
import { PrivacyApiClient, readCollection } from './api.js'
import { readSecretFile } from './env.js'
import { privacyScreens, privacyScreenTitle } from './privacy-screens.js'
import type { AuthSession, RuntimeConfig } from './types.js'

interface TokenClaims {
  sub?: string
  tenant_id?: string
  role?: string
  roles?: string[]
  realm_access?: { roles?: string[] }
  resource_access?: Record<string, { roles?: string[] }>
}

function decodeClaims(token: string): TokenClaims {
  const parts = token.split('.')
  if (parts.length < 2 || !parts[1]) throw new Error('Access token is not a JWT')
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as TokenClaims
}

function rolesFromClaims(claims: TokenClaims): string[] {
  const roles = new Set<string>()
  if (claims.role) roles.add(claims.role)
  for (const role of claims.roles ?? []) roles.add(role)
  for (const role of claims.realm_access?.roles ?? []) roles.add(role)
  for (const resource of Object.values(claims.resource_access ?? {})) {
    for (const role of resource.roles ?? []) roles.add(role)
  }
  return [...roles].map((role) => role.toLowerCase())
}

export function authSessionFromToken(accessToken: string, configuredTenantId?: string): AuthSession {
  const claims = decodeClaims(accessToken)
  if (!claims.sub) throw new Error('Access token has no sub claim')
  const tenantId = configuredTenantId || claims.tenant_id
  if (!tenantId) throw new Error('DEMO_TENANT_ID is required when the access token has no tenant_id claim')
  if (configuredTenantId && claims.tenant_id && configuredTenantId !== claims.tenant_id) throw new Error('DEMO_TENANT_ID does not match token')
  return { accessToken, tenantId, userId: claims.sub, roles: rolesFromClaims(claims) }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

async function preflightPrivacyRoutes(page: Page, config: RuntimeConfig, auth: AuthSession): Promise<void> {
  const api = new PrivacyApiClient(config.apiUrl, auth.accessToken, auth.tenantId)
  const catalogues = readCollection((await api.get('service-catalogues')).body, 'catalogues').map(record)
  const visible = config.serviceCatalogueId
    ? catalogues.filter((catalogue) => catalogue.id === config.serviceCatalogueId)
    : catalogues
  if (visible.length !== 1 || typeof visible[0]?.id !== 'string') {
    throw new Error(config.serviceCatalogueId
      ? `Configured service catalogue is not visible: ${config.serviceCatalogueId}`
      : `Expected one visible service catalogue; found ${catalogues.length}. Set DEMO_SERVICE_CATALOGUE_ID.`)
  }
  const catalogueId = visible[0].id
  const failures: string[] = []
  const captureFailure = (response: { url(): string; status(): number }): void => {
    if (response.url().includes('/api/v1/privacy/') && response.status() >= 400) {
      failures.push(`HTTP ${response.status()} ${new URL(response.url()).pathname}`)
    }
  }
  page.on('response', captureFailure)
  try {
    for (const { key, suffix, title } of privacyScreens) {
      const response = await page.goto(`/privacy/c/${catalogueId}${suffix}`, { waitUntil: 'domcontentloaded' })
      if (!response || !response.ok()) throw new Error(`Privacy route did not load: ${key}`)
      await privacyScreenTitle(page, title).waitFor({ state: 'visible', timeout: 45_000 })
      await page.locator('[aria-busy="true"]').first().waitFor({ state: 'detached', timeout: 45_000 })
      const body = await page.locator('body').innerText()
      if (/failed to load|something went wrong|unexpected error/i.test(body)) throw new Error(`Privacy route rendered an error: ${key}`)
    }
  } finally {
    page.off('response', captureFailure)
  }
  if (failures.length) throw new Error(`Privacy route preflight observed API failures: ${[...new Set(failures)].join(', ')}`)
}

function assertProtectedFile(path: string, label: string): void {
  const permissions = statSync(path).mode & 0o777
  if ((permissions & 0o077) !== 0) throw new Error(`${label} must not be readable or writable by group/others: ${path}`)
}

export async function loginViaPage(page: Page, config: RuntimeConfig): Promise<AuthSession> {
  if (!config.user || !config.passwordFile) throw new Error('UI login requires DEMO_USER and DEMO_PASSWORD_FILE')
  assertProtectedFile(config.passwordFile, 'DEMO_PASSWORD_FILE')
  const password = readSecretFile(config.passwordFile)
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  await page.getByRole('textbox', { name: /email|username/i }).fill(config.user)
  await page.locator('input[type="password"]').first().fill(password)
  await page.getByRole('button', { name: /^(login|sign in)$/i }).click()
  await page.waitForURL((url) => !/\/(login|set-new-password)\b/.test(url.pathname), { timeout: 30_000 }).catch(() => undefined)

  if (page.url().includes('/set-new-password')) {
    const fields = page.locator('input[type="password"]')
    await fields.nth(0).fill(password)
    await fields.nth(1).fill(password)
    await page.getByRole('button', { name: /set password|continue/i }).click()
    await page.waitForURL((url) => !/\/(login|set-new-password)\b/.test(url.pathname), { timeout: 30_000 })
  }
  if (/\/(login|set-new-password)\b/.test(new URL(page.url()).pathname)) throw new Error('UI login did not establish an authenticated session')

  const accessToken = await page.evaluate(() =>
    localStorage.getItem('access_token') || localStorage.getItem('governata_auth_token') || '',
  )
  if (!accessToken) throw new Error('Authenticated UI did not expose an access token in the canonical localStorage keys')
  const session = authSessionFromToken(accessToken, config.tenantId)
  await preflightPrivacyRoutes(page, config, session)
  return session
}

async function loginWithUI(config: RuntimeConfig): Promise<AuthSession> {
  const browser = await chromium.launch({ headless: true })
  try {
    mkdirSync(dirname(config.authStatePath), { recursive: true, mode: 0o700 })
    chmodSync(dirname(config.authStatePath), 0o700)
    const context = await browser.newContext({ baseURL: config.webUrl.toString() })
    const page = await context.newPage()
    const session = await loginViaPage(page, config)
    await context.storageState({ path: config.authStatePath })
    chmodSync(config.authStatePath, 0o600)
    await context.close()
    return session
  } finally {
    await browser.close()
  }
}

export async function authenticate(config: RuntimeConfig): Promise<AuthSession> {
  if (config.accessTokenFile) {
    if (config.command === 'verify') throw new Error('verify requires real UI login; DEMO_ACCESS_TOKEN_FILE is not accepted')
    assertProtectedFile(config.accessTokenFile, 'DEMO_ACCESS_TOKEN_FILE')
    const accessToken = readSecretFile(config.accessTokenFile)
    return authSessionFromToken(accessToken, config.tenantId)
  }
  return loginWithUI(config)
}

export function readAuthStateAccessToken(path: string): string {
  const state = JSON.parse(readFileSync(path, 'utf8')) as { origins?: Array<{ localStorage?: Array<{ name: string; value: string }> }> }
  for (const origin of state.origins ?? []) {
    const token = origin.localStorage?.find((entry) => ['access_token', 'governata_auth_token'].includes(entry.name))?.value
    if (token) return token
  }
  throw new Error('No access token found in Playwright storage state')
}
