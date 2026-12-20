import {
  DndContext,
  type DragEndEvent,
  PointerSensor,
  TouchSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from '@dnd-kit/core'
import { ActionIcon, Button, Group, Popover, SegmentedControl, Stack, Text, UnstyledButton } from '@mantine/core'
import { useQueryClient } from '@tanstack/react-query'
import { READ_ONLY_TYPES, type Row } from '@twigpage/schema/api'
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useDb, useView } from '../context.tsx'
import { changeRow, createRow, loadMore, type RowSpec } from '../data.ts'
import {
  addDays,
  addMonths,
  type Day,
  diffDays,
  layoutWeek,
  monthGrid,
  type Span,
  spanChange,
  spanOf,
  startOfMonth,
  startOfWeek,
  toDate,
  today,
} from '../model/dates.ts'
import { valuesForNewRow } from '../model/filters.ts'
import { asDate, type CellValue, mergeChanges } from '../model/values.ts'
import { useOpenNew } from '../open-new.ts'
import { useRowSets } from './groups.tsx'
import { NoDateProperty, rangeFilter, TimeSettings, timeFields } from './time.tsx'

const MAX_LANES = 3

interface Entry {
  row: Row
  span: Span
  /** Start time, for entries with one. */
  time: string | null
}

/** The days move when somebody else adds an entry during a drag, so their places are looked up again and again. */
const MEASURED_AGAIN = { droppable: { frequency: 200 } }

