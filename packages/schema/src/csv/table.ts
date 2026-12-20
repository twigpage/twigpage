import { protectCell, unprotectCell } from './cells.ts'
import { CsvError } from './error.ts'

/** CSV as RFC 4180 describes it, with the extras spreadsheets need. */

/** The less a character belongs to names, the earlier it stands: that decides when two are used equally often. */
const SEPARATORS = ['\t', ';', ','] as const

/** The separator that the header uses most, apart from quoted names. */
function separatorOf(text: string): string {
  const counts = new Map<string, number>(SEPARATORS.map((separator) => [separator, 0]))
  let quoted = false
  for (const ch of text) {
    if (ch === '"') quoted = !quoted
    else if (quoted) continue
    else if (ch === '\n' || ch === '\r') break
    else if (counts.has(ch)) counts.set(ch, counts.get(ch)! + 1)
  }
  return SEPARATORS.reduce((best, separator) => (counts.get(separator)! > counts.get(best)! ? separator : best))
}

export interface CsvLimits {
  /** Without the header. */
  maxRows?: number
  maxColumns?: number
}

/** What one import takes. */
export const CSV_LIMITS = { maxRows: 10_000, maxColumns: 500 } as const satisfies CsvLimits

/**
 * Parses CSV text into rows of cells, without empty rows. The separator is `,`, `;` or a tab. Spaces around a cell do
 * not belong to it unless it is quoted, and the apostrophe that protects from formulas is taken away.
 */
export function parseCsv(
  input: string,
  { maxRows = Number.POSITIVE_INFINITY, maxColumns = Number.POSITIVE_INFINITY }: CsvLimits = {},
): string[][] {
  const text = input.replace(/^﻿/, '')
  const separator = separatorOf(text)
  const rows: string[][] = []
  let row: string[] = []
  /** Spreadsheets add empty rows at the end. They are no rows; a row that has a quoted cell is one. */
  let present = false
  let cell = ''
  /** Content of the quoted part of the cell, once it has ended. */
  let quotedPart: string | null = null
  let quoted = false
  const endCell = () => {
    const content = quotedPart === null ? cell.trim() : quotedPart + cell.trimEnd()
    if (content.trim() !== '' || quotedPart !== null) present = true
    row.push(unprotectCell(content))
    if (row.length > maxColumns) throw new CsvError('columns', `At most ${maxColumns} columns.`)
    cell = ''
    quotedPart = null
  }
  const endRow = () => {
    endCell()
    if (present) rows.push(row)
    if (rows.length > maxRows + 1) throw new CsvError('rows', `At most ${maxRows} rows per import.`)
    row = []
    present = false
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i++
        } else {
          quoted = false
          quotedPart = cell
          cell = ''
        }
      } else if (ch === '\r' && text[i + 1] === '\n') {
        // Line breaks inside a cell are stored as \n alone.
      } else cell += ch
      continue
    }
    if (ch === '"' && quotedPart === null && cell.trim() === '') {
      quoted = true
      cell = ''
    } else if (ch === separator) endCell()
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      endRow()
    } else cell += ch
  }
  if (quoted) throw new CsvError('unterminated', 'The CSV ends inside a quoted cell.')
  endRow()
  return rows
}

/** Quoted where the separator, a line break or an outer space would get lost. */
const quote = (cell: string): string => (/[",\r\n;\t]|^\s|\s$/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell)

const writeRow = (row: readonly (string | number | null)[]): string => {
  // Numbers are written as they are: nothing in them can be a formula.
  const cells = row.map((cell) => (typeof cell === 'string' ? quote(protectCell(cell)) : String(cell ?? '')))
  // An empty row would not be read as one.
  return cells.some((cell) => cell !== '') ? cells.join(',') : ['""', ...cells.slice(1)].join(',')
}

/** With a byte order mark, so that spreadsheets read umlauts as UTF-8. `parseCsv` gives back the same cells. */
export const toCsv = (rows: readonly (readonly (string | number | null)[])[]): string =>
  `﻿${rows.map(writeRow).join('\r\n')}\r\n`
