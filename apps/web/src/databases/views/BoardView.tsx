import {
  type CollisionDetection,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
  KeyboardCode,
  type KeyboardCoordinateGetter,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  rectIntersection,
  TouchSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from '@dnd-kit/core'
import { horizontalListSortingStrategy, SortableContext, useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { ActionIcon, Button, Menu, Stack, Text, TextInput, UnstyledButton, VisuallyHidden } from '@mantine/core'
import { useQueryClient } from '@tanstack/react-query'
import type { Property, Row } from '@twigpage/schema/api'
import { Eye, EyeOff, GripVertical, MoreHorizontal, Plus } from 'lucide-react'
import { useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { useOpen } from '../../lib/gone.ts'
import { setUnsent } from '../../lib/unsent.ts'
import { useViewActions } from '../actions.ts'
import { useDb, useView } from '../context.tsx'
import { changeRow, createRow, dbKeys, loadMore, type RowSet, type RowSpec } from '../data.ts'
import { valuesForNewRow } from '../model/filters.ts'
import { mergeChanges, type Refs } from '../model/values.ts'
import { useScreen } from '../screen.ts'
import { fieldProp } from '../toolbar/FilterEditor.tsx'
import {
  canMoveBetweenGroups,
  GroupLabel,
  groupChange,
  groupColor,
  groupSpec,
  keyId,
  useGroupRefs,
  useGroups,
  useRowSets,
} from './groups.tsx'
import { RowCard } from './RowCard.tsx'

const CARD_WIDTH = { small: 220, medium: 272, large: 330 } as const

/** First select or status property: boards need a grouping, and these are the natural ones. */
export function boardField(props: readonly Property[]): Property | null {
  return props.find((p) => p.type === 'status') ?? props.find((p) => p.type === 'select') ?? null
}

/** Arrow keys move a picked-up card to the next column instead of by a few pixels. */
const columnKeys: KeyboardCoordinateGetter = (event, { context }) => {
  const { active, droppableRects, droppableContainers, collisionRect } = context
  if (!active || !collisionRect) return undefined
  const columns = droppableContainers
    .getEnabled()
    .filter((c) => String(c.id).startsWith('col:'))
    .map((c) => droppableRects.get(c.id))
    .filter((r): r is NonNullable<typeof r> => Boolean(r))
    .sort((a, b) => a.left - b.left)
  const center = collisionRect.left + collisionRect.width / 2
  const current = columns.findIndex((r) => center >= r.left && center <= r.left + r.width)
  let target = current
  if (event.code === KeyboardCode.Right) target = Math.min(columns.length - 1, current + 1)
  else if (event.code === KeyboardCode.Left) target = Math.max(0, current - 1)
  else if (event.code === KeyboardCode.Down) return { x: collisionRect.left, y: collisionRect.top + 40 }
  else if (event.code === KeyboardCode.Up) return { x: collisionRect.left, y: collisionRect.top - 40 }
  else return undefined
  const rect = columns[target === -1 ? 0 : target]
  if (!rect) return undefined
  event.preventDefault()
  return { x: rect.left + 8, y: Math.max(rect.top + 60, collisionRect.top) }
}

/** Cards prefer the column under the pointer; columns being reordered prefer overlap. */
const collision: CollisionDetection = (args) => {
  const within = pointerWithin(args)
  return within.length ? within : rectIntersection(args)
}

export function BoardView() {
  const { t } = useTranslation()
  const client = useQueryClient()
  const { database, canEdit, openRow, spaceId, me } = useDb()
  const { view, spec, columns: props, draft } = useView()
  const { patchView } = useViewActions(database.id)
  const screen = useScreen()
  const config = view.config
  const fallback = boardField(database.properties)
  const groupProp = config.groupBy ? fieldProp(database, config.groupBy) : fallback
  const effective = { ...config, groupBy: config.groupBy ?? fallback?.id ?? null }
  const viewSpec: RowSpec = spec
  const { groups, hiddenGroups } = useGroups(
    database,
    { ...view, config: effective },
    viewSpec,
    Boolean(effective.groupBy),
  )
  // The board shows the fallback grouping before it is saved; saving happens once, by someone who may edit.
  const saveFallback = !config.groupBy && fallback && canEdit ? fallback.id : null
  useEffect(() => {
    if (saveFallback) void patchView(view.id, { config: { groupBy: saveFallback, groupMode: 'value' } })
  }, [saveFallback, patchView, view.id])
  const specs = groups.map((g) => groupSpec(viewSpec, effective, g.key))
  const sets = useRowSets(database.id, specs, 50)
  const refs = useGroupRefs(database, effective, viewSpec, groups)
  const cardProps = props
  const movable = canEdit && canMoveBetweenGroups(groupProp, effective.groupMode)
  const [active, setActive] = useState<{ row: Row; refs: Refs; from: string | null } | null>(null)
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: columnKeys,
      // Enter opens a card; Space picks it up and puts it down.
      keyboardCodes: { start: ['Space'], cancel: ['Escape'], end: ['Space', 'Enter'] },
    }),
  )
  const width = CARD_WIDTH[config.cardSize]

  if (!effective.groupBy || !groupProp)
    return (
      <Stack align="center" gap="sm" py={60} className="tp-view-empty">
        <Text c="dimmed" fz="sm" ta="center" maw={360}>
          {t('databases.board.needsGroup')}
        </Text>
        {canEdit && (
          <Button
            variant="light"
            size="xs"
            onClick={() => screen.editProperty({ mode: 'create', view, type: 'status' })}
          >
            {t('databases.board.addStatus')}
          </Button>
        )}
      </Stack>
    )

  const onDragStart = (event: DragStartEvent) => {
    const data = event.active.data.current as { row?: Row; refs?: Refs; from?: string | null } | undefined
    if (data?.row) setActive({ row: data.row, refs: data.refs!, from: data.from ?? null })
  }
  const onDragEnd = async (event: DragEndEvent) => {
    setActive(null)
    const activeId = String(event.active.id)
    const overId = event.over ? String(event.over.id) : null
    if (!overId) return
    if (activeId.startsWith('order:')) {
      // Columns reordered: the new order of all groups is saved.
      const ids = groups.map((g) => keyId(g.key))
      const from = ids.indexOf(activeId.slice(6))
      const to = ids.indexOf(overId.replace(/^(order|col):/, ''))
      if (from === -1 || to === -1 || from === to) return
      ids.splice(to, 0, ids.splice(from, 1)[0]!)
      void patchView(view.id, { config: { groupOrder: ids } })
      return
    }
    const data = event.active.data.current as { row: Row; from: string | null }
    const to = overId.replace(/^(order|col):/, '')
    const toKey = to === '__empty__' ? null : to
    if (toKey === data.from) return
    const change = groupChange(groupProp, toKey, data.from)
    if (!change) return
    moveBetweenSets(data.row, data.from, toKey)
    const ok = await changeRow(client, database.id, data.row.id, change)
    if (!ok) void client.invalidateQueries({ queryKey: dbKeys.rowsOf(database.id) })
  }
  /** Shows the card in its new column at once; the next refresh puts it where the sorting wants it. */
  const moveBetweenSets = (row: Row, from: string | null, to: string | null) => {
    const fromKey = dbKeys.rows(database.id, groupSpec(viewSpec, effective, from))
    const toKey = dbKeys.rows(database.id, groupSpec(viewSpec, effective, to))
    const source = client.getQueryData<RowSet>(fromKey)
    const target = client.getQueryData<RowSet>(toKey)
    if (source)
      client.setQueryData<RowSet>(fromKey, {
        ...source,
        rows: source.rows.filter((r) => r.id !== row.id),
        total: source.total - 1,
      })
    if (target)
      client.setQueryData<RowSet>(toKey, {
        ...target,
        rows: [row, ...target.rows.filter((r) => r.id !== row.id)],
        refs: { ...target.refs, ...source?.refs, users: { ...target.refs.users, ...source?.refs.users } },
        total: target.total + 1,
      })
  }

  const addCard = async (key: string | null, title: string, takeBack: (title: string) => boolean) => {
    const filter = draft?.filter !== undefined ? draft.filter : config.filter
    let change = valuesForNewRow(filter, database.properties, me)
    const extra = groupChange(groupProp, key)
    if (extra) change = mergeChanges(change, extra)
    return createRow(
      client,
      { id: database.id, spaceId },
      { title, change, templateId: database.defaultTemplateId, into: groupSpec(viewSpec, effective, key), takeBack },
    )
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collision}
      onDragStart={onDragStart}
      onDragEnd={(e) => void onDragEnd(e)}
      onDragCancel={() => setActive(null)}
    >
      <div className="tp-board" data-testid="board" style={{ '--tp-card-width': `${width}px` } as React.CSSProperties}>
        <SortableContext
          items={groups.map((g) => `order:${keyId(g.key)}`)}
          strategy={horizontalListSortingStrategy}
          disabled={!canEdit}
        >
          {groups.map((group, index) => {
            const set = sets[index]?.data
            const order = set?.rows.map((r) => r.id) ?? []
            return (
              <BoardColumn
                key={keyId(group.key)}
                databaseId={database.id}
                viewId={view.id}
                groupKey={group.key}
                count={group.count}
                set={set}
                refs={refs}
                props={cardProps}
                movable={movable}
                canEdit={canEdit}
                color={groupColor(groupProp, group.key, effective.groupMode)}
                label={
                  <GroupLabel
                    database={database}
                    config={effective}
                    groupKey={group.key}
                    refs={{ ...refs, ...set?.refs, users: { ...refs.users, ...set?.refs.users } }}
                  />
                }
                onOpen={(rowId) => openRow(rowId, { order })}
                onAdd={(title, takeBack) => addCard(group.key, title, takeBack)}
                onHide={() => void patchView(view.id, { groups: [{ key: keyId(group.key), hidden: true }] })}
                onMore={() => void loadMore(client, database.id, specs[index]!, (set?.rows.length ?? 0) + 50)}
                cover={config.cover}
              />
            )
          })}
        </SortableContext>
        {hiddenGroups.length > 0 && (
          <div className="tp-board-hidden" data-testid="hidden-groups">
            <Text fz="xs" fw={600} c="dimmed" mb={6}>
              {t('databases.board.hidden')}
            </Text>
            {hiddenGroups.map((group) => (
              <UnstyledButton
                key={keyId(group.key)}
                className="tp-hidden-group"
                disabled={!canEdit}
                onClick={() => void patchView(view.id, { groups: [{ key: keyId(group.key), hidden: false }] })}
              >
                <Eye size={13} />
                <GroupLabel database={database} config={effective} groupKey={group.key} refs={refs} />
                <Text span fz="xs" c="dimmed">
                  {group.count}
                </Text>
              </UnstyledButton>
            ))}
          </div>
        )}
      </div>
      <DragOverlay dropAnimation={null}>
        {active ? (
          <RowCard
            row={active.row}
            refs={active.refs}
            props={cardProps}
            cover={config.cover}
            onOpen={() => {}}
            dragging
          />
        ) : null}
      </DragOverlay>
    </DndContext>
  )
}