export function CalendarView() {
  const { t, i18n } = useTranslation()
  const client = useQueryClient()
  const { database, canEdit, openRow, spaceId, me } = useDb()
  const openNew = useOpenNew()
  const { view, spec, draft } = useView()
  const { start: startProp, end: endProp } = timeFields(database, view)
  const [mode, setMode] = useState<'month' | 'week'>(view.config.zoom === 'week' ? 'week' : 'month')
  const [anchor, setAnchor] = useState<Day>(today())
  const weeks = useMemo(
    () =>
      mode === 'month' ? monthGrid(anchor) : [Array.from({ length: 7 }, (_, i) => addDays(startOfWeek(anchor), i))],
    [mode, anchor],
  )
  const from = weeks[0]![0]!
  const to = weeks[weeks.length - 1]![6]!
  const rangeSpec: RowSpec | null = startProp
    ? { ...spec, extraFilter: rangeFilter(startProp, endProp, from, to) }
    : null
  const [result] = useRowSets(database.id, rangeSpec ? [rangeSpec] : [], 500)
  const set = result?.data
  // A month rarely has more than a few hundred entries; all of them are loaded.
  useEffect(() => {
    if (set && rangeSpec && set.rows.length < set.total) void loadMore(client, database.id, rangeSpec, set.total)
  }, [set, rangeSpec, client, database.id])
  const entries: Entry[] = useMemo(() => {
    if (!set || !startProp) return []
    return set.rows.flatMap((row) => {
      const span = spanOf(row.properties as Record<string, CellValue>, startProp.id, endProp?.id ?? null)
      const start = asDate(row.properties[startProp.id] as CellValue)?.start ?? null
      const time = start && start.length > 10 ? start : null
      return span && span.end >= from && span.start <= to ? [{ row, span, time }] : []
    })
  }, [set, startProp, endProp, from, to])
  const order = entries.map((e) => e.row.id)
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
  )
  const writable =
    canEdit &&
    startProp !== null &&
    !READ_ONLY_TYPES.includes(startProp.type) &&
    (!endProp || !READ_ONLY_TYPES.includes(endProp.type))

  if (!startProp) return <NoDateProperty />

  const move = (entry: Entry, day: Day) => {
    const length = diffDays(entry.span.start, entry.span.end)
    if (day === entry.span.start) return
    const values = spanChange(entry.row.properties as Record<string, CellValue>, startProp, endProp, {
      start: day,
      end: addDays(day, length),
    })
    void changeRow(client, database.id, entry.row.id, { set: values })
  }
  const onDragEnd = (event: DragEndEvent) => {
    const entry = (event.active.data.current as { entry?: Entry } | undefined)?.entry
    const over = event.over?.id ? String(event.over.id) : null
    if (entry && over?.startsWith('day:')) move(entry, over.slice(4))
  }
  const create = async (day: Day) => {
    const filter = draft?.filter !== undefined ? draft.filter : view.config.filter
    const change = mergeChanges(valuesForNewRow(filter, database.properties, me), {
      set: { [startProp.id]: { start: day, end: null } },
    })
    await openNew(`day ${day}`, () =>
      createRow(
        client,
        { id: database.id, spaceId },
        { change, templateId: database.defaultTemplateId, into: rangeSpec ?? undefined },
      ),
    )
  }

  const title =
    mode === 'month'
      ? new Intl.DateTimeFormat(i18n.language, { month: 'long', year: 'numeric' }).format(toDate(anchor))
      : `${new Intl.DateTimeFormat(i18n.language, { day: 'numeric', month: 'short' }).format(toDate(from))} – ${new Intl.DateTimeFormat(i18n.language, { day: 'numeric', month: 'short', year: 'numeric' }).format(toDate(to))}`
  const weekdays = weeks[0]!.map((day) =>
    new Intl.DateTimeFormat(i18n.language, { weekday: 'short' }).format(toDate(day)),
  )
  const step = (n: number) => setAnchor(mode === 'month' ? addMonths(startOfMonth(anchor), n) : addDays(anchor, 7 * n))
  const now = today()

  return (
    <div className="tp-calendar" data-mode={mode} data-testid="calendar">
      <Group justify="space-between" className="tp-calendar-bar" gap="xs" wrap="nowrap">
        <Group gap={4} wrap="nowrap">
          <Text fw={600} fz="md" className="tp-calendar-title" data-testid="calendar-title">
            {title}
          </Text>
        </Group>
        <Group gap={4} wrap="nowrap">
          <TimeSettings view={view} />
          <SegmentedControl
            size="xs"
            value={mode}
            data={[
              { value: 'month', label: t('databases.calendar.month') },
              { value: 'week', label: t('databases.calendar.week') },
            ]}
            onChange={(v) => setMode(v as 'month' | 'week')}
          />
          <ActionIcon
            variant="subtle"
            color="gray"
            aria-label={t('databases.calendar.previous')}
            onClick={() => step(-1)}
            data-testid="calendar-prev"
          >
            <ChevronLeft size={16} />
          </ActionIcon>
          <Button size="compact-sm" variant="default" onClick={() => setAnchor(today())}>
            {t('databases.calendar.today')}
          </Button>
          <ActionIcon
            variant="subtle"
            color="gray"
            aria-label={t('databases.calendar.next')}
            onClick={() => step(1)}
            data-testid="calendar-next"
          >
            <ChevronRight size={16} />
          </ActionIcon>
        </Group>
      </Group>
      <div className="tp-calendar-weekdays">
        {weekdays.map((name, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: seven fixed columns
          <div key={i}>{name}</div>
        ))}
      </div>
      <DndContext sensors={sensors} measuring={MEASURED_AGAIN} onDragEnd={onDragEnd}>
        <div
          className="tp-calendar-grid"
          style={{ gridTemplateRows: `repeat(${weeks.length}, minmax(${mode === 'week' ? 420 : 112}px, 1fr))` }}
        >
          {weeks.map((week) => (
            <Week
              key={week[0]}
              week={week}
              entries={entries}
              month={mode === 'month' ? anchor.slice(0, 7) : null}
              now={now}
              lanes={mode === 'week' ? 40 : MAX_LANES}
              canDrag={writable}
              canCreate={canEdit && startProp.type === 'date'}
              onCreate={(day) => void create(day)}
              onOpen={(id) => openRow(id, { order })}
              language={i18n.language}
            />
          ))}
        </div>
      </DndContext>
    </div>
  )
}

