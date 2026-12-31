import {
  ActionIcon,
  Button,
  Checkbox,
  Group,
  Menu,
  Skeleton,
  Text,
  Tooltip,
  UnstyledButton,
  VisuallyHidden,
} from '@mantine/core'
import { useMediaQuery } from '@mantine/hooks'
import { useQueryClient } from '@tanstack/react-query'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { AGGREGATES, type Aggregate, type ChangeProperties, type Property, type Row } from '@twigpage/schema/api'
import { kindOf } from '@twigpage/schema/values'
import { ChevronDown, ChevronRight, EyeOff, Maximize2, MoreHorizontal, Plus, Trash2 } from 'lucide-react'
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { stillHere } from '../../lib/attention.ts'
import { modalsConfirm } from '../../lib/confirm.tsx'
import { once } from '../../lib/once.ts'
import { PHONE_QUERY } from '../../shell/Layout.tsx'
import { useViewActions } from '../actions.ts'
import { CellView, TitleView } from '../cells/CellView.tsx'
import { addOption, EditorPopover, hasEditor, TextEditor, ValueEditor } from '../cells/editors.tsx'
import { useDb, useView } from '../context.tsx'
import {
  bulkChange,
  changeRow,
  createRow,
  deleteRows,
  loadAhead,
  loadMore,
  mergeRefs,
  type RowSet,
  type RowSpec,
  renameRow,
} from '../data.ts'
import { parseTsv, pasteTargets, toTsv } from '../model/clipboard.ts'
import { valuesForNewRow } from '../model/filters.ts'
import { afterEdit, type Commit, clampState, type GridState, gridKey, rangeOf } from '../model/grid-keys.ts'
import {
  type CellValue,
  changeFromText,
  emptyRefs,
  findOption,
  formatNumber,
  mergeChanges,
  type Refs,
  textOf,
} from '../model/values.ts'
import { PropertyIcon } from '../properties/icons.tsx'
import { PropertyMenu } from '../properties/PropertyMenu.tsx'
import { useScreen } from '../screen.ts'
import { fieldProp } from '../toolbar/FilterEditor.tsx'
import { showWholeWhenCutOff } from './cut-off.ts'
import { GroupLabel, groupChange, groupSpec, keyId, useGroupRefs, useGroups, useRowSets } from './groups.tsx'

const ROW_HEIGHT = 34
const GROUP_HEIGHT = 42
const GUTTER = 30
const ADD_COLUMN = 44

type Item =
  | { kind: 'group'; key: string | null; count: number; collapsed: boolean }
  | { kind: 'row'; row: Row; refs: Refs; depth: number; spec: RowSpec; expandable: boolean; expanded: boolean }
  | { kind: 'placeholder'; spec: RowSpec; index: number; depth: number }
  | { kind: 'add'; spec: RowSpec; group: string | null | undefined }

interface Column {
  field: string
  prop: Property | null
  width: number
  wrap: boolean
  aggregate: Aggregate | null
}

const DEFAULT_WIDTH: Partial<Record<Property['type'], number>> = {
  number: 120,
  checkbox: 96,
  // Wide enough for a range of two dates and for two people with their names.
  date: 220,
  person: 220,
  select: 150,
  status: 150,
  multi_select: 210,
  url: 200,
  email: 200,
  phone: 150,
  unique_id: 100,
  created_time: 170,
  edited_time: 170,
}

interface Editing {
  rowId: string
  field: string
  text?: string
}

interface Cursor {
  rowId: string
  col: number
  anchor: { rowId: string; col: number } | null
}

const collapsedKey = (viewId: string) => `twigpage.collapsed.${viewId}`

function useCollapsed(viewId: string) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(collapsedKey(viewId)) ?? '[]') as string[])
    } catch {
      return new Set()
    }
  })
  const toggle = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      localStorage.setItem(collapsedKey(viewId), JSON.stringify([...next]))
      return next
    })
  return [collapsed, toggle] as const
}

/**
 * Roles for screen readers. The grid is made of positioned divs, because a <table> cannot render only the rows and
 * columns in view. Everything in it must sit in a cell of a row, also check boxes and buttons.
 */
const ROLE = {
  rows: { role: 'rowgroup' },
  row: { role: 'row' },
  header: { role: 'columnheader' },
  cell: { role: 'gridcell' },
} as const

