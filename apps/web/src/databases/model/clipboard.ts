/**
 * Cells as tab-separated text, the format spreadsheets put on the clipboard. Cells with tabs, line breaks or quotes are
 * quoted like spreadsheets do, so multi-line texts survive a round trip.
 */
export function toTsv(rows: readonly (readonly string[])[]): string {
  return rows.map((row) => row.map(quoteCell).join('\t')).join('\n')
}

const quoteCell = (cell: string) => (/[\t\n\r"]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell)

/**
 * Reads clipboard text into rows of cells. Tab-separated text is the normal case; a single column of lines is a column
 * of cells. A trailing line break (spreadsheets add one) does not make an empty row.
 */
export function parseTsv(text: string): string[][] {
  const input = text.replace(/\r\n?/g, '\n')
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let i = 0
  let quoted = false
  let atCellStart = true
  while (i < input.length) {
    const ch = input[i]!
    if (quoted) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"'
          i += 2
          continue
        }
        quoted = false
        i++
        continue
      }
      cell += ch
      i++
      continue
    }
    if (ch === '"' && atCellStart) {
      quoted = true
      atCellStart = false
      i++
      continue
    }
    if (ch === '\t') {
      row.push(cell)
      cell = ''
      atCellStart = true
      i++
      continue
    }
    if (ch === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      atCellStart = true
      i++
      continue
    }
    cell += ch
    atCellStart = false
    i++
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

/**
 * Where a pasted block lands: a single value fills the whole selection (like spreadsheets do), a block is pasted
 * from the top-left cell of the selection.
 */
export function pasteTargets(
  data: string[][],
  selection: { top: number; left: number; bottom: number; right: number },
  limits: { rows: number; columns: number },
): { row: number; column: number; text: string }[] {
  const out: { row: number; column: number; text: string }[] = []
  if (data.length === 0) return out
  const single = data.length === 1 && data[0]!.length === 1
  if (single) {
    for (let r = selection.top; r <= selection.bottom; r++)
      for (let c = selection.left; c <= selection.right; c++) out.push({ row: r, column: c, text: data[0]![0]! })
    return out
  }
  data.forEach((cells, dr) => {
    const row = selection.top + dr
    if (row >= limits.rows) return
    cells.forEach((text, dc) => {
      const column = selection.left + dc
      if (column < limits.columns) out.push({ row, column, text })
    })
  })
  return out
}
