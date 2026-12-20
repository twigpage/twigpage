import { useTranslation } from 'react-i18next'

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 86_400_000],
  ['month', 30 * 86_400_000],
  ['week', 7 * 86_400_000],
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
]

/**
 * "3 minutes ago" in the current language. Under a minute says "just now". It is only for things that happened: when the
 * clock of the browser is slow, they seem to lie ahead, and then "just now" is closer to the truth than "in 51 minutes".
 */
export function relativeTime(
  value: string | number | Date,
  language: string,
  justNow: string,
  now = Date.now(),
): string {
  const diff = new Date(value).getTime() - now
  for (const [unit, ms] of UNITS) {
    if (-diff >= ms) {
      return new Intl.RelativeTimeFormat(language, { numeric: 'auto' }).format(Math.round(diff / ms), unit)
    }
  }
  return justNow
}

/** `withTime`: also the time of day; `'seconds'` to the second, for records where the order of events matters. */
export function formatDate(
  value: string | number | Date,
  language: string,
  withTime: boolean | 'seconds' = false,
): string {
  return new Intl.DateTimeFormat(language, {
    dateStyle: 'medium',
    ...(withTime ? { timeStyle: withTime === 'seconds' ? 'medium' : 'short' } : {}),
  }).format(new Date(value))
}

export function useTime() {
  const { i18n, t } = useTranslation()
  return {
    relative: (value: string | number | Date) => relativeTime(value, i18n.language, t('time.justNow')),
    date: (value: string | number | Date, withTime: boolean | 'seconds' = false) =>
      formatDate(value, i18n.language, withTime),
  }
}
