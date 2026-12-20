import type { PropertyDefinition, QueryResult, RollupValue } from '@twigpage/schema/api'
import { CSV_LIMITS, CsvError, joinList, parseCsv } from '@twigpage/schema/csv'
import { badRequest } from '../core/errors.ts'

/** A file that cannot be read is the fault of the request. The web app finds the kind of problem in the details. */
export function readCsv<T>(read: () => T): T {
  try {
    return read()
  } catch (error) {
    if (error instanceof CsvError) throw badRequest(error.message, { csv: error.problem })
    throw error
  }
}

export const parseImport = (text: string): string[][] => readCsv(() => parseCsv(text, CSV_LIMITS))

type Refs = Pick<QueryResult, 'pages' | 'users' | 'files'>

/** A value as text for the export; numbers stay numbers. */
export function exportValue(value: unknown, def: PropertyDefinition, refs: Refs): string | number | null {
  if (value === null || value === undefined) return null
  const join = (ids: unknown, name: (id: string) => string | undefined) =>
    Array.isArray(ids) ? joinList(ids.map((id) => name(String(id)) ?? String(id))) : null
  const options = 'options' in def.config ? (def.config.options as { id: string; name: string }[]) : []
  const option = (id: string) => options.find((o) => o.id === id)?.name
  switch (def.type) {
    case 'number':
      return typeof value === 'number' ? value : null
    case 'unique_id':
      return typeof value === 'number' ? (def.config.prefix ? `${def.config.prefix}${value}` : value) : null
    case 'select':
    case 'status':
      return option(String(value)) ?? null
    case 'multi_select':
      return join(value, option)
    case 'date': {
      const date = value as { start: string; end: string | null }
      return date.end ? `${date.start} → ${date.end}` : date.start
    }
    case 'person':
      return join(value, (id) => refs.users[id]?.name)
    case 'created_by':
    case 'edited_by':
      return refs.users[String(value)]?.name ?? String(value)
    case 'checkbox':
      return value === true ? 'Yes' : 'No'
    case 'files':
      return join(value, (id) => refs.files[id]?.name)
    case 'relation':
      return join(value, (id) => refs.pages[id]?.title)
    case 'rollup': {
      const rollup = value as RollupValue
      if (rollup.kind === 'number') return rollup.value
      if (rollup.kind === 'date') return rollup.value?.start ?? null
      return rollup.values
        .map((v) => (Array.isArray(v) ? v.join(', ') : typeof v === 'object' && v ? v.start : String(v)))
        .join(', ')
    }
    default:
      return String(value)
  }
}
