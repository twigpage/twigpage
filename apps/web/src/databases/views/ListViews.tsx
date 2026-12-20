import { Button, Skeleton, Stack, Text, UnstyledButton } from '@mantine/core'
import { useMediaQuery } from '@mantine/hooks'
import { useQueryClient } from '@tanstack/react-query'
import { useVirtualizer } from '@tanstack/react-virtual'
import type { Row } from '@twigpage/schema/api'
import { Plus } from 'lucide-react'
import { useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { PHONE_QUERY } from '../../shell/Layout.tsx'
import { CellView, TitleView } from '../cells/CellView.tsx'
import { useDb, useView } from '../context.tsx'
import { createRow, loadMore, type RowSet, type RowSpec } from '../data.ts'
import { valuesForNewRow } from '../model/filters.ts'
import { isEmpty, mergeChanges, type Refs } from '../model/values.ts'
import { useOpenNew } from '../open-new.ts'
import { fieldProp } from '../toolbar/FilterEditor.tsx'
import { GroupLabel, groupChange, groupSpec, keyId, useGroupRefs, useGroups, useRowSets } from './groups.tsx'
import { RowCard } from './RowCard.tsx'

interface Section {
  key: string | null | undefined
  count: number
  spec: RowSpec
  set: RowSet | undefined
}

/** The view's rows, in groups if it has a grouping. */
function useSections(size: number) {
  const { database } = useDb()
  const { view, spec } = useView()
  const config = view.config
  const grouped = Boolean(config.groupBy && (config.groupBy === 'title' || fieldProp(database, config.groupBy)))
  const { groups } = useGroups(database, view, spec, grouped)
  const specs = grouped ? groups.map((g) => groupSpec(spec, config, g.key)) : [spec]
  const results = useRowSets(database.id, specs, size)
  const refs = useGroupRefs(database, config, spec, grouped ? groups : [])
  const sections: Section[] = grouped
    ? groups.map((g, i) => ({ key: g.key, count: g.count, spec: specs[i]!, set: results[i]?.data }))
    : [{ key: undefined, count: results[0]?.data?.total ?? 0, spec, set: results[0]?.data }]
  return { sections, refs, loading: results[0]?.isPending ?? true, grouped }
}

function useAddRow() {
  const client = useQueryClient()
  const openNew = useOpenNew()
  const { database, spaceId, me } = useDb()
  const { view, draft } = useView()
  return async (section: Section) => {
    const filter = draft?.filter !== undefined ? draft.filter : view.config.filter
    let change = valuesForNewRow(filter, database.properties, me)
    if (section.key !== undefined && view.config.groupBy) {
      const extra = groupChange(fieldProp(database, view.config.groupBy), section.key)
      if (extra) change = mergeChanges(change, extra)
    }
    await openNew(`section ${section.key}`, () =>
      createRow(
        client,
        { id: database.id, spaceId },
        { change, templateId: database.defaultTemplateId, into: section.spec },
      ),
    )
  }
}

type ListItem =
  | { kind: 'head'; section: Section }
  | { kind: 'row'; row: Row; refs: Refs; order: string[] }
  | { kind: 'placeholder'; spec: RowSpec; index: number }
  | { kind: 'add'; section: Section }

/** Rows as lines: title on the left, the visible properties as small values on the right. */
export function ListView() {
  const { t } = useTranslation()
  const client = useQueryClient()
  const { database, canEdit, openRow } = useDb()
  const { view, columns: props } = useView()
  const { sections, refs, loading } = useSections(100)
  const addRow = useAddRow()
  const scrollRef = useRef<HTMLDivElement>(null)
  const items = useMemo(() => {
    const out: ListItem[] = []
    for (const section of sections) {
      if (section.key !== undefined) out.push({ kind: 'head', section })
      const order = section.set?.rows.map((r) => r.id) ?? []
      for (const row of section.set?.rows ?? []) out.push({ kind: 'row', row, refs: section.set!.refs, order })
      for (let i = section.set?.rows.length ?? 0; i < (section.set?.total ?? 0); i++)
        out.push({ kind: 'placeholder', spec: section.spec, index: i })
      if (canEdit) out.push({ kind: 'add', section })
    }
    return out
  }, [sections, canEdit])
  const twoLines = useMediaQuery(PHONE_QUERY) === true && props.length > 0
  const virtual = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => {
      const kind = items[i]?.kind
      return kind === 'head' ? 44 : twoLines && kind !== 'add' ? 64 : 40
    },
    overscan: 12,
  })
  // biome-ignore lint/correctness/useExhaustiveDependencies: the lines change their height with it
  useEffect(() => virtual.measure(), [virtual, twoLines])
  const visible = virtual.getVirtualItems()
  const placeholder = visible.find((v) => items[v.index]?.kind === 'placeholder')
  useEffect(() => {
    const item = placeholder ? items[placeholder.index] : undefined
    if (item?.kind === 'placeholder') void loadMore(client, database.id, item.spec, item.index + 80)
  }, [placeholder, items, client, database.id])

  if (loading) return <ViewSkeleton />
  if (items.every((i) => i.kind === 'add' || i.kind === 'head') && sections.every((s) => s.count === 0))
    return <EmptyView onAdd={canEdit && sections[0] ? () => void addRow(sections[0]!) : undefined} />
  return (
    <div ref={scrollRef} className="tp-list-scroll" data-testid="list">
      <div style={{ height: virtual.getTotalSize(), position: 'relative' }} data-two-lines={twoLines || undefined}>
        {visible.map((v) => {
          const item = items[v.index]!
          const style = { transform: `translateY(${v.start}px)`, height: v.size }
          if (item.kind === 'head')
            return (
              <div key={v.key} className="tp-list-head" style={style}>
                <GroupLabel database={database} config={view.config} groupKey={item.section.key ?? null} refs={refs} />
                <Text span fz="sm" c="dimmed">
                  {item.section.count}
                </Text>
              </div>
            )
          if (item.kind === 'placeholder')
            return (
              <div key={v.key} className="tp-list-row" style={style}>
                <Skeleton h={10} w="40%" radius="xl" />
              </div>
            )
          if (item.kind === 'add')
            return (
              <UnstyledButton
                key={v.key}
                className="tp-list-row tp-list-add"
                style={style}
                onClick={() => void addRow(item.section)}
                data-testid="add-row"
              >
                <Plus size={14} /> {t('databases.toolbar.new')}
              </UnstyledButton>
            )
          return (
            <UnstyledButton
              key={v.key}
              className="tp-list-row"
              style={style}
              onClick={() => openRow(item.row.id, { order: item.order })}
              data-testid="list-row"
              data-row-id={item.row.id}
            >
              <TitleView title={item.row.title} icon={item.row.icon} placeholder={t('common.untitled')} />
              <span className="tp-list-props">
                {props
                  .filter((p) => !isEmpty(item.row.properties[p.id]))
                  .map((p) => (
                    <span key={p.id} className="tp-list-prop" title={p.name}>
                      <CellView prop={p} value={item.row.properties[p.id]} refs={item.refs} plain />
                    </span>
                  ))}
              </span>
            </UnstyledButton>
          )
        })}
      </div>
    </div>
  )
}

