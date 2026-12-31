import type { CreateProperty, SelectOption } from '@twigpage/schema/api'
import { CSV_LIMITS, decodeCsv, parseCsv, splitList } from '@twigpage/schema/csv'
import { parseBoolean, parseDate, parseNumber, parseUrl, validEmail, validPhone } from '@twigpage/schema/values'
import { newOptionId } from './values.ts'

export interface CsvFile {
  /** As they are in the file: the server decodes them itself. */
  bytes: Uint8Array<ArrayBuffer>
  rows: string[][]
}

/**
 * Reads a file the way the server will, so that its problems show before anything is created. Never as text from the
 * browser: that takes every file for UTF-8 and silently damages the letters of others.
 */
export async function readCsvFile(file: Blob): Promise<CsvFile> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  return { bytes, rows: parseCsv(decodeCsv(bytes).text, CSV_LIMITS) }
}

const OPTION_COLORS = ['blue', 'green', 'orange', 'purple', 'pink', 'yellow', 'red', 'brown', 'gray'] as const

/**
 * Guesses a property type for each column from its values, so an imported table is useful at once: numbers, dates,
 * checkboxes, links, addresses, and few repeating values as select. The title column is left out.
 */
export function inferProperties(rows: string[][]): { titleIndex: number; properties: CreateProperty[] } {
  const [header = [], ...data] = rows
  const found = header.findIndex((name) => name.trim().toLowerCase() === 'title')
  const titleIndex = found === -1 ? 0 : found
  const properties: CreateProperty[] = []
  const used = new Set<string>()
  header.forEach((raw, index) => {
    if (index === titleIndex) return
    const name = (raw.trim() || `Column ${index + 1}`).slice(0, 200)
    if (used.has(name.toLowerCase()) || name.toLowerCase() === 'title') return
    used.add(name.toLowerCase())
    const values = data.map((r) => (r[index] ?? '').trim()).filter(Boolean)
    properties.push({ name, ...guessType(values) } as CreateProperty)
  })
  return { titleIndex, properties }
}

/** Digits that are no number: phone numbers and codes such as `01067` would lose their sign, spaces and zeros. */
const isCode = (value: string): boolean => /^0\d|^\+\d[\d ()./-]{6,}$/.test(value)

export function guessType(values: string[]): Omit<CreateProperty, 'name'> {
  if (values.length === 0) return { type: 'text', config: {} }
  const all = (test: (v: string) => boolean) => values.every(test)
  if (all((v) => parseBoolean(v) !== null && !/^\d+$/.test(v) && v !== '-') || all((v) => /^(true|false)$/i.test(v)))
    return { type: 'checkbox', config: {} }
  const dates = values.map((v) => parseDate(v))
  if (dates.every(Boolean))
    return {
      type: 'date',
      config: { withTime: dates.some((d) => d?.hasTime), withEnd: dates.some((d) => d?.value.end) },
    }
  if (values.some(isCode)) {
    if (all((v) => validPhone(v) && /^[+0(]/.test(v))) return { type: 'phone', config: {} }
  } else if (all((v) => parseNumber(v) !== null)) return { type: 'number', config: { format: 'plain', decimals: null } }
  if (all((v) => validEmail(v))) return { type: 'email', config: {} }
  if (all((v) => /^(https?:\/\/|www\.)/i.test(v) && parseUrl(v) !== null)) return { type: 'url', config: {} }
  const lists = values.map(splitList)
  const distinct = [...new Set(values)]
  const distinctParts = [...new Set(lists.flat())]
  const short = distinctParts.every((v) => v.length <= 40)
  const multi = lists.some((names) => names.length > 1)
  if (short && values.length >= 4 && distinctParts.length <= Math.max(3, Math.min(20, values.length / 2))) {
    const options: SelectOption[] = (multi ? distinctParts : distinct).map((name, i) => ({
      id: newOptionId(),
      name,
      color: OPTION_COLORS[i % OPTION_COLORS.length]!,
    }))
    return multi ? { type: 'multi_select', config: { options } } : { type: 'select', config: { options } }
  }
  return { type: 'text', config: {} }
}
