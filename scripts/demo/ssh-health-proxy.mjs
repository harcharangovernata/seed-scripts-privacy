#!/usr/bin/env node

import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'

function required(name) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required`)
  return value
}

function canonicalToken(value, name) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    throw new Error(`${name} contains unsupported characters`)
  }
  return value
}

const sshTarget = required('DEMO_SSH_TARGET')
if (!/^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9.-]*$/.test(sshTarget)) {
  throw new Error('DEMO_SSH_TARGET must be [user@]host')
}
const identityFile = resolve(required('DEMO_SSH_IDENTITY_FILE'))
const relayContainer = canonicalToken(process.env.DEMO_SSH_RELAY_CONTAINER?.trim() || 'governata-api-server', 'DEMO_SSH_RELAY_CONTAINER')
const healthUpstream = process.env.DEMO_SSH_HEALTH_UPSTREAM?.trim() || 'http://governata_modules_privacy_1:8080/health'
if (!/^http:\/\/[A-Za-z0-9][A-Za-z0-9._-]*(?::[0-9]+)?(?:\/[A-Za-z0-9._~/-]*)?$/.test(healthUpstream)) {
  throw new Error('DEMO_SSH_HEALTH_UPSTREAM must be a simple internal HTTP URL without query or fragment')
}
const port = Number.parseInt(process.env.DEMO_SSH_HEALTH_PROXY_PORT || '15174', 10)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('DEMO_SSH_HEALTH_PROXY_PORT must be from 1024 to 65535')

const sshArgs = [
  '-i', identityFile,
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=15',
  sshTarget,
  'podman', 'exec', relayContainer,
  '/usr/bin/curl', '-fsS', '--max-time', '10', healthUpstream,
]

const server = createServer((request, response) => {
  if (request.method !== 'GET' || request.url !== '/health') {
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: 'not found' }))
    return
  }

  const child = spawn('ssh', sshArgs, { stdio: ['ignore', 'pipe', 'pipe'] })
  const stdout = []
  const stderr = []
  let size = 0
  child.stdout.on('data', (chunk) => {
    size += chunk.length
    if (size <= 65_536) stdout.push(chunk)
  })
  child.stderr.on('data', (chunk) => {
    if (Buffer.concat(stderr).length < 4_096) stderr.push(chunk)
  })
  child.on('error', () => {
    if (!response.headersSent) {
      response.writeHead(502, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'SSH health probe could not start' }))
    }
  })
  child.on('close', (code) => {
    if (response.writableEnded) return
    if (code !== 0 || size > 65_536) {
      response.writeHead(502, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        error: 'SSH health probe failed',
        detail: Buffer.concat(stderr).toString('utf8').trim().slice(0, 500),
      }))
      return
    }
    try {
      const body = Buffer.concat(stdout).toString('utf8')
      JSON.parse(body)
      response.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      })
      response.end(body)
    } catch {
      response.writeHead(502, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'SSH health probe returned invalid JSON' }))
    }
  })
})

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`privacy-demo: SSH health proxy ready at http://127.0.0.1:${port}/health\n`)
})

function shutdown() {
  server.close(() => process.exit(0))
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
