import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadManifest } from '../../src/lib/manifest.js'

const roots: string[] = []
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })))

describe('privacy demo manifest', () => {
  it('loads the versioned manifest and enforces globally unique keys', () => {
    const original = JSON.parse(readFileSync('manifests/privacy-demo-v1.json', 'utf8')) as Record<string, any>
    expect(loadManifest('manifests/privacy-demo-v1.json').id).toBe('privacy-demo-v1')
    original.dsars[0].key = original.systems[0].key
    const root = mkdtempSync(join(tmpdir(), 'privacy-manifest-'))
    roots.push(root)
    const path = join(root, 'manifest.json')
    writeFileSync(path, JSON.stringify(original))
    expect(() => loadManifest(path)).toThrow(/globally unique/)
  })

  it('requires a notice for every published RoPA', () => {
    const value = JSON.parse(readFileSync('manifests/privacy-demo-v1.json', 'utf8')) as Record<string, any>
    delete value.ropas.find((item: Record<string, unknown>) => item.target === 'published').noticeKey
    const root = mkdtempSync(join(tmpdir(), 'privacy-manifest-'))
    roots.push(root)
    const path = join(root, 'manifest.json')
    writeFileSync(path, JSON.stringify(value))
    expect(() => loadManifest(path)).toThrow(/requires noticeKey/)
  })

  it('rejects duplicate public-API identities even when internal keys differ', () => {
    const value = JSON.parse(readFileSync('manifests/privacy-demo-v1.json', 'utf8')) as Record<string, any>
    value.ropas[1].name = value.ropas[0].name.toUpperCase()
    const root = mkdtempSync(join(tmpdir(), 'privacy-manifest-'))
    roots.push(root)
    const path = join(root, 'manifest.json')
    writeFileSync(path, JSON.stringify(value))
    expect(() => loadManifest(path)).toThrow(/RoPA names must be unique/)
  })
})