/**
 * Titles of new cards that were typed and not added yet, by view and column. They wait for the person in this tab, also
 * when the board is left, and count as unsent until then.
 */
const cardTitles = new Map<string, string>()
const cardListeners = new Set<() => void>()

function setCardTitle(databaseId: string, column: string, text: string) {
  if (text) cardTitles.set(column, text)
  else cardTitles.delete(column)
  setUnsent(
    `card:${column}`,
    text
      ? {
          kind: 'cell',
          pageId: databaseId,
          fate: 'kept',
          text: () => cardTitles.get(column) ?? '',
          discard: () => setCardTitle(databaseId, column, ''),
        }
      : null,
  )
  for (const listener of cardListeners) listener()
}

function useCardTitle(databaseId: string, column: string) {
  const title = useSyncExternalStore(
    (listener) => {
      cardListeners.add(listener)
      return () => cardListeners.delete(listener)
    },
    () => cardTitles.get(column) ?? '',
  )
  const setTitle = (text: string) => setCardTitle(databaseId, column, text)
  /** What the field holds now, also before the next render. */
  const now = () => cardTitles.get(column) ?? ''
  return [title, setTitle, now] as const
}

function BoardColumn({
  databaseId,
  viewId,
  groupKey,
  count,
  set,
  refs,
  props,
  movable,
  canEdit,
  color,
  label,
  onOpen,
  onAdd,
  onHide,
  onMore,
  cover,
}: {
  databaseId: string
  viewId: string
  groupKey: string | null
  count: number
  set: RowSet | undefined
  refs: Refs
  props: Property[]
  movable: boolean
  canEdit: boolean
  color: string
  label: React.ReactNode
  onOpen(rowId: string): void
  /** `takeBack` gets the title if the card could not be created, and says whether the field had room for it. */
  onAdd(title: string, takeBack: (title: string) => boolean): Promise<unknown>
  onHide(): void
  onMore(): void
  cover: 'none' | 'page_cover' | 'page_content'
}) {
  const { t } = useTranslation()
  const id = keyId(groupKey)
  const drop = useDroppable({ id: `col:${id}`, disabled: !movable })
  const sortable = useSortable({ id: `order:${id}`, disabled: !canEdit })
  const [title, setTitle, field] = useCardTitle(databaseId, `${viewId}:${id}`)
  const [adding, setAdding] = useState(title !== '')
  const open = useOpen()
  const takeBack = (text: string) => {
    if (!open.current || field()) return false
    setTitle(text)
    setAdding(true)
    return true
  }
  // Every column has the same buttons: their names end with the name of the column.
  const names = useId()
  const merged = useMemo(
    () => ({ ...refs, ...set?.refs, users: { ...refs.users, ...set?.refs.users } }),
    [refs, set?.refs],
  )
  return (
    <section
      ref={sortable.setNodeRef}
      className="tp-board-column"
      data-color={color}
      data-over={drop.isOver || undefined}
      style={{ transform: CSS.Translate.toString(sortable.transform), transition: sortable.transition }}
      data-testid="board-column"
      data-group={id}
      aria-label={typeof label === 'string' ? label : undefined}
    >
      <header className="tp-board-head">
        {canEdit && (
          <button
            type="button"
            className="tp-drag-handle"
            {...sortable.attributes}
            {...sortable.listeners}
            id={`${names}-move`}
            aria-label={t('databases.board.moveColumn')}
            aria-labelledby={`${names}-move ${names}`}
          >
            <GripVertical size={14} />
          </button>
        )}
        <div className="tp-board-label" id={names}>
          {label}
        </div>
        <Text span fz="sm" c="dimmed" className="tp-board-count" data-testid="column-count">
          {count}
        </Text>
        {canEdit && (
          <>
            <Menu withinPortal position="bottom-end" zIndex={410}>
              <Menu.Target>
                <ActionIcon variant="subtle" color="gray" size="sm" aria-labelledby={`${names}-actions ${names}`}>
                  <VisuallyHidden id={`${names}-actions`}>{t('databases.group.actions')}</VisuallyHidden>
                  <MoreHorizontal size={14} />
                </ActionIcon>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Item leftSection={<EyeOff size={14} />} onClick={onHide}>
                  {t('databases.group.hide')}
                </Menu.Item>
              </Menu.Dropdown>
            </Menu>
            <ActionIcon
              variant="subtle"
              color="gray"
              size="sm"
              id={`${names}-add`}
              aria-label={t('databases.board.addCard')}
              aria-labelledby={`${names}-add ${names}`}
              onClick={() => setAdding(true)}
            >
              <Plus size={14} />
            </ActionIcon>
          </>
        )}
      </header>
      <div ref={drop.setNodeRef} className="tp-board-cards">
        {set?.rows.map((row) => (
          <DraggableCard
            key={row.id}
            row={row}
            refs={merged}
            props={props}
            from={groupKey}
            disabled={!movable}
            cover={cover}
            onOpen={() => onOpen(row.id)}
          />
        ))}
        {set && set.rows.length < set.total && (
          <Button size="compact-xs" variant="subtle" color="gray" onClick={onMore}>
            {t('databases.board.more', { count: set.total - set.rows.length })}
          </Button>
        )}
        {adding ? (
          <TextInput
            autoFocus
            size="sm"
            value={title}
            placeholder={t('databases.board.cardTitle')}
            aria-label={t('databases.board.cardTitle')}
            onChange={(e) => setTitle(e.currentTarget.value)}
            onBlur={() => !title && setAdding(false)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setTitle('')
                setAdding(false)
              }
              if (e.key === 'Enter' && title.trim()) {
                e.preventDefault()
                setTitle('')
                void onAdd(title.trim(), takeBack)
              }
            }}
            data-testid="quick-add-input"
          />
        ) : (
          canEdit && (
            <UnstyledButton className="tp-board-add" onClick={() => setAdding(true)} data-testid="quick-add">
              <Plus size={14} />
              {t('databases.toolbar.new')}
            </UnstyledButton>
          )
        )}
      </div>
    </section>
  )
}

function DraggableCard({
  row,
  refs,
  props,
  from,
  disabled,
  cover,
  onOpen,
}: {
  row: Row
  refs: Refs
  props: Property[]
  from: string | null
  disabled: boolean
  cover: 'none' | 'page_cover' | 'page_content'
  onOpen(): void
}) {
  const drag = useDraggable({ id: `card:${row.id}:${from ?? ''}`, data: { row, refs, from }, disabled })
  return (
    <RowCard
      ref={drag.setNodeRef}
      row={row}
      refs={refs}
      props={props}
      cover={cover}
      onOpen={onOpen}
      dragging={drag.isDragging}
      {...drag.attributes}
      {...drag.listeners}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !drag.isDragging) {
          e.preventDefault()
          onOpen()
          return
        }
        drag.listeners?.onKeyDown?.(e)
      }}
      style={{ opacity: drag.isDragging ? 0.35 : 1 }}
    />
  )
}
