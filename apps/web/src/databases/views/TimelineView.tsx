import { Button, Group, SegmentedControl, Select, Skeleton, Text, Tooltip } from '@mantine/core'
import { useMediaQuery } from '@mantine/hooks'
import { useQueryClient } from '@tanstack/react-query'
import { useVirtualizer } from '@tanstack/react-virtual'
import { READ_ONLY_TYPES, type Row } from '@twigpage/schema/api'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PHONE_QUERY } from '../../shell/Layout.tsx'
import { useViewActions } from '../actions.ts'
import { TitleView } from '../cells/CellView.tsx'
import { useDb, useView } from '../context.tsx'
import { changeRow, loadMore } from '../data.ts'
import {
  addDays,
  addMonths,
  type Day,
  diffDays,
  type Span,
  spanChange,
  spanOf,
  startOfMonth,
  TIMELINE_ZOOM,
  toDate,
  today,
  type Zoom,
} from '../model/dates.ts'
import { type CellValue, formatDate } from '../model/values.ts'
import { useRowSets } from './groups.tsx'
import { NoDateProperty, TimeSettings, timeFields } from './time.tsx'

const ROW = 38
/** Width of the column with the titles. */
const NAMES = { desktop: 240, phone: 120 }
const HEAD = 48

type DragKind = 'move' | 'start' | 'end'

