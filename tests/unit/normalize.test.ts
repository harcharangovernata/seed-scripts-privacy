import { describe, expect, it } from 'vitest'
import { assertExactlyOne, deepMatches, hashValue, project, resolveRefs, stableStringify } from '../../src/lib/normalize.js'

describe('desired-state normalization', () => {
  it('orders object keys and projects only managed fields', () => {
    expect(stableStringify({ b: 2, a: 1 })).toBe('{"a":1,"b":2}')
    expect(project({ id: '1', name: 'Demo', ignored: true }, { id: '', name: '' })).toEqual({ id: '1', name: 'Demo' })
    expect(hashValue({ b: 2, a: 1 })).toBe(hashValue({ a: 1, b: 2 }))
  })

  it('matches nested identities and resolves runtime references', () => {
    const finding = { category: 'PII.Email', field: { name: 'email', dataset: { name: 'customers' } } }
    expect(deepMatches(finding, { field: { dataset: { name: 'customers' } } })).toBe(true)
    expect(resolveRefs({ path: '/systems/${ref:system.crm}', id: '${ref:system.crm}' }, { 'system.crm': 'abc' })).toEqual({ path: '/systems/abc', id: 'abc' })
    expect(() => resolveRefs('${ref:missing}', {})).toThrow(/Unresolved runtime reference/)
  })

  it('projects managed fields inside object arrays while ignoring server metadata', () => {
    const expected = {
      recipient_list: [
        { name: 'Customer Operations', scope: 'in_kingdom', country: 'SA' },
        { name: 'Processor', scope: 'cross_border' },
      ],
    }
    const actual = {
      recipient_list: [
        { id: 'recipient-1', tenant_id: 'tenant-1', name: 'Customer Operations', scope: 'in_kingdom', country: 'SA' },
        { id: 'recipient-2', tenant_id: 'tenant-1', name: 'Processor', scope: 'cross_border' },
      ],
    }
    expect(project(actual, expected)).toEqual(expected)
    expect(deepMatches({ field: {} }, { field: { name: 'email' } })).toBe(false)
  })

  it('rejects zero and duplicate exact matches', () => {
    expect(assertExactlyOne(['only'], 'item')).toBe('only')
    expect(() => assertExactlyOne([], 'item')).toThrow(/found 0/)
    expect(() => assertExactlyOne(['a', 'b'], 'item')).toThrow(/found 2/)
  })
})
