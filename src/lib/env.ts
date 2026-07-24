import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { RuntimeConfig } from './types.js'

function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required`)
  return value
}

function optionalPath(name: string): string | undefined {
  const value = process.env[name]?.trim()
  if (!value) return undefined
  const path = resolve(value)
  if (!existsSync(path)) throw new Error(`${name} does not exist: ${path}`)
  return path
}

function ensureSafeURL(url: URL, allowHttpLocalhost: boolean): void {
  if (url.protocol === 'https:') return
  const local = ['localhost', '127.0.0.1', '::1'].includes(url.hostname)
  if (url.protocol === 'http:' && local && allowHttpLocalhost) return
  throw new Error(`Refusing insecure remote URL: ${url.origin}`)
}

export function loadRuntimeConfig(command: RuntimeConfig['command']): RuntimeConfig {
  const allowHttpLocalhost = process.env.DEMO_ALLOW_HTTP_LOCALHOST === '1'
  const allowCrossOriginApi = process.env.DEMO_ALLOW_CROSS_ORIGIN_API === '1'
  const allowUnmanagedRecords = process.env.DEMO_ALLOW_UNMANAGED_RECORDS === '1'
  const confirmSettingsValidateReadOnly = process.env.DEMO_CONFIRM_SETTINGS_VALIDATE_READ_ONLY === '1'
  const webUrl = new URL(required('DEMO_WEB_URL'))
  ensureSafeURL(webUrl, allowHttpLocalhost)
  const apiUrl = new URL(process.env.DEMO_API_URL?.trim() || '/api/v1/privacy/', webUrl)
  const healthUrl = new URL(process.env.DEMO_HEALTH_URL?.trim() || 'health', apiUrl)
  ensureSafeURL(apiUrl, allowHttpLocalhost)
  ensureSafeURL(healthUrl, allowHttpLocalhost)
  if (!allowCrossOriginApi && apiUrl.origin !== webUrl.origin) {
    throw new Error('DEMO_API_URL must share DEMO_WEB_URL origin unless DEMO_ALLOW_CROSS_ORIGIN_API=1 is explicitly set')
  }
  if (!allowCrossOriginApi && healthUrl.origin !== apiUrl.origin) {
    throw new Error('DEMO_HEALTH_URL must share DEMO_API_URL origin unless DEMO_ALLOW_CROSS_ORIGIN_API=1 is explicitly set')
  }

  const authStatePath = resolve(required('PRIVACY_DEMO_AUTH_STATE'))
  const resultsDir = resolve(process.env.PRIVACY_DEMO_RESULTS_DIR?.trim() || 'test-results/privacy-demo')
  const manifestPath = resolve(process.env.PRIVACY_DEMO_MANIFEST?.trim() || 'manifests/privacy-demo-v1.json')
  if (!existsSync(manifestPath)) throw new Error(`Manifest not found: ${manifestPath}`)

  const passwordFile = optionalPath('DEMO_PASSWORD_FILE')
  const accessTokenFile = optionalPath('DEMO_ACCESS_TOKEN_FILE')
  if (!accessTokenFile && (!process.env.DEMO_USER?.trim() || !passwordFile)) {
    throw new Error('Set DEMO_USER and DEMO_PASSWORD_FILE; DEMO_ACCESS_TOKEN_FILE is allowed only for controlled non-UI local runs')
  }
  if (passwordFile) {
    const mode = readFileSync(passwordFile, 'utf8').trim()
    if (!mode) throw new Error('DEMO_PASSWORD_FILE is empty')
  }
  if (accessTokenFile && !['localhost', '127.0.0.1', '::1'].includes(apiUrl.hostname)) {
    throw new Error('DEMO_ACCESS_TOKEN_FILE is restricted to controlled localhost runs; remote plan/apply must use real UI login')
  }

  const planTtlMinutes = Number.parseInt(process.env.DEMO_PLAN_TTL_MINUTES || '15', 10)
  if (!Number.isInteger(planTtlMinutes) || planTtlMinutes < 1 || planTtlMinutes > 60) {
    throw new Error('DEMO_PLAN_TTL_MINUTES must be an integer from 1 to 60')
  }

  const config: RuntimeConfig = {
    command,
    webUrl,
    apiUrl,
    healthUrl,
    authStatePath,
    manifestPath,
    resultsDir,
    planTtlMinutes,
    allowHttpLocalhost,
    allowCrossOriginApi,
    allowUnmanagedRecords,
    confirmSettingsValidateReadOnly,
  }
  const tenantId = process.env.DEMO_TENANT_ID?.trim()
  const serviceCatalogueId = process.env.DEMO_SERVICE_CATALOGUE_ID?.trim()
  const user = process.env.DEMO_USER?.trim()
  const resetContractPath = optionalPath('DEMO_RESET_CONTRACT')
  const writerReservationPath = optionalPath('DEMO_WRITER_RESERVATION')
  const deploymentVersionOverride = process.env.DEMO_DEPLOYMENT_VERSION?.trim()
  if (tenantId) config.tenantId = tenantId
  if (serviceCatalogueId) config.serviceCatalogueId = serviceCatalogueId
  if (user) config.user = user
  if (passwordFile) config.passwordFile = passwordFile
  if (accessTokenFile) config.accessTokenFile = accessTokenFile
  if (resetContractPath) config.resetContractPath = resetContractPath
  if (writerReservationPath) config.writerReservationPath = writerReservationPath
  if (deploymentVersionOverride) config.deploymentVersionOverride = deploymentVersionOverride
  return config
}

export function readSecretFile(path: string): string {
  const value = readFileSync(path, 'utf8').trim()
  if (!value) throw new Error(`Secret file is empty: ${path}`)
  return value
}
