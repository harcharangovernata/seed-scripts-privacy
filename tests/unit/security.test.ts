import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { scanArtifacts, writeResultJson } from '../../src/lib/artifacts.js'
import { containsSecretMaterial, redactText } from '../../src/lib/redact.js'

const roots: string[] = []
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })))

describe('secret-safe artifacts', () => {
  it('redacts bearer, JWT, storage, and supplied literals', () => {
    const jwt = `eyJ${'a'.repeat(12)}.${'b'.repeat(12)}.${'c'.repeat(10)}`
    const redacted = redactText(`Authorization: Bearer ${jwt} password=hunter22`, ['hunter22'])
    expect(redacted).not.toContain(jwt)
    expect(redacted).not.toContain('hunter22')
    expect(containsSecretMaterial(redacted, ['hunter22'])).toEqual([])
  })

  it('allows reports but rejects auth directories and token-shaped content', () => {
    const root = mkdtempSync(join(tmpdir(), 'privacy-results-'))
    roots.push(root)
    writeResultJson(join(root, 'report.json'), { ok: true })
    expect(() => scanArtifacts(root)).not.toThrow()
    mkdirSync(join(root, '.auth'))
    writeFileSync(join(root, '.auth', 'state.json'), '{}')
    expect(() => scanArtifacts(root)).toThrow(/auth directory/)
    rmSync(join(root, '.auth'), { recursive: true })
    writeFileSync(join(root, 'unsafe.txt'), `eyJ${'a'.repeat(12)}.${'b'.repeat(12)}.${'c'.repeat(10)}`)
    expect(() => scanArtifacts(root)).toThrow(/JWT-like/)
  })

  it('checks supplied secrets in JSON values without false-positive key matches', () => {
    const root = mkdtempSync(join(tmpdir(), 'privacy-results-'))
    roots.push(root)
    writeFileSync(join(root, 'plan.json'), JSON.stringify({ description: 'safe-value' }))
    expect(() => scanArtifacts(root, ['description'])).not.toThrow()
    writeFileSync(join(root, 'plan.json'), JSON.stringify({ description: 'prefix-description-suffix' }))
    expect(() => scanArtifacts(root, ['description'])).toThrow(/supplied secret literal/)
  })

  it('allows Playwright Markdown diagnostics but still scans their contents', () => {
    const root = mkdtempSync(join(tmpdir(), 'privacy-results-'))
    roots.push(root)
    writeFileSync(join(root, 'error-context.md'), '# Safe Playwright diagnostic\n')
    expect(() => scanArtifacts(root, ['private-value'])).not.toThrow()
    writeFileSync(join(root, 'error-context.md'), 'Diagnostic contains private-value\n')
    expect(() => scanArtifacts(root, ['private-value'])).toThrow(/supplied secret literal/)
  })

  it('does not confuse a short low-entropy password with ordinary diagnostic text', () => {
    const root = mkdtempSync(join(tmpdir(), 'privacy-results-'))
    roots.push(root)
    writeFileSync(join(root, 'error-context.md'), 'The page rendered the expected plan.\n')
    expect(() => scanArtifacts(root, ['page'])).not.toThrow()
  })
})