/** The table: virtualised rows and columns, groups, sub-items, keyboard use like a spreadsheet. */
export function TableView() {
  const { t, i18n } = useTranslation()
  // Every group has the same button: its name ends with the name of the group.
  const names = useId()
  const client = useQueryClient()
  const { database, canEdit, openRow, spaceId, me, compact } = useDb()
  const { view, spec, columns: props, draft } = useView()
  const { patchView } = useViewActions(database.id)
  const screen = useScreen()
  const isPhone = useMediaQuery(PHONE_QUERY)
  const config = view.config
  const scrollRef = useRef<HTMLDivElement>(null)

  // Columns ---------------------------------------------------------------------------------------------------------
  const [widths, setWidths] = useState<Record<string, number>>({})
  const columns: Column[] = useMemo(() => {
    const byField = new Map(config.columns.map((c) => [c.field, c]))
    const title = byField.get('title')
    const titleWidth = isPhone ? 140 : (widths.title ?? title?.width ?? 300)
    return [
      {
        field: 'title',
        prop: null,
        width: titleWidth,
        wrap: title?.wrap ?? false,
        aggregate: title?.aggregate ?? null,
      },
      ...props.map((prop) => {
        const c = byField.get(prop.id)
        return {
          field: prop.id,
          prop,
          width: widths[prop.id] ?? c?.width ?? DEFAULT_WIDTH[prop.type] ?? 200,
          wrap: c?.wrap ?? false,
          aggregate: c?.aggregate ?? null,
        }
      }),
    ]
  }, [config.columns, props, widths, isPhone])
  const gutter = canEdit && !isPhone ? GUTTER : 0
  const stickyWidth = gutter + columns[0]!.width
  const totalWidth = columns.reduce((sum, c) => sum + c.width, gutter) + (canEdit ? ADD_COLUMN : 0)
  const anyWrap = columns.some((c) => c.wrap)

  // Groups and row sets -------------------------------------------------------------------------------------------
  const grouped = Boolean(config.groupBy && (config.groupBy === 'title' || fieldProp(database, config.groupBy)))
  const hasAggregates = columns.some((c) => c.aggregate)
  const { groups, summary } = useGroups(database, view, spec, grouped || hasAggregates)
  const [collapsed, toggleCollapsed] = useCollapsed(view.id)
  const groupList = grouped ? groups : []
  const groupRefs = useGroupRefs(database, config, spec, groupList)
  // Many groups start closed, so a grouping by a text property does not start hundreds of requests.
  const isCollapsed = useCallback(
    (key: string | null, index: number) => collapsed.has(keyId(key)) !== index >= 30,
    [collapsed],
  )
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const baseSpecs: RowSpec[] = grouped
    ? groupList.filter((g, i) => !isCollapsed(g.key, i)).map((g) => groupSpec(spec, config, g.key))
    : [spec]
  const childSpecs: RowSpec[] = config.nested ? [...expanded].map((id) => ({ ...spec, parentRowId: id })) : []
  const specs = [...baseSpecs, ...childSpecs]
  const results = useRowSets(database.id, specs, grouped ? 25 : 100)
  const setsBySpec = new Map<string, RowSet | undefined>()
  for (const [i, s] of specs.entries()) setsBySpec.set(JSON.stringify(s), results[i]?.data)
  const setsKey = results.map((r) => r.dataUpdatedAt).join(',')
  const firstLoading = results[0]?.isPending ?? false

  // The row somebody is writing in stays where it is until they are done, also if it does not belong here any more.
  const [editing, setEditing] = useState<Editing | null>(null)
  const editedRow = useRef<{ item: Item; index: number } | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: the sets are tracked by their update times (`setsKey`)
  const items: Item[] = useMemo(() => {
    const out: Item[] = []
    const addSet = (s: RowSpec, depth: number, group: string | null | undefined) => {
      const set = setsBySpec.get(JSON.stringify(s))
      if (!set) {
        out.push({ kind: 'placeholder', spec: s, index: 0, depth })
        return
      }
      const addRow = (row: Row) => {
        const canExpand = config.nested && (row.childCount ?? 0) > 0
        const open = canExpand && expanded.has(row.id)
        out.push({ kind: 'row', row, refs: set.refs, depth, spec: s, expandable: canExpand, expanded: open })
        if (open) addSet({ ...spec, parentRowId: row.id }, depth + 1, undefined)
      }
      set.rows.forEach(addRow)
      for (let i = set.rows.length; i < set.total; i++) {
        const ahead = set.ahead?.rows[i - set.ahead.from]
        if (ahead) addRow(ahead)
        else out.push({ kind: 'placeholder', spec: s, index: i, depth })
      }
      if (canEdit && depth === 0) out.push({ kind: 'add', spec: s, group })
    }
    if (grouped)
      groupList.forEach((g, index) => {
        const closed = isCollapsed(g.key, index)
        out.push({ kind: 'group', key: g.key, count: g.count, collapsed: closed })
        if (!closed) addSet(groupSpec(spec, config, g.key), 0, g.key)
      })
    else addSet(spec, 0, undefined)
    const isEdited = (item: Item) => item.kind === 'row' && item.row.id === editing?.rowId
    const last = editedRow.current
    if (last && isEdited(last.item) && !out.some(isEdited)) out.splice(Math.min(last.index, out.length), 0, last.item)
    return out
  }, [setsKey, groupList, grouped, expanded, collapsed, canEdit, config.nested, spec, editing?.rowId])
  useEffect(() => {
    const index = items.findIndex((item) => item.kind === 'row' && item.row.id === editing?.rowId)
    editedRow.current = index === -1 ? null : { item: items[index]!, index }
  }, [items, editing?.rowId])

  const rowIndexes = useMemo(() => items.flatMap((item, i) => (item.kind === 'row' ? [i] : [])), [items])
  const rowItem = (gridRow: number) => items[rowIndexes[gridRow]!] as Extract<Item, { kind: 'row' }> | undefined
  const gridRows = useMemo(() => {
    const map = new Map<string, number>()
    // The first place counts: with sub-items a row can show more than once.
    for (const [gridRow, i] of rowIndexes.entries()) {
      const { id } = (items[i] as Extract<Item, { kind: 'row' }>).row
      if (!map.has(id)) map.set(id, gridRow)
    }
    return map
  }, [items, rowIndexes])
  const gridRowOf = useCallback((rowId: string) => gridRows.get(rowId) ?? -1, [gridRows])
  // biome-ignore lint/correctness/useExhaustiveDependencies: the sets are tracked by their update times (`setsKey`)
  const allRefs = useMemo(() => {
    let refs = mergeRefs(emptyRefs(), groupRefs)
    for (const r of results) if (r.data) refs = mergeRefs(refs, r.data.refs)
    return refs
  }, [setsKey, groupRefs])

  // Cursor, selection and editing ----------------------------------------------------------------------------------
  const [cursor, setCursor] = useState<Cursor | null>(null)
  const newestCursor = useRef(cursor)
  newestCursor.current = cursor
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const bounds = { rows: rowIndexes.length, cols: columns.length, pageRows: 12 }
  // biome-ignore lint/correctness/useExhaustiveDependencies: `bounds` is rebuilt every render; its parts are listed
  const grid: GridState | null = useMemo(() => {
    if (!cursor) return null
    const row = gridRowOf(cursor.rowId)
    if (row === -1) return null
    const anchorRow = cursor.anchor ? gridRowOf(cursor.anchor.rowId) : -1
    return clampState(
      {
        focus: { row, col: cursor.col },
        anchor: cursor.anchor && anchorRow !== -1 ? { row: anchorRow, col: cursor.anchor.col } : null,
      },
      bounds,
    )
  }, [cursor, gridRowOf, columns.length, rowIndexes.length])
  const setGrid = (state: GridState) => {
    const focus = rowItem(state.focus.row)
    if (!focus) return
    const anchor = state.anchor ? rowItem(state.anchor.row) : undefined
    setCursor({
      rowId: focus.row.id,
      col: state.focus.col,
      anchor: anchor && state.anchor ? { rowId: anchor.row.id, col: state.anchor.col } : null,
    })
  }
  const range = grid ? rangeOf(grid) : null
  const order = useMemo(
    () => rowIndexes.map((i) => (items[i] as Extract<Item, { kind: 'row' }>).row.id),
    [items, rowIndexes],
  )

  // Virtualisation --------------------------------------------------------------------------------------------------
  const editingIndex = editing ? rowIndexes[gridRowOf(editing.rowId)] : undefined
  const focusIndex = grid ? rowIndexes[grid.focus.row] : undefined
  const rows = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => (items[i]?.kind === 'group' ? GROUP_HEIGHT : ROW_HEIGHT),
    getItemKey: (i) => {
      const item = items[i]
      if (!item) return i
      if (item.kind === 'row') return `r:${item.row.id}:${item.depth}`
      if (item.kind === 'group') return `g:${keyId(item.key)}`
      if (item.kind === 'add') return `a:${JSON.stringify(item.spec)}`
      return `p:${JSON.stringify(item.spec)}:${item.index}`
    },
    overscan: 14,
    // The row being edited stays rendered, so scrolling never closes an editor.
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range)
      for (const extra of [editingIndex, focusIndex])
        if (extra !== undefined && !indexes.includes(extra)) indexes.push(extra)
      return indexes.sort((a, b) => a - b)
    },
  })
  const cols = useVirtualizer({
    horizontal: true,
    count: columns.length - 1,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => columns[i + 1]!.width,
    paddingStart: stickyWidth,
    overscan: 4,
  })
  // biome-ignore lint/correctness/useExhaustiveDependencies: widths change sizes
  useLayoutEffect(() => cols.measure(), [columns])
  // biome-ignore lint/correctness/useExhaustiveDependencies: wrapping changes heights
  useLayoutEffect(() => rows.measure(), [anyWrap])

  // Rows in view that are not loaded yet are fetched while scrolling.
  const virtualRows = rows.getVirtualItems()
  const firstPlaceholder = virtualRows.find((v) => items[v.index]?.kind === 'placeholder')
  const lastVisible = virtualRows[virtualRows.length - 1]?.index ?? 0
  const placeholderIndex = firstPlaceholder?.index
  useEffect(() => {
    if (placeholderIndex === undefined) return
    const item = items[placeholderIndex]
    if (item?.kind !== 'placeholder') return
    const last = items[lastVisible]
    const upTo =
      last?.kind === 'placeholder' && JSON.stringify(last.spec) === JSON.stringify(item.spec)
        ? last.index + 60
        : item.index + 60
    void loadMore(client, database.id, item.spec, upTo)
    void loadAhead(client, database.id, item.spec, item.index)
  }, [placeholderIndex, lastVisible, items, client, database.id])

  const scrollToCell = (row: number, col: number) => {
    const index = rowIndexes[row]
    if (index !== undefined) rows.scrollToIndex(index, { align: 'auto' })
    const el = scrollRef.current
    if (!el || col === 0) return
    let start = gutter
    for (let i = 0; i < col; i++) start += columns[i]!.width
    const end = start + columns[col]!.width
    if (start - stickyWidth < el.scrollLeft) el.scrollLeft = start - stickyWidth
    else if (end > el.scrollLeft + el.clientWidth) el.scrollLeft = end - el.clientWidth
  }

  // Changes ----------------------------------------------------------------------------------------------------------
  const change = (rowId: string, c: ChangeProperties, refs?: Partial<Refs>) =>
    void changeRow(client, database.id, rowId, c, refs)
  const lookup = useMemo(() => {
    const users = new Map<string, string>()
    const pages = new Map<string, string>()
    for (const user of Object.values(allRefs.users)) users.set(user.name.toLowerCase(), user.id)
    for (const page of Object.values(allRefs.pages)) pages.set(page.title.toLowerCase(), page.id)
    return {
      user: (name: string) => users.get(name.toLowerCase()) ?? null,
      page: (title: string) => pages.get(title.toLowerCase()) ?? null,
    }
  }, [allRefs])

  /** Writes text into cells: pasting and clearing go through here. Unknown option names become new options. */
  const writeCells = async (targets: { row: number; column: number; text: string }[]) => {
    if (!canEdit) return
    let schema = database.properties
    const missing = new Map<string, Set<string>>()
    for (const target of targets) {
      const item = rowItem(target.row)
      const column = columns[target.column]
      if (!item || !column?.prop) continue
      const result = changeFromText(target.text, column.prop, item.row.properties[column.field] as CellValue, lookup)
      if (result.kind === 'options')
        for (const name of result.names) missing.set(column.field, (missing.get(column.field) ?? new Set()).add(name))
    }
    for (const [field, names] of missing) {
      let prop = schema.find((p) => p.id === field)
      for (const name of names) {
        if (!prop || findOption(prop, name)) continue
        const option = await addOption(client, database.id, prop, name)
        if (!option) return
        if (prop.type === 'select' || prop.type === 'multi_select')
          prop = { ...prop, config: { ...prop.config, options: [...prop.config.options, option] } }
      }
      if (prop) schema = schema.map((p) => (p.id === field ? prop! : p))
    }
    const byRow = new Map<string, ChangeProperties>()
    const titles: { id: string; title: string }[] = []
    for (const target of targets) {
      const item = rowItem(target.row)
      const column = columns[target.column]
      if (!item || !column) continue
      const prop = column.prop ? (schema.find((p) => p.id === column.field) ?? null) : null
      const result = changeFromText(target.text, prop, item.row.properties[column.field] as CellValue, lookup)
      if (result.kind === 'title') titles.push({ id: item.row.id, title: result.title })
      if (result.kind === 'change') byRow.set(item.row.id, mergeChanges(byRow.get(item.row.id) ?? {}, result.change))
    }
    const changes = [...byRow].map(([pageId, c]) => ({ pageId, change: c }))
    if (changes.length === 1) void changeRow(client, database.id, changes[0]!.pageId, changes[0]!.change)
    else void bulkChange(client, database.id, changes)
    for (const { id, title } of titles) void renameRow(client, database.id, id, title)
  }

  const cellText = (row: number, col: number) => {
    const item = rowItem(row)
    const column = columns[col]
    if (!item || !column) return ''
    if (!column.prop) return item.row.title
    return textOf(item.row.properties[column.field] as CellValue, column.prop, {
      refs: item.refs,
      language: i18n.language,
    })
  }

  const addRow = async (rowSpec: RowSpec, group: string | null | undefined) => {
    const here = stillHere()
    const before = cursor
    const filter = draft?.filter !== undefined ? draft.filter : config.filter
    let values = valuesForNewRow(filter, database.properties, me)
    if (group !== undefined && config.groupBy) {
      const extra = groupChange(fieldProp(database, config.groupBy), group)
      if (extra) values = mergeChanges(values, extra)
    }
    const page = await createRow(
      client,
      { id: database.id, spaceId },
      { change: values, templateId: database.defaultTemplateId, into: rowSpec },
    )
    // Somebody who has gone on to another cell meanwhile is not taken away from it. The new row shows in the list.
    if (!page || !here() || newestCursor.current !== before) return
    setCursor({ rowId: page.id, col: 0, anchor: null })
    setEditing({ rowId: page.id, field: 'title' })
  }

  // Keyboard ---------------------------------------------------------------------------------------------------------
  const startEdit = (row: number, col: number, text?: string) => {
    const item = rowItem(row)
    const column = columns[col]
    if (!item || !column || !canEdit) return
    if (column.prop?.type === 'checkbox') {
      if (text === undefined || text === ' ')
        change(item.row.id, { set: { [column.field]: item.row.properties[column.field] !== true } })
      return
    }
    if (column.prop && !hasEditor(column.prop)) return
    scrollToCell(row, col)
    setEditing({ rowId: item.row.id, field: column.field, text })
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (editing || !grid) return
    if ((e.target as HTMLElement) !== scrollRef.current) return
    const result = gridKey(grid, { key: e.key, shift: e.shiftKey, mod: e.ctrlKey || e.metaKey, alt: e.altKey }, bounds)
    if (!result) return
    e.preventDefault()
    const action = result.action
    if (action?.type === 'blur') {
      setCursor(null)
      scrollRef.current?.blur()
      return
    }
    setGrid(result.state)
    if (action?.type === 'move') scrollToCell(result.state.focus.row, result.state.focus.col)
    if (action?.type === 'edit') startEdit(result.state.focus.row, result.state.focus.col, action.text)
    if (action?.type === 'open') {
      const item = rowItem(result.state.focus.row)
      if (item) openRow(item.row.id, { order })
    }
    if (action?.type === 'clear' && range) {
      const targets: { row: number; column: number; text: string }[] = []
      for (let r = range.top; r <= range.bottom; r++)
        for (let c = range.left; c <= range.right; c++) if (c > 0) targets.push({ row: r, column: c, text: '' })
      void writeCells(targets)
    }
  }

  const finishEdit = (how: Commit) => {
    setEditing(null)
    if (grid && how !== 'blur') {
      const next = afterEdit(grid, how, bounds)
      setGrid(next)
      scrollToCell(next.focus.row, next.focus.col)
    }
    if (how !== 'blur') scrollRef.current?.focus({ preventScroll: true })
  }

  // Clipboard --------------------------------------------------------------------------------------------------------
  const onCopy = (e: React.ClipboardEvent, cut = false) => {
    if (editing || !range || (e.target as HTMLElement) !== scrollRef.current) return
    const lines: string[][] = []
    for (let r = range.top; r <= range.bottom; r++) {
      const line: string[] = []
      for (let c = range.left; c <= range.right; c++) line.push(cellText(r, c))
      lines.push(line)
    }
    e.clipboardData.setData('text/plain', toTsv(lines))
    e.preventDefault()
    if (cut) {
      const targets: { row: number; column: number; text: string }[] = []
      for (let r = range.top; r <= range.bottom; r++)
        for (let c = range.left; c <= range.right; c++) if (c > 0) targets.push({ row: r, column: c, text: '' })
      void writeCells(targets)
    }
  }
  const onPaste = (e: React.ClipboardEvent) => {
    if (editing || !range || !canEdit || (e.target as HTMLElement) !== scrollRef.current) return
    const data = parseTsv(e.clipboardData.getData('text/plain'))
    e.preventDefault()
    void writeCells(pasteTargets(data, range, { rows: bounds.rows, columns: bounds.cols }))
  }

  // Mouse ------------------------------------------------------------------------------------------------------------
  const dragging = useRef(false)
  const cellAt = (target: EventTarget) => {
    const el = (target as HTMLElement).closest?.('[data-cell]') as HTMLElement | null
    if (!el) return null
    return { row: Number(el.dataset.row), col: Number(el.dataset.col) }
  }
  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return
    const cell = cellAt(e.target)
    if (!cell) return
    if ((e.target as HTMLElement).closest('a, button, input, [data-no-select]')) return
    const item = rowItem(cell.row)
    if (!item) return
    const same = grid && grid.focus.row === cell.row && grid.focus.col === cell.col && !grid.anchor
    if (e.shiftKey && grid) setGrid({ focus: cell, anchor: grid.anchor ?? grid.focus })
    else setCursor({ rowId: item.row.id, col: cell.col, anchor: null })
    dragging.current = true
    if (same && !e.shiftKey) startEdit(cell.row, cell.col)
    else if (columns[cell.col]?.prop?.type === 'checkbox' && canEdit && !e.shiftKey) startEdit(cell.row, cell.col)
    e.preventDefault()
    scrollRef.current?.focus({ preventScroll: true })
  }
  const onMouseOver = (e: React.MouseEvent) => {
    if (!dragging.current || !grid || !(e.buttons & 1)) return
    const cell = cellAt(e.target)
    if (!cell || (cell.row === grid.focus.row && cell.col === grid.focus.col)) return
    setGrid({ focus: cell, anchor: grid.anchor ?? grid.focus })
  }
  useEffect(() => {
    const up = () => {
      dragging.current = false
    }
    window.addEventListener('mouseup', up)
    return () => window.removeEventListener('mouseup', up)
  }, [])

  // Column resize and reorder ----------------------------------------------------------------------------------------
  const resize = (field: string, width: number, done: boolean) => {
    setWidths((w) => ({ ...w, [field]: width }))
    if (done && canEdit) {
      void patchView(view.id, { columns: [{ field, width: Math.round(width) }] })
      setWidths((w) => {
        const { [field]: _, ...rest } = w
        return rest
      })
    }
  }
  const [dropAt, setDropAt] = useState<number | null>(null)
  const startColumnDrag = (e: React.PointerEvent, from: number) => {
    if (!canEdit || from === 0 || e.button !== 0) return
    const startX = e.clientX
    let moved = false
    let target: number | null = null
    const el = scrollRef.current!
    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - startX) < 6) return
      moved = true
      const x = ev.clientX - el.getBoundingClientRect().left + el.scrollLeft
      let edge = stickyWidth
      target = columns.length
      for (let i = 1; i < columns.length; i++) {
        if (x < edge + columns[i]!.width / 2) {
          target = i
          break
        }
        edge += columns[i]!.width
      }
      setDropAt(target)
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      setDropAt(null)
      if (!moved || target === null || target === from || target === from + 1) return
      // It lands behind the column on the left of the line; the title stays first.
      void patchView(view.id, { columns: [{ field: columns[from]!.field, after: columns[target - 1]!.field }] })
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  // Bulk actions -----------------------------------------------------------------------------------------------------
  const toggleSelected = (rowId: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (on) next.add(rowId)
      else next.delete(rowId)
      return next
    })
  // Rows that disappeared (deleted, filtered out) leave the selection.
  useEffect(() => {
    setSelected((prev) => {
      const present = new Set(order)
      const next = new Set([...prev].filter((id) => present.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [order])

  const virtualCols = cols.getVirtualItems()
  const rowCols = useMemo(
    () => virtualCols.map((v) => ({ index: v.index + 1, start: v.start, size: v.size })),
    [virtualCols],
  )
  const onSelect = useStable(toggleSelected)
  const onOpen = useStable((id: string) => openRow(id, { order }))
  const onExpand = useStable((id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    }),
  )
  const onChange = useStable(change)
  const onRename = useStable((id: string, title: string) => void renameRow(client, database.id, id, title))
  const onFinish = useStable(finishEdit)
  const leftPad = virtualCols[0] ? virtualCols[0].start : stickyWidth

  if (firstLoading && items.every((i) => i.kind === 'placeholder')) return <TableSkeleton />

  const empty = !grouped && rowIndexes.length === 0 && !items.some((i) => i.kind === 'placeholder')
  return (
    <div className="tp-table-wrap" data-compact={compact || undefined}>
      {selected.size > 0 && (
        <BulkBar
          count={selected.size}
          onClear={() => setSelected(new Set())}
          onDelete={() =>
            modalsConfirm({
              title: t('databases.bulk.deleteTitle', { count: selected.size }),
              message: t('databases.bulk.deleteMessage', { count: selected.size }),
              confirmLabel: t('common.delete'),
              danger: true,
              onConfirm: async () => {
                if (await deleteRows(client, database.id, [...selected])) setSelected(new Set())
              },
            })
          }
          onSet={(c) =>
            void bulkChange(
              client,
              database.id,
              [...selected].map((pageId) => ({ pageId, change: c })),
            )
          }
        />
      )}
      {/* The grid keeps one tab stop and points at the focused cell (aria-activedescendant); arrows move inside. */}
      {/* biome-ignore lint/a11y/useKeyWithMouseEvents: hovering only extends a mouse selection; keys have their own path */}
      {/* biome-ignore lint/a11y/useSemanticElements: a virtualised grid of divs; a <table> cannot position rows freely */}
      <div
        ref={scrollRef}
        className="tp-table-scroll"
        tabIndex={0}
        role="grid"
        aria-activedescendant={grid && cursor ? cellId(cursor.rowId, grid.focus.col) : undefined}
        aria-rowcount={rowIndexes.length + 1}
        aria-label={view.name}
        data-testid="table"
        onKeyDown={onKeyDown}
        onCopy={(e) => onCopy(e)}
        onCut={(e) => onCopy(e, true)}
        onPaste={onPaste}
        onMouseDown={onMouseDown}
        onMouseOver={onMouseOver}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node) && !editing)
            setCursor((c) => (c ? { ...c, anchor: null } : c))
        }}
      >
        {/* biome-ignore lint/a11y/useSemanticElements: see the grid above */}
        {/* biome-ignore lint/a11y/useFocusableInteractive: focus stays on the grid */}
        <div className="tp-thead" style={{ width: totalWidth }} role="row">
          <div className="tp-th tp-sticky-col" style={{ width: stickyWidth }}>
            {gutter > 0 && (
              <span className="tp-gutter" data-no-select {...ROLE.header}>
                <Checkbox
                  size="xs"
                  aria-label={t('databases.bulk.selectAll')}
                  checked={order.length > 0 && selected.size === order.length}
                  indeterminate={selected.size > 0 && selected.size < order.length}
                  onChange={(e) => setSelected(e.currentTarget.checked ? new Set(order) : new Set())}
                  data-testid="select-all"
                />
              </span>
            )}
            <HeaderCell column={columns[0]!} index={0} onResize={resize} onDragStart={startColumnDrag} />
          </div>
          <div style={{ width: leftPad - stickyWidth, flex: 'none' }} />
          {virtualCols.map((vc) => (
            <div
              key={vc.key}
              className="tp-th"
              style={{ position: 'absolute', left: vc.start, width: vc.size }}
              data-drop={dropAt === vc.index + 1 || undefined}
            >
              <HeaderCell
                column={columns[vc.index + 1]!}
                index={vc.index + 1}
                onResize={resize}
                onDragStart={startColumnDrag}
              />
            </div>
          ))}
          {dropAt === columns.length && (
            <div className="tp-drop-line" style={{ left: totalWidth - (canEdit ? ADD_COLUMN : 0) }} />
          )}
          {canEdit && (
            <div
              {...ROLE.header}
              className="tp-th tp-th-add"
              style={{ position: 'absolute', left: totalWidth - ADD_COLUMN, width: ADD_COLUMN }}
            >
              <Tooltip label={t('databases.property.new')}>
                <ActionIcon
                  variant="subtle"
                  color="gray"
                  size="sm"
                  aria-label={t('databases.property.new')}
                  onClick={() => screen.editProperty({ mode: 'create', view })}
                  data-testid="add-property"
                >
                  <Plus size={15} />
                </ActionIcon>
              </Tooltip>
            </div>
          )}
        </div>
        <div
          {...ROLE.rows}
          className="tp-tbody"
          // Without rows there is a text instead, which needs some room above the footer.
          style={{ height: rows.getTotalSize(), minHeight: empty ? 110 : undefined, width: totalWidth }}
        >
          {virtualRows.map((vr) => {
            const item = items[vr.index]
            if (!item) return null
            const style = {
              transform: `translateY(${vr.start}px)`,
              width: totalWidth,
              height: vr.size,
              minHeight: vr.size,
            }
            if (item.kind === 'group')
              return (
                <div
                  key={vr.key}
                  {...ROLE.row}
                  className="tp-group-row"
                  style={style}
                  data-index={vr.index}
                  ref={rows.measureElement}
                >
                  <div
                    {...ROLE.cell}
                    className="tp-sticky-col tp-group-head"
                    style={{ width: Math.min(totalWidth, 560) }}
                  >
                    <UnstyledButton
                      className="tp-group-toggle"
                      onClick={() => toggleCollapsed(keyId(item.key))}
                      aria-expanded={!item.collapsed}
                      data-testid="group-toggle"
                    >
                      {item.collapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                      <span id={`${names}-${vr.index}`} className="tp-group-label">
                        <GroupLabel database={database} config={config} groupKey={item.key} refs={allRefs} />
                      </span>
                      <Text span fz="sm" c="dimmed" className="tp-group-count">
                        {item.count}
                      </Text>
                    </UnstyledButton>
                    {canEdit && (
                      <Menu withinPortal position="bottom-start" zIndex={410}>
                        <Menu.Target>
                          <ActionIcon
                            variant="subtle"
                            color="gray"
                            size="sm"
                            aria-labelledby={`${names}-${vr.index}-actions ${names}-${vr.index}`}
                          >
                            <VisuallyHidden id={`${names}-${vr.index}-actions`}>
                              {t('databases.group.actions')}
                            </VisuallyHidden>
                            <MoreHorizontal size={14} />
                          </ActionIcon>
                        </Menu.Target>
                        <Menu.Dropdown>
                          <Menu.Item
                            leftSection={<EyeOff size={14} />}
                            onClick={() =>
                              void patchView(view.id, { groups: [{ key: keyId(item.key), hidden: true }] })
                            }
                          >
                            {t('databases.group.hide')}
                          </Menu.Item>
                        </Menu.Dropdown>
                      </Menu>
                    )}
                  </div>
                </div>
              )
            if (item.kind === 'add')
              return (
                <div key={vr.key} {...ROLE.row} className="tp-add-row" style={style}>
                  <div {...ROLE.cell} className="tp-sticky-col tp-add-row-cell" style={{ width: stickyWidth }}>
                    <UnstyledButton
                      className="tp-add-row-button"
                      onClick={() => void once(`row ${vr.key} in ${database.id}`, () => addRow(item.spec, item.group))}
                      data-testid="add-row"
                    >
                      <Plus size={14} />
                      <span>{t('databases.toolbar.new')}</span>
                    </UnstyledButton>
                  </div>
                </div>
              )
            if (item.kind === 'placeholder')
              return (
                <div key={vr.key} className="tp-tr tp-tr-placeholder" style={style} aria-hidden>
                  <div className="tp-sticky-col tp-td" style={{ width: stickyWidth }}>
                    <Skeleton h={10} w={`${40 + ((item.index * 37) % 45)}%`} radius="xl" ml={gutter + 10} />
                  </div>
                </div>
              )
            const gridRow = gridRowOf(item.row.id)
            return (
              <BodyRow
                key={vr.key}
                index={vr.index}
                measure={anyWrap ? rows.measureElement : undefined}
                top={vr.start}
                width={totalWidth}
                height={vr.size}
                grows={anyWrap}
                item={item}
                gridRow={gridRow}
                columns={columns}
                virtualCols={rowCols}
                stickyWidth={stickyWidth}
                gutter={gutter}
                canEdit={canEdit}
                focusCol={grid && grid.focus.row === gridRow ? grid.focus.col : -1}
                {...(range &&
                gridRow >= range.top &&
                gridRow <= range.bottom &&
                (range.top !== range.bottom || range.left !== range.right)
                  ? { rangeLeft: range.left, rangeRight: range.right }
                  : { rangeLeft: -1, rangeRight: -1 })}
                editingField={editing?.rowId === item.row.id ? editing.field : null}
                editingText={editing?.rowId === item.row.id ? editing.text : undefined}
                selected={selected.has(item.row.id)}
                onSelect={onSelect}
                onOpen={onOpen}
                onExpand={onExpand}
                databaseId={database.id}
                onChange={onChange}
                onRename={onRename}
                onFinish={onFinish}
                placeholder={t('common.untitled')}
              />
            )
          })}
          {empty && (
            <div className="tp-table-empty">
              <Text fz="sm" c="dimmed">
                {draft?.search || draft?.filter || config.filter
                  ? t('databases.empty.filtered')
                  : t('databases.empty.table')}
              </Text>
            </div>
          )}
        </div>
        {(hasAggregates || (canEdit && !compact)) && (
          <Footer
            columns={columns}
            virtualCols={rowCols}
            stickyWidth={stickyWidth}
            totalWidth={totalWidth}
            leftPad={leftPad}
            aggregates={summary.data?.aggregates ?? {}}
            total={summary.data?.total ?? results[0]?.data?.total ?? 0}
            onAggregate={(field, aggregate) => void patchView(view.id, { columns: [{ field, aggregate }] })}
          />
        )}
      </div>
    </div>
  )
}

