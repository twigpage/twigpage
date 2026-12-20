/** Dates of date mentions: `2030-01-31` or an ISO date-time. Formatting and the keywords people type in the menu. */

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

export const isoDate = (date: Date): string =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`

/** Parses without time zone shifts: a plain date is the local calendar day. */
export function parseMentionDate(value: string): Date | null {
  if (!value) return null
  if (DATE_ONLY.test(value)) {
    const [y, m, d] = value.split('-').map(Number) as [number, number, number]
    const date = new Date(y, m - 1, d)
    return date.getMonth() === m - 1 ? date : null
  }
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

export function formatMentionDate(value: string, locale: string): string {
  const date = parseMentionDate(value)
  if (!date) return value
  return DATE_ONLY.test(value)
    ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(date)
    : new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}

export function formatMentionRange(date: string, end: string, locale: string): string {
  return end
    ? `${formatMentionDate(date, locale)} – ${formatMentionDate(end, locale)}`
    : formatMentionDate(date, locale)
}

const addDays = (date: Date, days: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days)

const KEYWORDS: { words: string[]; days: number }[] = [
  { words: ['today', 'heute', 'now', 'jetzt'], days: 0 },
  { words: ['tomorrow', 'morgen'], days: 1 },
  { words: ['yesterday', 'gestern'], days: -1 },
  { words: ['next week', 'nächste woche', 'naechste woche'], days: 7 },
]

/**
 * Dates that fit what the person typed after `@`: keywords in both languages ("today", "morgen") and written dates
 * (`2030-01-31`, `31.01.2030`, `1/31/2030`). Returns ISO dates; an empty query offers today and tomorrow.
 */
export function suggestDates(query: string, today: Date = new Date()): string[] {
  const q = query.trim().toLowerCase()
  if (!q) return [isoDate(today), isoDate(addDays(today, 1))]
  const found: string[] = []
  for (const { words, days } of KEYWORDS)
    if (words.some((word) => word.startsWith(q))) found.push(isoDate(addDays(today, days)))
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(q)
  const german = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(q)
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(q)
  const parts = iso
    ? [iso[1], iso[2], iso[3]]
    : german
      ? [german[3], german[2], german[1]]
      : us
        ? [us[3], us[1], us[2]]
        : null
  if (parts) {
    const text = `${parts[0]}-${parts[1]!.padStart(2, '0')}-${parts[2]!.padStart(2, '0')}`
    if (parseMentionDate(text)) found.push(text)
  }
  return [...new Set(found)]
}
