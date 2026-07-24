import { chmodSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { containsSecretMaterial, redactText } from './redact.js'

const allowedExtensions = new Set(['.json', '.xml', '.html', '.md', '.png', '.txt'])

export function writePrivateJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  chmodSync(path, 0o600)
}

export function writeResultJson(path: string, value: unknown, secrets: string[] = []): void {
  mkdirSync(dirname(path), { recursive: true })
  const safe = redactText(`${JSON.stringify(value, null, 2)}\n`, secrets)
  const hits = containsSecretMaterial(safe, secrets)
  if (hits.length) throw new Error(`Refusing to write unsafe result ${path}: ${hits.join(', ')}`)
  writeFileSync(path, safe)
}

function filesUnder(root: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) out.push(...filesUnder(path))
    else if (entry.isFile()) out.push(path)
  }
  return out
}

function jsonValueContainsSecret(value: unknown, secret: string): boolean {
  if (typeof value === 'string') return value.includes(secret)
  if (Array.isArray(value)) return value.some((entry) => jsonValueContainsSecret(entry, secret))
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((entry) => jsonValueContainsSecret(entry, secret))
  }
  return false
}

function literalSecretsForFile(content: string, extension: string, secrets: string[]): string[] {
  if (extension !== '.json') return secrets
  try {
    const value = JSON.parse(content) as unknown
    return secrets.filter((secret) => secret && jsonValueContainsSecret(value, secret))
  } catch {
    return secrets
  }
}

export function scanArtifacts(rootInput: string, secrets: string[] = []): void {
  const root = resolve(rootInput)
  if (!statSync(root).isDirectory()) throw new Error(`Artifact root is not a directory: ${root}`)
  for (const file of filesUnder(root)) {
    const rel = relative(root, file)
    if (rel.split('/').includes('.auth')) throw new Error(`Secret auth directory leaked into artifacts: ${rel}`)
    const extension = extname(file).toLowerCase()
    if (!allowedExtensions.has(extension)) throw new Error(`Artifact extension is not allowlisted: ${rel}`)
    if (extension === '.png') continue
    const content = readFileSync(file, 'utf8')
    const hits = containsSecretMaterial(content, literalSecretsForFile(content, extension, secrets))
    if (hits.length) throw new Error(`Secret material in artifact ${rel}: ${hits.join(', ')}`)
  }
}
