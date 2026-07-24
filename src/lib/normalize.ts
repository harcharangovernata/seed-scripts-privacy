import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { JsonObject, JsonValue } from './types.js'

export function stable(value: unknown): JsonValue {
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return value as JsonValue
  if (Array.isArray(value)) return value.map(stable)
  if (typeof value === 'object') {
    const input = value as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(input)
        .filter((key) => input[key] !== undefined)
        .sort()
        .map((key) => [key, stable(input[key])]),
    )
  }
  return String(value)
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(stable(value))
}

export function hashValue(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex')
}

export function hashFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export function project(value: unknown, expectedShape: JsonObject): JsonObject {
  const source = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const out: Record<string, unknown> = {}
  for (const [key, expected] of Object.entries(expectedShape)) {
    if (Array.isArray(expected) && Array.isArray(source[key]) && expected.length > 0 && expected.every((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))) {
      const itemShape = Object.assign({}, ...(expected as JsonObject[]))
      out[key] = (source[key] as unknown[]).map((entry) => project(entry, itemShape))
    } else if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
      out[key] = project(source[key], expected as JsonObject)
    } else {
      out[key] = source[key] === undefined ? undefined : stable(source[key])
    }
  }
  return out as JsonObject
}

export function deepMatches(value: unknown, match: JsonObject): boolean {
  return stableStringify(project(value, match)) === stableStringify(match)
}

export function assertExactlyOne<T>(values: T[], label: string): T {
  if (values.length !== 1) throw new Error(`${label}: expected exactly one match, found ${values.length}`)
  return values[0] as T
}

export function newPlanId(): string {
  return randomUUID()
}

export function resolveRefs<T>(value: T, refs: Record<string, string>): T {
  const replace = (input: unknown): unknown => {
    if (typeof input === 'string') {
      return input.replace(/\$\{ref:([^}]+)\}/g, (_all, ref: string) => {
        const resolved = refs[ref]
        if (!resolved) throw new Error(`Unresolved runtime reference: ${ref}`)
        return resolved
      })
    }
    if (Array.isArray(input)) return input.map(replace)
    if (input && typeof input === 'object') {
      return Object.fromEntries(Object.entries(input as Record<string, unknown>).map(([key, nested]) => [key, replace(nested)]))
    }
    return input
  }
  return replace(value) as T
}

export function getPath(value: unknown, dottedPath: string): unknown {
  return dottedPath.split('.').filter(Boolean).reduce<unknown>((current, key) => {
    if (!current || typeof current !== 'object') return undefined
    return (current as Record<string, unknown>)[key]
  }, value)
}