function TableSkeleton() {
  return (
    <div className="tp-table-skeleton" aria-busy="true">
      {Array.from({ length: 8 }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
        <Skeleton key={i} h={12} w={`${50 + ((i * 23) % 40)}%`} radius="xl" my={11} />
      ))}
    </div>
  )
}

function HeaderCell({
  column,
  index,
  onResize,
  onDragStart,
}: {
  column: Column
  index: number
  onResize(field: string, width: number, done: boolean): void
  onDragStart(e: React.PointerEvent, index: number): void
}) {
  const { t } = useTranslation()
  const name = column.prop ? column.prop.name : t('databases.title')
  const startResize = (e: React.PointerEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const startX = e.clientX
    const startWidth = column.width
    document.body.classList.add('tp-resizing')
    const move = (ev: PointerEvent) =>
      onResize(column.field, Math.max(60, Math.min(1200, startWidth + ev.clientX - startX)), false)
    const up = (ev: PointerEvent) => {
      document.body.classList.remove('tp-resizing')
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      onResize(column.field, Math.max(60, Math.min(1200, startWidth + ev.clientX - startX)), true)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  return (
    <div
      {...ROLE.header}
      className="tp-th-inner"
      onPointerDown={(e) => onDragStart(e, index)}
      data-testid="column-header"
      data-field={column.field}
    >
      <PropertyMenu field={column.field} prop={column.prop}>
        <UnstyledButton className="tp-th-button" title={column.prop?.description ?? undefined}>
          <PropertyIcon type={column.prop?.type ?? 'title'} size={14} />
          <span className="tp-th-name">{name}</span>
        </UnstyledButton>
      </PropertyMenu>
      {/* biome-ignore lint/a11y/useSemanticElements: a drag handle between columns, not a rule between content */}
      <span
        className="tp-resize"
        onPointerDown={startResize}
        role="separator"
        aria-orientation="vertical"
        aria-label={t('databases.table.resize')}
      />
    </div>
  )
}

interface BodyRowProps {
  index: number
  measure?: (el: Element | null) => void
  top: number
  width: number
  height: number
  /** Wrapped text makes rows higher than `height`. */
  grows: boolean
  item: Extract<Item, { kind: 'row' }>
  gridRow: number
  columns: Column[]
  virtualCols: { index: number; start: number; size: number }[]
  stickyWidth: number
  gutter: number
  canEdit: boolean
  focusCol: number
  /** First and last selected column in this row, -1 without a selection. Plain values keep the row memoised. */
  rangeLeft: number
  rangeRight: number
  editingField: string | null
  editingText: string | undefined
  selected: boolean
  onSelect(rowId: string, on: boolean): void
  onOpen(rowId: string): void
  onExpand(rowId: string): void
  databaseId: string
  onChange(rowId: string, change: ChangeProperties, refs?: Partial<Refs>): void
  onRename(rowId: string, title: string): void
  onFinish(how: Commit): void
  placeholder: string
}

const BodyRow = memo(function BodyRow(props: BodyRowProps) {
  const { t, i18n } = useTranslation()
  const { item, columns, gridRow, focusCol, editingField, stickyWidth, gutter } = props
  const { row, refs } = item
  const title = columns[0]!
  const inRange = (col: number) => props.rangeLeft !== -1 && col >= props.rangeLeft && col <= props.rangeRight
  const titleEditing = editingField === 'title'
  return (
    // biome-ignore lint/a11y/useSemanticElements: rows of a virtualised grid are positioned divs
    // biome-ignore lint/a11y/useFocusableInteractive: focus stays on the grid, which names the active cell
    <div
      className="tp-tr"
      style={{
        transform: `translateY(${props.top}px)`,
        width: props.width,
        height: props.grows ? undefined : props.height,
        minHeight: props.height,
      }}
      data-index={props.index}
      ref={props.measure}
      role="row"
      aria-rowindex={gridRow + 2}
      aria-selected={props.selected || undefined}
      data-selected={props.selected || undefined}
      data-row-id={row.id}
      data-testid="row"
    >
      <div className="tp-sticky-col tp-td-title-wrap" style={{ width: stickyWidth }}>
        {gutter > 0 && (
          <span className="tp-gutter" data-no-select {...ROLE.cell}>
            <Checkbox
              size="xs"
              className="tp-row-check"
              aria-label={`${t('databases.bulk.selectRow')}: ${row.title || props.placeholder}`}
              checked={props.selected}
              onChange={(e) => props.onSelect(row.id, e.currentTarget.checked)}
            />
          </span>
        )}
        {/* biome-ignore lint/a11y/useSemanticElements: cells of a virtualised grid */}
        {/* biome-ignore lint/a11y/useFocusableInteractive: focus stays on the grid, which names the active cell */}
        <div
          className="tp-td tp-td-title"
          id={cellId(row.id, 0)}
          data-cell
          data-row={gridRow}
          data-col={0}
          data-focused={focusCol === 0 || undefined}
          data-in-range={inRange(0) || undefined}
          data-wrap={title.wrap || undefined}
          role="gridcell"
          onMouseEnter={(e) => showWholeWhenCutOff(e.currentTarget, () => (titleEditing ? '' : row.title))}
          style={{ width: title.width, paddingLeft: 8 + item.depth * 20 }}
        >
          {item.expandable || item.depth > 0 ? (
            <UnstyledButton
              className="tp-expand"
              data-no-select
              aria-label={item.expanded ? t('databases.table.collapse') : t('databases.table.expand')}
              aria-expanded={item.expanded}
              onClick={() => props.onExpand(row.id)}
              disabled={!item.expandable}
              data-testid="expand-row"
            >
              {item.expandable ? item.expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} /> : null}
            </UnstyledButton>
          ) : null}
          <TitleView title={row.title} icon={row.icon} placeholder={props.placeholder} />
          <Button
            size="compact-xs"
            variant="default"
            className="tp-open-row"
            leftSection={<Maximize2 size={11} />}
            onClick={() => props.onOpen(row.id)}
            data-testid="open-row"
          >
            {t('databases.table.open')}
          </Button>
          {titleEditing && (
            <EditorPopover
              label={t('databases.title')}
              onClose={() => props.onFinish('blur')}
              width={Math.max(title.width, 280)}
              cover
              anchorHeight={ROW_HEIGHT}
            >
              <TextEditor
                value={row.title}
                typed={props.editingText}
                databaseId={props.databaseId}
                multiline={false}
                placeholder={props.placeholder}
                onCommit={(text) => props.onRename(row.id, text.trim())}
                onClose={props.onFinish}
              />
            </EditorPopover>
          )}
        </div>
      </div>
      <div style={{ width: (props.virtualCols[0]?.start ?? stickyWidth) - stickyWidth, flex: 'none' }} />
      {props.virtualCols.map((vc) => {
        const column = columns[vc.index]!
        const prop = column.prop!
        const editing = editingField === column.field
        return (
          // biome-ignore lint/a11y/useSemanticElements: cells of a virtualised grid
          // biome-ignore lint/a11y/useFocusableInteractive: focus stays on the grid, which names the active cell
          <div
            key={column.field}
            className="tp-td"
            id={cellId(row.id, vc.index)}
            data-cell
            data-row={gridRow}
            data-col={vc.index}
            data-type={prop.type}
            data-focused={focusCol === vc.index || undefined}
            data-in-range={inRange(vc.index) || undefined}
            data-wrap={column.wrap || undefined}
            data-readonly={!props.canEdit || !hasEditorOrToggle(prop) || undefined}
            role="gridcell"
            style={{ position: 'absolute', left: vc.start, width: vc.size, top: 0, bottom: 0 }}
            onMouseEnter={(e) =>
              showWholeWhenCutOff(e.currentTarget, () =>
                editing ? '' : textOf(row.properties[prop.id], prop, { refs, language: i18n.language }),
              )
            }
          >
            <CellView prop={prop} value={row.properties[prop.id]} refs={refs} />
            {editing && (
              <EditorPopover
                label={prop.name}
                onClose={() => props.onFinish('blur')}
                width={
                  ['text', 'number', 'url', 'email', 'phone'].includes(prop.type) ? Math.max(column.width, 240) : 300
                }
                cover={['text', 'number', 'url', 'email', 'phone'].includes(prop.type)}
                anchorHeight={ROW_HEIGHT}
              >
                <ValueEditor
                  prop={prop}
                  row={row}
                  refs={refs}
                  databaseId={props.databaseId}
                  initialText={props.editingText}
                  onChange={(c, r) => props.onChange(row.id, c, r)}
                  onClose={props.onFinish}
                />
              </EditorPopover>
            )}
          </div>
        )
      })}
    </div>
  )
})

/** A handler that keeps its identity but always runs the newest version, so that memoised rows do not render again. */
function useStable<A extends unknown[]>(handler: (...args: A) => void): (...args: A) => void {
  const latest = useRef(handler)
  useLayoutEffect(() => {
    latest.current = handler
  })
  return useCallback((...args: A) => latest.current(...args), [])
}

/** Id of a cell element, for aria-activedescendant. Row ids are unique within the table. */
const cellId = (rowId: string, col: number) => `tp-cell-${rowId}-${col}`

const hasEditorOrToggle = (prop: Property) => prop.type === 'checkbox' || hasEditor(prop)

/** Aggregates that fit a column's kind of values. */
function aggregatesFor(prop: Property | null): Aggregate[] {
  const kind = kindOf(prop)
  const general: Aggregate[] = [
    'count',
    'count_values',
    'count_unique',
    'count_empty',
    'percent_empty',
    'percent_not_empty',
  ]
  if (kind === 'checkbox') return ['count', 'checked', 'unchecked', 'percent_checked']
  if (kind === 'number') return [...general, 'sum', 'average', 'median', 'min', 'max']
  if (kind === 'date') return [...general, 'min', 'max']
  return general.filter((a) => AGGREGATES.includes(a))
}

function Footer({
  columns,
  virtualCols,
  stickyWidth,
  totalWidth,
  leftPad,
  aggregates,
  total,
  onAggregate,
}: {
  columns: Column[]
  virtualCols: { index: number; start: number; size: number }[]
  stickyWidth: number
  totalWidth: number
  leftPad: number
  aggregates: Record<string, number | string | null>
  total: number
  onAggregate(field: string, aggregate: Aggregate | null): void
}) {
  const { t } = useTranslation()
  const { canEdit } = useDb()
  return (
    <div {...ROLE.row} className="tp-tfoot" style={{ width: totalWidth }} data-testid="table-footer">
      <div {...ROLE.cell} className="tp-sticky-col tp-tf" style={{ width: stickyWidth }}>
        <AggregateCell column={columns[0]!} value={aggregates.title} canEdit={canEdit} onAggregate={onAggregate} />
        {!columns[0]!.aggregate && (
          <Text fz="xs" c="dimmed" className="tp-total">
            {t('databases.table.count', { count: total })}
          </Text>
        )}
      </div>
      <div style={{ width: leftPad - stickyWidth, flex: 'none' }} />
      {virtualCols.map((vc) => (
        <div
          key={vc.index}
          {...ROLE.cell}
          className="tp-tf"
          style={{ position: 'absolute', left: vc.start, width: vc.size }}
        >
          <AggregateCell
            column={columns[vc.index]!}
            value={aggregates[columns[vc.index]!.field]}
            canEdit={canEdit}
            onAggregate={onAggregate}
          />
        </div>
      ))}
    </div>
  )
}

function AggregateCell({
  column,
  value,
  canEdit,
  onAggregate,
}: {
  column: Column
  value: number | string | null | undefined
  canEdit: boolean
  onAggregate(field: string, aggregate: Aggregate | null): void
}) {
  const { t, i18n } = useTranslation()
  const shown = (() => {
    if (!column.aggregate || value === null || value === undefined) return null
    if (typeof value === 'string')
      return new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium' }).format(new Date(value))
    if (column.aggregate.startsWith('percent'))
      return `${new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 }).format(value)} %`
    if (column.prop?.type === 'number' && ['sum', 'average', 'median', 'min', 'max'].includes(column.aggregate))
      return formatNumber(
        value,
        { ...column.prop.config, decimals: column.prop.config.decimals ?? (column.aggregate === 'average' ? 2 : null) },
        i18n.language,
      )
    return new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 2 }).format(value)
  })()
  const label = column.aggregate ? t(`databases.aggregate.${column.aggregate}`) : t('databases.aggregate.calculate')
  if (!canEdit)
    return column.aggregate ? (
      <span className="tp-aggregate">
        <span className="tp-aggregate-label">{label}</span> <b>{shown}</b>
      </span>
    ) : null
  return (
    <Menu withinPortal position="top-start" zIndex={410}>
      <Menu.Target>
        <UnstyledButton className="tp-aggregate" data-empty={!column.aggregate || undefined} data-testid="aggregate">
          <span className="tp-aggregate-label">{label}</span> {shown !== null && <b>{shown}</b>}
        </UnstyledButton>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Item onClick={() => onAggregate(column.field, null)}>{t('databases.aggregate.none')}</Menu.Item>
        {aggregatesFor(column.prop).map((a) => (
          <Menu.Item
            key={a}
            onClick={() => onAggregate(column.field, a)}
            rightSection={column.aggregate === a ? '✓' : null}
          >
            {t(`databases.aggregate.${a}`)}
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  )
}

function BulkBar({
  count,
  onClear,
  onDelete,
  onSet,
}: {
  count: number
  onClear(): void
  onDelete(): void
  onSet(change: ChangeProperties): void
}) {
  const { t } = useTranslation()
  const { database } = useDb()
  const settable = database.properties.filter((p) => ['select', 'status', 'checkbox', 'multi_select'].includes(p.type))
  return (
    <Group gap="xs" className="tp-bulk-bar" data-testid="bulk-bar">
      <Text fz="sm" fw={500}>
        {t('databases.bulk.selected', { count })}
      </Text>
      {settable.length > 0 && (
        <Menu withinPortal zIndex={410} position="bottom-start">
          <Menu.Target>
            <Button size="compact-sm" variant="default" data-testid="bulk-set">
              {t('databases.bulk.set')}
            </Button>
          </Menu.Target>
          <Menu.Dropdown>
            {settable.map((prop) => (
              <Menu.Sub key={prop.id}>
                <Menu.Sub.Target>
                  <Menu.Sub.Item leftSection={<PropertyIcon type={prop.type} />}>{prop.name}</Menu.Sub.Item>
                </Menu.Sub.Target>
                <Menu.Sub.Dropdown>
                  {prop.type === 'checkbox' ? (
                    <>
                      <Menu.Item onClick={() => onSet({ set: { [prop.id]: true } })}>
                        {t('databases.filter.checked')}
                      </Menu.Item>
                      <Menu.Item onClick={() => onSet({ set: { [prop.id]: false } })}>
                        {t('databases.filter.unchecked')}
                      </Menu.Item>
                    </>
                  ) : (
                    (prop.type === 'select' || prop.type === 'status' || prop.type === 'multi_select'
                      ? prop.config.options
                      : []
                    ).map((o) => (
                      <Menu.Item
                        key={o.id}
                        onClick={() =>
                          onSet(
                            prop.type === 'multi_select'
                              ? { add: { [prop.id]: [o.id] } }
                              : { set: { [prop.id]: o.id } },
                          )
                        }
                      >
                        {o.name}
                      </Menu.Item>
                    ))
                  )}
                </Menu.Sub.Dropdown>
              </Menu.Sub>
            ))}
          </Menu.Dropdown>
        </Menu>
      )}
      <Button
        size="compact-sm"
        variant="default"
        color="red"
        leftSection={<Trash2 size={14} />}
        onClick={onDelete}
        data-testid="bulk-delete"
      >
        {t('common.delete')}
      </Button>
      <Button size="compact-sm" variant="subtle" color="gray" onClick={onClear}>
        {t('databases.bulk.clear')}
      </Button>
    </Group>
  )
}