function Week({
  week,
  entries,
  month,
  now,
  lanes,
  canDrag,
  canCreate,
  onCreate,
  onOpen,
  language,
}: {
  week: Day[]
  entries: Entry[]
  month: string | null
  now: Day
  lanes: number
  canDrag: boolean
  canCreate: boolean
  onCreate(day: Day): void
  onOpen(id: string): void
  language: string
}) {
  const { t } = useTranslation()
  const placed = useMemo(
    () =>
      layoutWeek(
        week,
        entries.map((e) => ({ item: e, span: e.span })),
      ),
    [week, entries],
  )
  const shown = placed.filter((p) => p.lane < lanes)
  const hiddenPerDay = week.map((_, col) => placed.filter((p) => p.lane >= lanes && p.from <= col && p.to >= col))
  return (
    <div className="tp-week">
      {week.map((day, col) => (
        <DayCell
          key={day}
          day={day}
          outside={month !== null && day.slice(0, 7) !== month}
          isToday={day === now}
          canCreate={canCreate}
          onCreate={() => onCreate(day)}
          hidden={hiddenPerDay[col]!.map((p) => p.item)}
          onOpen={onOpen}
          col={col}
          label={t('databases.calendar.more', { count: hiddenPerDay[col]!.length })}
        />
      ))}
      <div className="tp-week-bars">
        {shown.map((p) => (
          <Bar
            key={p.item.row.id}
            entry={p.item}
            style={{
              gridColumn: `${p.from + 1} / ${p.to + 2}`,
              gridRow: p.lane + 1,
            }}
            continuesBefore={p.continuesBefore}
            continuesAfter={p.continuesAfter}
            canDrag={canDrag}
            onOpen={() => onOpen(p.item.row.id)}
            language={language}
          />
        ))}
      </div>
    </div>
  )
}

function DayCell({
  day,
  outside,
  isToday,
  canCreate,
  onCreate,
  hidden,
  onOpen,
  col,
  label,
}: {
  day: Day
  outside: boolean
  isToday: boolean
  canCreate: boolean
  onCreate(): void
  hidden: Entry[]
  onOpen(id: string): void
  col: number
  label: string
}) {
  const { t } = useTranslation()
  const drop = useDroppable({ id: `day:${day}` })
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: double-click is a shortcut; the day's + button does the same
    <div
      ref={drop.setNodeRef}
      className="tp-day"
      data-outside={outside || undefined}
      data-today={isToday || undefined}
      data-over={drop.isOver || undefined}
      style={{ gridColumn: col + 1 }}
      data-testid="calendar-day"
      data-day={day}
      onDoubleClick={() => canCreate && onCreate()}
    >
      <div className="tp-day-head">
        <span className="tp-day-number">{Number(day.slice(8))}</span>
        {canCreate && (
          <ActionIcon
            size="xs"
            variant="subtle"
            color="gray"
            className="tp-day-add"
            aria-label={t('databases.calendar.addOn', { day })}
            onClick={onCreate}
            data-testid="calendar-add"
          >
            <Plus size={12} />
          </ActionIcon>
        )}
      </div>
      {hidden.length > 0 && (
        <Popover withinPortal position="bottom" shadow="md" zIndex={410} trapFocus returnFocus>
          <Popover.Target>
            <UnstyledButton className="tp-day-more">{label}</UnstyledButton>
          </Popover.Target>
          <Popover.Dropdown p={6}>
            <Stack gap={2}>
              {hidden.map((e) => (
                <UnstyledButton key={e.row.id} className="tp-day-more-item" onClick={() => onOpen(e.row.id)}>
                  {e.row.title || t('common.untitled')}
                </UnstyledButton>
              ))}
            </Stack>
          </Popover.Dropdown>
        </Popover>
      )}
    </div>
  )
}

function Bar({
  entry,
  style,
  continuesBefore,
  continuesAfter,
  canDrag,
  onOpen,
  language,
}: {
  entry: Entry
  style: React.CSSProperties
  continuesBefore: boolean
  continuesAfter: boolean
  canDrag: boolean
  onOpen(): void
  language: string
}) {
  const { t } = useTranslation()
  const drag = useDraggable({ id: `entry:${entry.row.id}`, data: { entry }, disabled: !canDrag })
  const time = entry.time
  return (
    <UnstyledButton
      ref={drag.setNodeRef}
      className="tp-cal-entry"
      data-before={continuesBefore || undefined}
      data-after={continuesAfter || undefined}
      data-dragging={drag.isDragging || undefined}
      style={{
        ...style,
        transform: drag.transform ? `translate(${drag.transform.x}px, ${drag.transform.y}px)` : undefined,
      }}
      onClick={onOpen}
      {...drag.attributes}
      {...drag.listeners}
      data-testid="calendar-entry"
      data-row-id={entry.row.id}
    >
      {time && (
        <span className="tp-cal-time">
          {new Intl.DateTimeFormat(language, { timeStyle: 'short' }).format(new Date(time))}
        </span>
      )}
      <span className="tp-cal-title">{entry.row.title || t('common.untitled')}</span>
    </UnstyledButton>
  )
}