/** Cards in a grid. Loads more cards when the end comes into view. */
export function GalleryView() {
  const { t } = useTranslation()
  const client = useQueryClient()
  const { database, canEdit, openRow } = useDb()
  const { view, columns: props } = useView()
  const { sections, refs, loading } = useSections(60)
  const addRow = useAddRow()
  if (loading) return <ViewSkeleton />
  if (sections.every((s) => s.count === 0))
    return <EmptyView onAdd={canEdit && sections[0] ? () => void addRow(sections[0]!) : undefined} />
  return (
    <div className="tp-gallery-scroll" data-testid="gallery">
      {sections.map((section) => {
        const order = section.set?.rows.map((r) => r.id) ?? []
        return (
          <section key={keyId(section.key ?? null)} className="tp-gallery-section">
            {section.key !== undefined && (
              <div className="tp-list-head tp-gallery-head">
                <GroupLabel database={database} config={view.config} groupKey={section.key} refs={refs} />
                <Text span fz="sm" c="dimmed">
                  {section.count}
                </Text>
              </div>
            )}
            <div className="tp-gallery" data-size={view.config.cardSize}>
              {section.set?.rows.map((row) => (
                <RowCard
                  key={row.id}
                  row={row}
                  refs={section.set!.refs}
                  props={props}
                  cover={view.config.cover === 'none' ? 'none' : 'page_cover'}
                  alwaysCover
                  onOpen={() => openRow(row.id, { order })}
                />
              ))}
              {canEdit && (
                <UnstyledButton
                  className="tp-card tp-card-add"
                  onClick={() => void addRow(section)}
                  data-testid="add-row"
                >
                  <Plus size={16} />
                  {t('databases.toolbar.new')}
                </UnstyledButton>
              )}
            </div>
            {section.set && section.set.rows.length < section.set.total && (
              <MoreOnView
                onVisible={() => void loadMore(client, database.id, section.spec, section.set!.rows.length + 60)}
              />
            )}
          </section>
        )
      })}
    </div>
  )
}

function MoreOnView({ onVisible }: { onVisible(): void }) {
  const { t } = useTranslation()
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && onVisible())
    observer.observe(el)
    return () => observer.disconnect()
  }, [onVisible])
  return (
    <Button ref={ref} variant="subtle" color="gray" size="xs" onClick={onVisible} mt="xs">
      {t('common.loadMore')}
    </Button>
  )
}

export function ViewSkeleton() {
  return (
    <Stack gap={10} py="md" aria-busy="true">
      {Array.from({ length: 6 }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
        <Skeleton key={i} h={12} w={`${45 + ((i * 29) % 45)}%`} radius="xl" />
      ))}
    </Stack>
  )
}

export function EmptyView({ onAdd }: { onAdd?: () => void }) {
  const { t } = useTranslation()
  const { draft, view } = useView()
  const filtered = Boolean(draft?.search || draft?.filter || view.config.filter)
  return (
    <Stack align="center" gap="xs" py={56} className="tp-view-empty" data-testid="empty-view">
      <Text fz="sm" c="dimmed">
        {filtered ? t('databases.empty.filtered') : t('databases.empty.table')}
      </Text>
      {onAdd && !filtered && (
        <Button size="xs" variant="light" leftSection={<Plus size={14} />} onClick={onAdd}>
          {t('databases.toolbar.new')}
        </Button>
      )}
    </Stack>
  )
}