/** Rows as bars on a time axis: drag to move, drag an edge to change start or end. */
export function TimelineView() {
  const { t, i18n } = useTranslation()
  const client = useQueryClient()
  const { database, canEdit, openRow } = useDb()
  const { view, spec } = useView()
  const { patchView } = useViewActions(database.id)
  const { start: startProp, end: endProp } = timeFields(database, view)
  const [zoom, setZoom] = useState<Zoom>(view.config.zoom)
  useEffect(() => setZoom(view.config.zoom), [view.config.zoom])
  const ppd = TIMELINE_ZOOM[zoom]
  const scrollRef = useRef<HTMLElement>(null)
  const isPhone = useMediaQuery(PHONE_QUERY)
  const names = isPhone ? NAMES.phone : NAMES.desktop
  const [result] = useRowSets(database.id, [spec], 200)
  const set = result?.data
  const rows = set?.rows ?? []
  const total = set?.total ?? 0
  const writable =
    canEdit &&
    startProp !== null &&
    !READ_ONLY_TYPES.includes(startProp.type) &&
    (!endProp || !READ_ONLY_TYPES.includes(endProp.type))

  const spans = useMemo(
    () =>
      rows.map((row) =>
        startProp ? spanOf(row.properties as Record<string, CellValue>, startProp.id, endProp?.id ?? null) : null,
      ),
    [rows, startProp, endProp],
  )
  // The axis covers the rows' dates and a good stretch around today.
  const now = today()
  const range = useMemo(() => {
    let first = addDays(now, -120)
    let last = addDays(now, 240)
    for (const span of spans) {
      if (!span) continue
      if (span.start < first) first = span.start
      if (span.end > last) last = span.end
    }
    const pad = zoom === 'year' ? 365 : zoom === 'quarter' ? 120 : 30
    return { first: startOfMonth(addDays(first, -pad)), last: addDays(last, pad) }
  }, [spans, now, zoom])
  const days = diffDays(range.first, range.last) + 1
  const width = days * ppd

  const virtual = useVirtualizer({
    count: total,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW,
    overscan: 10,
    paddingStart: HEAD,
  })
  const items = virtual.getVirtualItems()
  const last = items[items.length - 1]?.index ?? 0
  useEffect(() => {
    if (set && last >= set.rows.length - 5 && set.rows.length < set.total)
      void loadMore(client, database.id, spec, last + 100)
  }, [last, set, client, database.id, spec])

  // Opens with today in view. Zooming keeps the same day in the middle, and so does an axis that starts earlier
  // because an older row was loaded.
  const centre = useRef<Day>(now)
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    el.scrollLeft = Math.max(0, diffDays(range.first, centre.current) * ppd - (el.clientWidth - names) / 2)
  }, [ppd, range.first, names])
  const onScroll = () => {
    const el = scrollRef.current
    if (el) centre.current = addDays(range.first, Math.round((el.scrollLeft + (el.clientWidth - names) / 2) / ppd))
  }

  const [drag, setDrag] = useState<{ rowId: string; kind: DragKind; delta: number } | null>(null)
  const startDrag = (e: React.PointerEvent, row: Row, span: Span, kind: DragKind) => {
    if (!writable || e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const startX = e.clientX
    let delta = 0
    let moved = false
    const onMove = (ev: PointerEvent) => {
      delta = Math.round((ev.clientX - startX) / ppd)
      if (Math.abs(ev.clientX - startX) > 3) moved = true
      setDrag({ rowId: row.id, kind, delta })
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      setDrag(null)
      if (!moved) {
        openRow(row.id, { order: rows.map((r) => r.id) })
        return
      }
      const next = applyDrag(span, kind, delta)
      if (next.start === span.start && next.end === span.end) return
      void changeRow(client, database.id, row.id, {
        set: spanChange(row.properties as Record<string, CellValue>, startProp!, endProp, next),
      })
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }
  const placeUndated = (e: React.MouseEvent, row: Row) => {
    if (!writable || !startProp) return
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const day = addDays(range.first, Math.floor((e.clientX - rect.left) / ppd))
    void changeRow(client, database.id, row.id, {
      set: spanChange(row.properties as Record<string, CellValue>, startProp, endProp, { start: day, end: day }),
    })
  }

  const zooms = (Object.keys(TIMELINE_ZOOM) as Zoom[]).map((z) => ({ value: z, label: t(`databases.zoom.${z}`) }))
  const changeZoom = (next: Zoom) => {
    setZoom(next)
    if (canEdit) void patchView(view.id, { config: { zoom: next } })
  }

  if (!startProp) return <NoDateProperty />
  const todayLeft = names + diffDays(range.first, now) * ppd

  return (
    <div
      className="tp-timeline"
      style={{ '--tp-tl-names': `${names}px` } as React.CSSProperties}
      data-testid="timeline"
    >
      <Group justify="flex-end" gap={4} className="tp-calendar-bar" wrap="nowrap">
        <TimeSettings view={view} />
        {isPhone ? (
          <Select
            size="xs"
            w={120}
            aria-label={t('databases.timeline.zoom')}
            value={zoom}
            data={zooms}
            allowDeselect={false}
            onChange={(z) => z && changeZoom(z as Zoom)}
          />
        ) : (
          <SegmentedControl
            size="xs"
            value={zoom}
            data={zooms}
            onChange={(z) => changeZoom(z as Zoom)}
            data-testid="timeline-zoom"
          />
        )}
        <Button
          size="compact-sm"
          variant="default"
          onClick={() => {
            const el = scrollRef.current
            if (el)
              el.scrollTo({
                left: Math.max(0, todayLeft - names - (el.clientWidth - names) / 2),
                behavior: 'smooth',
              })
          }}
        >
          {t('databases.calendar.today')}
        </Button>
      </Group>
      {/* Without rows there is nothing to focus in it: the keyboard must still be able to scroll. */}
      <section
        ref={scrollRef}
        className="tp-timeline-scroll"
        onScroll={onScroll}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable area
        tabIndex={0}
        aria-label={view.name}
      >
        <div style={{ width: names + width, height: virtual.getTotalSize(), position: 'relative' }}>
          <Axis names={names} first={range.first} days={days} ppd={ppd} zoom={zoom} language={i18n.language} />
          <div
            className="tp-today-line"
            style={{ left: todayLeft, height: virtual.getTotalSize() }}
            data-testid="today-line"
          />
          {items.map((v) => {
            const row = rows[v.index]
            if (!row)
              return (
                <div
                  key={v.key}
                  className="tp-tl-row"
                  style={{ transform: `translateY(${v.start}px)`, width: names + width }}
                >
                  <div className="tp-tl-name">
                    <Skeleton h={10} w="60%" radius="xl" />
                  </div>
                </div>
              )
            const span = spans[v.index] ?? null
            const shown = span && drag?.rowId === row.id ? applyDrag(span, drag.kind, drag.delta) : span
            const barLeft = shown ? names + diffDays(range.first, shown.start) * ppd : 0
            const barWidth = shown ? Math.max(ppd, (diffDays(shown.start, shown.end) + 1) * ppd) : 0
            // Short bars (or wide zoom levels) have no room for the title; it goes beside them.
            const outside = barWidth < 90
            return (
              <div
                key={v.key}
                className="tp-tl-row"
                style={{ transform: `translateY(${v.start}px)`, width: names + width }}
                data-testid="timeline-row"
              >
                <button
                  type="button"
                  className="tp-tl-name"
                  onClick={() => openRow(row.id, { order: rows.map((r) => r.id) })}
                >
                  <TitleView title={row.title} icon={row.icon} placeholder={t('common.untitled')} />
                </button>
                {shown ? (
                  // biome-ignore lint/a11y/useSemanticElements: the bar holds its own resize handles
                  <div
                    className="tp-tl-bar"
                    data-dragging={drag?.rowId === row.id || undefined}
                    data-readonly={!writable || undefined}
                    data-narrow={outside || undefined}
                    style={{ left: barLeft, width: barWidth }}
                    onPointerDown={(e) => startDrag(e, row, span!, 'move')}
                    data-testid="timeline-bar"
                    data-row-id={row.id}
                    role="button"
                    aria-label={`${row.title || t('common.untitled')}, ${formatDate({ start: shown.start, end: shown.end === shown.start ? null : shown.end }, i18n.language)}`}
                    tabIndex={0}
                    onKeyDown={(e) => e.key === 'Enter' && openRow(row.id)}
                  >
                    {writable && (
                      <span
                        className="tp-tl-handle"
                        data-side="start"
                        onPointerDown={(e) => startDrag(e, row, span!, 'start')}
                      />
                    )}
                    {!outside && <span className="tp-tl-label">{row.title || t('common.untitled')}</span>}
                    {writable && (
                      <span
                        className="tp-tl-handle"
                        data-side="end"
                        onPointerDown={(e) => startDrag(e, row, span!, 'end')}
                      />
                    )}
                  </div>
                ) : null}
                {shown && outside && (
                  <span className="tp-tl-outside" style={{ left: barLeft + barWidth + 6 }}>
                    {row.title || t('common.untitled')}
                  </span>
                )}
                {shown ? null : (
                  <Tooltip label={t('databases.timeline.place')} disabled={!writable} openDelay={500}>
                    {/* biome-ignore lint/a11y/noStaticElementInteractions: placing by pointer is a shortcut; the row's date can be set when it is opened */}
                    {/* biome-ignore lint/a11y/useKeyWithClickEvents: as above */}
                    <div
                      className="tp-tl-empty"
                      style={{ left: names, width }}
                      onClick={(e) => placeUndated(e, row)}
                      data-testid="timeline-empty"
                    />
                  </Tooltip>
                )}
              </div>
            )
          })}
        </div>
      </section>
      {total === 0 && set && (
        <Text fz="sm" c="dimmed" ta="center" py="lg">
          {t('databases.empty.table')}
        </Text>
      )}
    </div>
  )
}

/** Days are ISO strings (`2030-01-31`), so they compare as text. */
const earlier = (a: Day, b: Day): Day => (a.localeCompare(b) <= 0 ? a : b)

function applyDrag(span: Span, kind: DragKind, delta: number): Span {
  if (kind === 'move') return { start: addDays(span.start, delta), end: addDays(span.end, delta) }
  if (kind === 'start') {
    const start = addDays(span.start, delta)
    return { start: earlier(start, span.end), end: span.end }
  }
  const end = addDays(span.end, delta)
  return { start: span.start, end: earlier(span.start, end) === end ? span.start : end }
}

/** Month names on top, and days or weeks below when there is room for them. */
function Axis({
  names,
  first,
  days,
  ppd,
  zoom,
  language,
}: {
  names: number
  first: Day
  days: number
  ppd: number
  zoom: Zoom
  language: string
}) {
  const months: { day: Day; left: number; width: number }[] = []
  let cursor = startOfMonth(first)
  const end = addDays(first, days)
  while (cursor < end) {
    const next = addMonths(cursor, 1)
    const left = Math.max(0, diffDays(first, cursor))
    months.push({ day: cursor, left: left * ppd, width: (diffDays(first, next) - left) * ppd })
    cursor = next
  }
  const ticks: { day: Day; left: number }[] = []
  if (zoom === 'day' || zoom === 'week')
    for (let i = 0; i < days; i++) {
      const day = addDays(first, i)
      if (zoom === 'day' || toDate(day).getDay() === 1) ticks.push({ day, left: i * ppd })
    }
  const monthFormat = new Intl.DateTimeFormat(
    language,
    zoom === 'year' || zoom === 'quarter' ? { month: 'short', year: '2-digit' } : { month: 'long', year: 'numeric' },
  )
  return (
    <div className="tp-tl-axis" style={{ width: names + days * ppd }}>
      <div className="tp-tl-axis-corner" style={{ width: names }} />
      {months.map((m) => (
        <div key={m.day} className="tp-tl-month" style={{ left: names + m.left, width: m.width }}>
          {m.width > 40 ? monthFormat.format(toDate(m.day)) : ''}
        </div>
      ))}
      {ticks.map((tick) => (
        <div
          key={tick.day}
          className="tp-tl-tick"
          style={{ left: names + tick.left, width: zoom === 'day' ? ppd : ppd * 7 }}
        >
          {Number(tick.day.slice(8))}
        </div>
      ))}
    </div>
  )
}
