import { setTimeout as delay } from 'node:timers/promises'
import { redactText } from './redact.js'
import type { ApiResponse, JsonObject } from './types.js'

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message)
  }
}

interface RequestOptions {
  body?: JsonObject
  idempotencyKey?: string
  timeoutMs?: number
  authenticated?: boolean
}

export class PrivacyApiClient {
  constructor(
    readonly baseUrl: URL,
    private readonly accessToken: string,
    readonly tenantId: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  url(path: string): URL {
    return new URL(path.replace(/^\/+/, ''), this.baseUrl)
  }

  async request<T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, options: RequestOptions = {}): Promise<ApiResponse<T>> {
    const rateLimitRetrySafe = method === 'GET' || Boolean(options.idempotencyKey)
    const attempts = rateLimitRetrySafe ? 6 : 1
    let lastError: unknown
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000)
      try {
        const requestUrl = this.url(path)
        const headers: Record<string, string> = { Accept: 'application/json' }
        if (options.authenticated !== false && requestUrl.origin === this.baseUrl.origin) {
          headers.Authorization = `Bearer ${this.accessToken}`
          headers['X-Tenant-ID'] = this.tenantId
        }
        if (options.body) headers['Content-Type'] = 'application/json'
        if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey
        const init: RequestInit = {
          method,
          headers,
          signal: controller.signal,
        }
        if (options.body) init.body = JSON.stringify(options.body)
        const response = await this.fetchImpl(requestUrl, init)
        const text = await response.text()
        let body: unknown = null
        if (text) {
          try {
            body = JSON.parse(text)
          } catch {
            body = text
          }
        }
        if (response.ok) return { status: response.status, headers: response.headers, body: body as T }
        const rateLimited = response.status === 429 && rateLimitRetrySafe
        const retriable = rateLimited || (method === 'GET' && response.status >= 500)
        if (retriable && attempt < attempts) {
          const retryAfterHeader = response.headers.get('retry-after')
          const retryAfterSeconds = retryAfterHeader === null ? Number.NaN : Number.parseInt(retryAfterHeader, 10)
          const fallbackMs = rateLimited ? attempt * 1_000 : attempt * 250
          const waitMs = Number.isFinite(retryAfterSeconds) ? retryAfterSeconds * 1_000 : fallbackMs
          await delay(Math.min(Math.max(waitMs, 0), 5_000))
          continue
        }
        throw new ApiError(`HTTP ${response.status} ${method} ${requestUrl.pathname}: ${redactText(text).slice(0, 500)}`, response.status, body)
      } catch (error) {
        lastError = error
        if (error instanceof ApiError || attempt >= attempts || method !== 'GET') throw error
        await delay(attempt * 250)
      } finally {
        clearTimeout(timeout)
      }
    }
    throw lastError instanceof Error ? lastError : new Error('API request failed')
  }

  get<T = unknown>(path: string, authenticated = true): Promise<ApiResponse<T>> {
    return this.request<T>('GET', path, { authenticated })
  }

  post<T = unknown>(path: string, body?: JsonObject, idempotencyKey?: string): Promise<ApiResponse<T>> {
    return this.request<T>('POST', path, { ...(body ? { body } : {}), ...(idempotencyKey ? { idempotencyKey } : {}) })
  }

  put<T = unknown>(path: string, body: JsonObject, idempotencyKey?: string): Promise<ApiResponse<T>> {
    return this.request<T>('PUT', path, { body, ...(idempotencyKey ? { idempotencyKey } : {}) })
  }

  delete<T = unknown>(path: string): Promise<ApiResponse<T>> {
    return this.request<T>('DELETE', path)
  }

  async getAll(path: string, collection: string, limit = 100): Promise<unknown[]> {
    const all: unknown[] = []
    let offset = 0
    for (;;) {
      const separator = path.includes('?') ? '&' : '?'
      const response = await this.get(`${path}${separator}limit=${limit}&offset=${offset}`)
      const payload = unwrapData(response.body)
      const page = readCollection(payload, collection)
      all.push(...page)
      const total = numberValue((payload as Record<string, unknown>).total, all.length)
      offset += page.length
      if (page.length === 0 || offset >= total) return all
    }
  }
}

export function unwrapData(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object') return {}
  const root = value as Record<string, unknown>
  return root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : root
}

export function readCollection(value: unknown, key: string): unknown[] {
  const data = unwrapData(value)
  const collection = data[key]
  if (!Array.isArray(collection)) throw new Error(`Expected array at data.${key}`)
  return collection
}

export function readResource(value: unknown, key: string): Record<string, unknown> {
  const data = unwrapData(value)
  const resource = data[key]
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)) throw new Error(`Expected object at data.${key}`)
  return resource as Record<string, unknown>
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}
