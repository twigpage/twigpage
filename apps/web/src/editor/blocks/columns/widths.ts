/** Columns share the row by their `width` values (flex-grow). These helpers keep the maths in one testable place. */

/** No column may become narrower than this share of the row. */
export const MIN_SHARE = 0.1

export const normaliseWidth = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 1

/**
 * Moves the border between column `index` and `index + 1` by `deltaPx`. Only these two columns change; their sum stays
 * the same, so the other columns keep their size. Results are rounded to keep the stored values short.
 */
export function resizePair(widths: readonly number[], index: number, deltaPx: number, rowPx: number): number[] {
  const next = widths.map(normaliseWidth)
  if (index < 0 || index >= next.length - 1 || rowPx <= 0) return next
  const total = next.reduce((sum, value) => sum + value, 0)
  const pair = next[index]! + next[index + 1]!
  const min = total * MIN_SHARE
  const delta = (deltaPx / rowPx) * total
  const left = Math.min(pair - min, Math.max(min, next[index]! + delta))
  next[index] = round(left)
  next[index + 1] = round(pair - left)
  return next
}

const round = (value: number) => Math.round(value * 1000) / 1000

/** Shares in percent for display and for screen readers. */
export function shares(widths: readonly number[]): number[] {
  const values = widths.map(normaliseWidth)
  const total = values.reduce((sum, value) => sum + value, 0)
  return values.map((value) => Math.round((value / total) * 100))
}
