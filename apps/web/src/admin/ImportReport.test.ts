import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import en from '../i18n/en.json' with { type: 'json' }

const ROOT = join(import.meta.dirname, '../../../..')

/** The kinds of problems that importers report, from their sources. */
function reportedKinds(): Set<string> {
  const folder = join(ROOT, 'packages/importers/src')
  const files = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'))
  const sources = files.map((file) => readFileSync(join(folder, file), 'utf8'))
  sources.push(readFileSync(join(ROOT, 'apps/server/src/imports/target.ts'), 'utf8'))
  const found = new Set<string>()
  for (const source of sources) {
    for (const match of source.matchAll(/\bproblem\(\s*'([a-z_]+)'/g)) found.add(match[1]!)
    // Objects with a text are problems; other objects with a kind are something else.
    for (const match of source.matchAll(/\bkind: '([a-z_]+)',(?:\s*(?:pageId|sourceUrl|dataSourceId)[^\n]*)*\s*text:/g))
      found.add(match[1]!)
  }
  return found
}

describe('the report of an import', () => {
  it('has a sentence for every kind of problem', () => {
    const kinds = reportedKinds()
    // A guard against a pattern that finds nothing any more.
    expect(kinds.size).toBeGreaterThan(40)
    const known = new Set(Object.keys(en.admin.importProblemKinds))
    expect([...kinds].filter((kind) => !known.has(kind))).toEqual([])
    expect([...known].filter((kind) => !kinds.has(kind))).toEqual([])
  })
})
