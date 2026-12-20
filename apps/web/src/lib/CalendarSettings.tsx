import { type CalendarAriaLabels, DatesProvider } from '@mantine/dates'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

/** Calendars in the language of the person. Weekends look like other days: red means danger everywhere else. */
export function CalendarSettings({ children }: { children: ReactNode }) {
  const { i18n } = useTranslation()
  return (
    <DatesProvider settings={{ locale: i18n.language, firstDayOfWeek: 1, weekendDays: [] }}>{children}</DatesProvider>
  )
}

/** Names of the buttons of a calendar that show only an arrow. */
export function useCalendarLabels(): CalendarAriaLabels {
  const { t } = useTranslation()
  return {
    previousMonth: t('databases.date.previousMonth'),
    nextMonth: t('databases.date.nextMonth'),
    previousYear: t('databases.date.previousYear'),
    nextYear: t('databases.date.nextYear'),
    previousDecade: t('databases.date.previousYears'),
    nextDecade: t('databases.date.nextYears'),
  }
}
