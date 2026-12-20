import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import en from '../i18n/en.json' with { type: 'json' }
import { AUDIT_ACTIONS } from './AuditLog.tsx'

/** All actions the server writes: every `audit('…')` in its sources, plus the one written without a transaction. */
function recorded(folder: string): Set<string> {
  const found = new Set<string>()
  for (const file of readdirSync(folder, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts')) continue
    const source = readFileSync(join(folder, file), 'utf8')
    for (const [, args] of source.matchAll(/\.audit\(([^{]*)/g))
      for (const [, action] of args!.matchAll(/'([a-z_]+\.[a-z_]+)'/g)) found.add(action!)
    for (const [, action] of source.matchAll(/action: '([a-z_]+\.[a-z_]+)'/g)) found.add(action!)
  }
  return found
}

it('offers and explains every action the server records', () => {
  const shown = Object.values(AUDIT_ACTIONS).flat()
  expect([...recorded(join(import.meta.dirname, '../../../server/src'))].sort()).toEqual([...shown].sort())
  const texts = en.admin.auditActions as Record<string, Record<string, string>>
  for (const action of shown) {
    const [area, name] = action.split('.') as [string, string]
    expect(texts[area]?.[name], action).toBeTruthy()
  }
})
