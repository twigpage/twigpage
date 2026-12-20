import { ActionIcon, Button, Group, Popover, Select, Stack, Text } from '@mantine/core'
import { useMediaQuery } from '@mantine/hooks'
import type { Database, Filter, Property, View } from '@twigpage/schema/api'
import { CalendarCog } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { PHONE_QUERY } from '../../shell/Layout.tsx'
import { useViewActions } from '../actions.ts'
import { useDb } from '../context.tsx'
import type { Day } from '../model/dates.ts'

/** Date properties a calendar or timeline can use, including the computed times. */
export const dateProps = (database: Database): Property[] =>
  database.properties.filter((p) => p.type === 'date' || p.type === 'created_time' || p.type === 'edited_time')

export function timeFields(database: Database, view: View): { start: Property | null; end: Property | null } {
  const props = dateProps(database)
  const start =
    props.find((p) => p.id === view.config.dateField) ?? props.find((p) => p.type === 'date') ?? props[0] ?? null
  const end = props.find((p) => p.id === view.config.endDateField) ?? null
  return { start, end: end && end.id !== start?.id ? end : null }
}

/**
 * Only rows that can show between `from` and `to`: they begin before its end, and they end in it or later. The end is
 * the second property if it is filled in, otherwise the end of the date itself.
 */
export function rangeFilter(start: Property, end: Property | null, from: Day, to: Day): Filter {
  const endsLater: Filter = { kind: 'condition', field: start.id, operator: 'ends_on_or_after', value: from }
  return {
    kind: 'and',
    items: [
      { kind: 'condition', field: start.id, operator: 'on_or_before', value: to },
      end
        ? { kind: 'or', items: [endsLater, { kind: 'condition', field: end.id, operator: 'on_or_after', value: from }] }
        : endsLater,
    ],
  }
}

/** Choosing the start and end properties of a calendar or timeline. */
export function TimeSettings({ view }: { view: View }) {
  const { t } = useTranslation()
  const { database, canEdit } = useDb()
  const { patchView } = useViewActions(database.id)
  const props = dateProps(database)
  const { start, end } = timeFields(database, view)
  const isPhone = useMediaQuery(PHONE_QUERY)
  const label = start?.name ?? t('databases.calendar.noDate')
  return (
    <Popover position="bottom-end" shadow="md" withinPortal zIndex={410} trapFocus returnFocus>
      <Popover.Target>
        {isPhone ? (
          <ActionIcon variant="subtle" color="gray" aria-label={label} data-testid="time-settings">
            <CalendarCog size={16} />
          </ActionIcon>
        ) : (
          <Button
            size="compact-sm"
            variant="subtle"
            color="gray"
            leftSection={<CalendarCog size={15} />}
            data-testid="time-settings"
          >
            {label}
          </Button>
        )}
      </Popover.Target>
      <Popover.Dropdown p="sm" w={280}>
        <Stack gap="sm">
          <Select
            size="xs"
            label={t('databases.calendar.dateField')}
            data={props.map((p) => ({ value: p.id, label: p.name }))}
            value={start?.id ?? null}
            disabled={!canEdit}
            allowDeselect={false}
            onChange={(v) => v && void patchView(view.id, { config: { dateField: v } })}
            comboboxProps={{ withinPortal: true, zIndex: 420 }}
          />
          <Select
            size="xs"
            label={t('databases.calendar.endField')}
            placeholder={t('databases.calendar.sameField')}
            data={props.filter((p) => p.id !== start?.id).map((p) => ({ value: p.id, label: p.name }))}
            value={end?.id ?? null}
            disabled={!canEdit}
            clearable
            onChange={(v) => void patchView(view.id, { config: { endDateField: v } })}
            comboboxProps={{ withinPortal: true, zIndex: 420 }}
          />
          <Text fz="xs" c="dimmed">
            {t('databases.calendar.settingsHelp')}
          </Text>
        </Stack>
      </Popover.Dropdown>
    </Popover>
  )
}

export function NoDateProperty() {
  const { t } = useTranslation()
  return (
    <Group justify="center" py={60} className="tp-view-empty">
      <Text c="dimmed" fz="sm">
        {t('databases.calendar.needsDate')}
      </Text>
    </Group>
  )
}
