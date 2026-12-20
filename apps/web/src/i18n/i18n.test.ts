import { describe, expect, it } from 'vitest'
import de from './de.json' with { type: 'json' }
import en from './en.json' with { type: 'json' }

/** Flattens nested translations to dotted keys. Plural suffixes count as their own keys. */
function flatten(value: unknown, prefix = ''): string[] {
  if (typeof value !== 'object' || value === null) return [prefix]
  return Object.entries(value).flatMap(([key, child]) => flatten(child, prefix ? `${prefix}.${key}` : key))
}

function interpolations(value: unknown, prefix = '', out = new Map<string, string[]>()): Map<string, string[]> {
  if (typeof value === 'string') out.set(prefix, [...value.matchAll(/{{\s*(\w+)\s*}}/g)].map((m) => m[1]!).sort())
  else if (typeof value === 'object' && value !== null)
    for (const [key, child] of Object.entries(value)) interpolations(child, prefix ? `${prefix}.${key}` : key, out)
  return out
}

describe('translations', () => {
  it('English and German have exactly the same keys', () => {
    const enKeys = new Set(flatten(en))
    const deKeys = new Set(flatten(de))
    expect(
      [...enKeys].filter((k) => !deKeys.has(k)),
      'missing in de.json',
    ).toEqual([])
    expect(
      [...deKeys].filter((k) => !enKeys.has(k)),
      'missing in en.json',
    ).toEqual([])
  })

  it('uses the same placeholders in both languages', () => {
    const enVars = interpolations(en)
    const deVars = interpolations(de)
    const different = [...enVars].filter(([key, vars]) => JSON.stringify(deVars.get(key)) !== JSON.stringify(vars))
    expect(different.map(([key]) => key)).toEqual([])
  })

  it('has no empty texts', () => {
    const empty = (value: unknown, prefix = ''): string[] =>
      typeof value === 'string'
        ? value.trim()
          ? []
          : [prefix]
        : Object.entries(value as object).flatMap(([k, v]) => empty(v, prefix ? `${prefix}.${k}` : k))
    expect([...empty(en), ...empty(de)]).toEqual([])
  })
})
