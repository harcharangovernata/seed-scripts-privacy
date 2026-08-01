import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { ApiError, PrivacyApiClient } from '../../src/lib/api.js'

const servers: ReturnType<typeof createServer>[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

async function client(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<PrivacyApiClient> {
  const server = createServer(handler)
  servers.push(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing test address')
  return new PrivacyApiClient(new URL(`http://127.0.0.1:${address.port}/api/v1/privacy/`), 'token', 'tenant')
}

function send(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'content-type': 'application/json', ...headers })
  response.end(JSON.stringify(body))
}

describe('Privacy API client', () => {
  it('traverses records beyond page one and preserves tenant auth', async () => {
    const seen: string[] = []
    const api = await client((request, response) => {
      seen.push(`${request.headers.authorization}|${request.headers['x-tenant-id']}`)
      const offset = Number(new URL(request.url ?? '/', 'http://test').searchParams.get('offset'))
      const list = offset === 0 ? [{ id: '1' }, { id: '2' }] : [{ id: '3' }]
      send(response, 200, { data: { list, total: 3 } })
    })
    expect(await api.getAll('inventory/systems', 'list', 2)).toHaveLength(3)
    expect(new Set(seen)).toEqual(new Set(['Bearer token|tenant']))
  })

  it('never forwards deployment credentials to a cross-origin health endpoint', async () => {
    let authorization: string | undefined
    let tenant: string | undefined
    const healthServer = createServer((request, response) => {
      authorization = request.headers.authorization
      tenant = request.headers['x-tenant-id'] as string | undefined
      send(response, 200, { status: 'healthy', module: 'privacy', version: '1.2.3' })
    })
    servers.push(healthServer)
    healthServer.listen(0, '127.0.0.1')
    await once(healthServer, 'listening')
    const address = healthServer.address()
    if (!address || typeof address === 'string') throw new Error('missing health address')

    const api = await client((_request, response) => send(response, 200, { data: {} }))
    await api.get(`http://127.0.0.1:${address.port}/health`)

    expect(authorization).toBeUndefined()
    expect(tenant).toBeUndefined()
  })

  it('retries GET on 429/5xx but never retries POST', async () => {
    let gets = 0
    let posts = 0
    const api = await client((request, response) => {
      if (request.method === 'GET') {
        gets += 1
        if (gets < 3) return send(response, gets === 1 ? 429 : 503, { error: 'retry' }, { 'retry-after': '0' })
        return send(response, 200, { data: { ok: true } })
      }
      posts += 1
      return send(response, 503, { error: 'do not retry' })
    })
    await expect(api.get('health')).resolves.toMatchObject({ status: 200 })
    expect(gets).toBe(3)
    await expect(api.post('inventory/systems', { name: 'Demo' })).rejects.toBeInstanceOf(ApiError)
    expect(posts).toBe(1)
  })

  it('retries a rate-limited write only when it carries an idempotency key', async () => {
    let calls = 0
    const seenKeys: Array<string | undefined> = []
    const api = await client((request, response) => {
      calls += 1
      seenKeys.push(request.headers['idempotency-key'] as string | undefined)
      if (calls === 1) return send(response, 429, { error: 'rate limited' }, { 'retry-after': '0' })
      return send(response, 201, { data: { resource: { id: 'created-1' } } })
    })

    await expect(api.post('inventory/systems', { name: 'Demo' }, 'plan_action')).resolves.toMatchObject({ status: 201 })
    expect(calls).toBe(2)
    expect(seenKeys).toEqual(['plan_action', 'plan_action'])
  })

  it.each([401, 403, 409])('surfaces HTTP %s without a write retry', async (status) => {
    let calls = 0
    const api = await client((_request, response) => {
      calls += 1
      send(response, status, { error: 'denied' })
    })
    await expect(api.post('ropa', { name: 'Demo' })).rejects.toMatchObject({ status })
    expect(calls).toBe(1)
  })

  it('sends authenticated DELETE requests without retrying them', async () => {
    let calls = 0
    const api = await client((request, response) => {
      calls += 1
      expect(request.method).toBe('DELETE')
      expect(request.headers.authorization).toBe('Bearer token')
      expect(request.headers['x-tenant-id']).toBe('tenant')
      response.writeHead(204)
      response.end()
    })
    await expect(api.delete('policies/policy-1?service_catalog_id=catalogue-1&expected_version=2')).resolves.toMatchObject({ status: 204 })
    expect(calls).toBe(1)
  })
})
