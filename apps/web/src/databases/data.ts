import { type QueryClient, queryOptions, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  ChangeProperties,
  Database,
  Filter,
  Page,
  Property,
  QueryDatabase,
  Row,
  RowResult,
  Sort,
  View,
  ViewConfig,
} from '@twigpage/schema/api'
import { useEffect } from 'react'
import { create } from 'zustand'
import { api } from '../api/client.ts'
import { errorKey } from '../api/errors.ts'
import { onLiveEvent, outdate } from '../api/live-events.ts'
import { keys } from '../api/queries.ts'
import { i18next } from '../i18n/index.ts'
import { newId } from '../lib/ids.ts'
import { notifyFailed } from '../lib/LostText.tsx'
import { setUnsent } from '../lib/unsent.ts'
import { dropTitle, isRefusal, requestTitles, saveTitle, typedTitle, typeTitle } from '../page/title-saver.ts'
import { dbApi } from './api.ts'
import { fittingFilter, fittingSorts } from './model/filters.ts'
import { emptyRefs, type Refs } from './model/values.ts'
import { GIVEN_UP, requestRows, sendRows, typedText } from './row-changes.ts'
import { requestDatabase } from './view-changes.ts'

export const PAGE_SIZE = 100
const MAX_LIMIT = 500
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

/**
 * Query keys of the database screens. The database itself and its summaries live under `keys.database(id)`, so the
 * app's live events refresh them. Rows live under their own prefix: a refresh of 10,000 loaded rows is expensive, so
 * the screens refresh rows themselves, a short moment after a burst of events (see `useLiveRows`).
 */
export const dbKeys = {
  database: (id: string) => keys.database(id),
  summaries: (id: string) => [...keys.database(id), 'summary'] as const,
  summary: (id: string, spec: RowSpec) => [...keys.database(id), 'summary', spec] as const,
  rowsOf: (id: string) => ['database-rows', id] as const,
  rows: (id: string, spec: RowSpec) => ['database-rows', id, spec] as const,
  row: (pageId: string) => ['database-row', pageId] as const,
  log: (pageId: string) => ['database-log', pageId] as const,
  deleted: (id: string) => [...keys.database(id), 'deleted'] as const,
}

export const databaseQuery = (id: string) =>
  queryOptions({
    queryKey: dbKeys.database(id),
    queryFn: async ({ signal }) => {
      const complete = requestDatabase()
      return complete(await dbApi.database(id, signal))
    },
  })

/** The values of one row, for its own page. */
export const rowQuery = (pageId: string) =>
  queryOptions({
    queryKey: dbKeys.row(pageId),
    queryFn: async ({ signal }) => {
      const complete = requestRows()
      const titled = requestTitles()
      const result = await dbApi.row(pageId, signal)
      return { ...result, row: withTitle(complete(result.row), titled) }
    },
  })

export const useDatabase = (id: string) => useQuery(databaseQuery(id))

/** What a set of rows is: the view, personal filter and sorts, search, and optionally one group or one parent. */
export interface RowSpec {
  viewId: string | null
  /** Undefined: the view's own filter or sorts. */
  filter?: Filter | null
  sorts?: Sort[]
  extraFilter?: Filter | null
  search?: string
  group?: { field: string; mode: ViewConfig['groupMode']; key: string | null }
  parentRowId?: string | null
}

export interface RowSet {
  /** The first rows of the list, without gaps. */
  rows: Row[]
  refs: Refs
  nextCursor: string | null
  total: number
  /** Rows further down, shown while the ones before them are still being loaded. Joined to `rows` after that. */
  ahead?: { from: number; rows: Row[]; nextCursor: string | null } | undefined
}

/** The set with `change` applied to every loaded row; null removes a row. The same set if nothing changed. */
export function mapRows(set: RowSet, change: (row: Row) => Row | null): RowSet {
  let changed = false
  const map = (rows: Row[]) =>
    rows.flatMap((row) => {
      const next = change(row)
      if (next !== row) changed = true
      return next ? [next] : []
    })
  const rows = map(set.rows)
  const ahead = set.ahead && { ...set.ahead, rows: map(set.ahead.rows) }
  if (!changed) return set
  const gone = set.rows.length - rows.length
  const goneAhead = (set.ahead?.rows.length ?? 0) - (ahead?.rows.length ?? 0)
  return {
    ...set,
    rows,
    total: set.total - gone - goneAhead,
    ahead: ahead && { ...ahead, from: ahead.from - gone },
  }
}

/** Adds the rows that follow. Once they reach the rows loaded ahead, both become one list. */
export function appendRows(set: RowSet, rows: Row[], nextCursor: string | null): RowSet {
  const known = new Set(set.rows.map((r) => r.id))
  const add = (list: Row[]) => list.filter((r) => !known.has(r.id) && known.add(r.id))
  const next: RowSet = { ...set, rows: [...set.rows, ...add(rows)], nextCursor }
  if (!set.ahead || (nextCursor && next.rows.length < set.ahead.from)) return next
  return { ...next, rows: [...next.rows, ...add(set.ahead.rows)], nextCursor: set.ahead.nextCursor, ahead: undefined }
}

const body = (spec: RowSpec, limit: number, cursor: string | null): QueryDatabase => ({
  ...(spec.viewId ? { viewId: spec.viewId } : {}),
  ...(spec.filter !== undefined ? { filter: spec.filter } : {}),
  ...(spec.sorts !== undefined ? { sorts: spec.sorts } : {}),
  ...(spec.extraFilter ? { extraFilter: spec.extraFilter } : {}),
  ...(spec.search?.trim() ? { search: spec.search.trim() } : {}),
  ...(spec.group ? { group: spec.group } : {}),
  ...(spec.parentRowId !== undefined ? { parentRowId: spec.parentRowId } : {}),
  timeZone,
  limit,
  cursor,
})

export const summaryBody = (spec: RowSpec): QueryDatabase => body(spec, 1, null)

export function mergeRefs(into: Refs, from: Partial<Refs>): Refs {
  return {
    pages: { ...into.pages, ...from.pages },
    users: { ...into.users, ...from.users },
    files: { ...into.files, ...from.files },
  }
}

/** With the title that is typed and not saved yet, or that was saved while the row was loaded. */
const withTitle = (row: Row, titled: (pageId: string) => string | undefined): Row => {
  const title = titled(row.id)
  return title === undefined || title === row.title ? row : { ...row, title }
}

async function queryRows(databaseId: string, query: QueryDatabase, signal?: AbortSignal) {
  const complete = requestRows()
  const titled = requestTitles()
  const result = await dbApi.query(databaseId, query, signal)
  return { ...result, rows: result.rows.map((row) => withTitle(complete(row), titled)) }
}

/**
 * Loads at least as many rows as were loaded before, so a refresh keeps the scroll position. Larger pages are used
 * for that, to keep the number of requests small.
 */
async function loadSet(
  databaseId: string,
  spec: RowSpec,
  want: number,
  signal: AbortSignal | undefined,
): Promise<RowSet> {
  const set: RowSet = { rows: [], refs: emptyRefs(), nextCursor: null, total: 0 }
  let cursor: string | null = null
  do {
    const limit = Math.min(MAX_LIMIT, Math.max(PAGE_SIZE, want - set.rows.length))
    const result = await queryRows(databaseId, body(spec, limit, cursor), signal)
    set.rows.push(...result.rows)
    set.refs = mergeRefs(set.refs, result)
    set.total = result.total
    cursor = result.nextCursor
  } while (cursor && set.rows.length < want)
  set.nextCursor = cursor
  return set
}

const AHEAD = 200

async function loadWindow(databaseId: string, spec: RowSpec, from: number, limit: number, signal?: AbortSignal) {
  const result = await queryRows(databaseId, { ...body(spec, limit, null), offset: from }, signal)
  return { result, ahead: { from, rows: result.rows, nextCursor: result.nextCursor } }
}

export function rowSetQuery(client: QueryClient, databaseId: string, spec: RowSpec, size = PAGE_SIZE) {
  const queryKey = dbKeys.rows(databaseId, spec)
  return queryOptions({
    queryKey,
    queryFn: async ({ signal }) => {
      const old = client.getQueryData<RowSet>(queryKey)
      const set = await loadSet(databaseId, spec, Math.max(size, old?.rows.length ?? 0), signal)
      if (!old?.ahead || old.ahead.from <= set.rows.length || !set.nextCursor) return set
      // Somebody looks at the rows further down: they must not turn into placeholders while others edit.
      const limit = Math.min(MAX_LIMIT, Math.max(AHEAD, old.ahead.rows.length))
      const { result, ahead } = await loadWindow(databaseId, spec, old.ahead.from, limit, signal)
      return { ...set, refs: mergeRefs(set.refs, result), ahead }
    },
    staleTime: 60_000,
  })
}

export function useRowSet(databaseId: string, spec: RowSpec, enabled = true, size = PAGE_SIZE) {
  const client = useQueryClient()
  return useQuery({ ...rowSetQuery(client, databaseId, spec, size), enabled, placeholderData: (previous) => previous })
}

const loading = new Map<string, { upTo: number; done: Promise<void> }>()

/** Loads further rows of a set, up to the row `upTo`. Several calls for the same set share their requests. */
export function loadMore(client: QueryClient, databaseId: string, spec: RowSpec, upTo: number): Promise<void> {
  const queryKey = dbKeys.rows(databaseId, spec)
  const id = JSON.stringify(queryKey)
  const running = loading.get(id)
  if (running) {
    running.upTo = Math.max(running.upTo, upTo)
    return running.done
  }
  const work = { upTo, done: Promise.resolve() }
  loading.set(id, work)
  work.done = (async () => {
    for (;;) {
      const set = client.getQueryData<RowSet>(queryKey)
      if (!set?.nextCursor || set.rows.length > work.upTo) return
      const limit = Math.min(MAX_LIMIT, Math.max(200, work.upTo - set.rows.length + 50))
      const result = await queryRows(databaseId, body(spec, limit, set.nextCursor))
      const current = client.getQueryData<RowSet>(queryKey)
      // A refresh in between replaced the rows; its cursor is the one that counts now.
      if (!current || current.nextCursor !== set.nextCursor) continue
      client.setQueryData<RowSet>(queryKey, {
        ...appendRows(current, result.rows, result.nextCursor),
        refs: mergeRefs(current.refs, result),
        total: result.total,
      })
    }
  })().finally(() => loading.delete(id))
  return work.done
}

const jumping = new Map<string, { to: number }>()

/**
 * Shows the rows around `from` at once when somebody jumps far down a long list. `loadMore` then fills the gap before
 * them. While one request runs, only the newest place is remembered: scrolling passes many on its way.
 */
export async function loadAhead(client: QueryClient, databaseId: string, spec: RowSpec, from: number): Promise<void> {
  const queryKey = dbKeys.rows(databaseId, spec)
  const id = JSON.stringify(queryKey)
  const running = jumping.get(id)
  if (running) {
    running.to = from
    return
  }
  const jump = { to: from }
  jumping.set(id, jump)
  try {
    for (;;) {
      const target = jump.to
      const set = client.getQueryData<RowSet>(queryKey)
      const loaded = (index: number) =>
        !set ||
        index < set.rows.length + MAX_LIMIT ||
        (set.ahead !== undefined && index >= set.ahead.from && index < set.ahead.from + set.ahead.rows.length)
      if (loaded(target)) return
      const { result, ahead } = await loadWindow(databaseId, spec, Math.max(0, target - AHEAD / 4), AHEAD)
      client.setQueryData<RowSet>(queryKey, (current) =>
        current && current.rows.length < ahead.from
          ? { ...current, refs: mergeRefs(current.refs, result), ahead }
          : current,
      )
      if (jump.to === target) return
    }
  } finally {
    jumping.delete(id)
  }
}

/**
 * Keeps the rows of a database current while others change them. Events come in bursts (a pasted range, an import),
 * so rows are loaded again once the burst is over.
 */
export function useLiveRows(databaseId: string) {
  const client = useQueryClient()
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const rowIds = () => {
      const ids = new Set<string>()
      for (const [, set] of client.getQueriesData<RowSet>({ queryKey: dbKeys.rowsOf(databaseId) }))
        for (const row of [...(set?.rows ?? []), ...(set?.ahead?.rows ?? [])]) ids.add(row.id)
      return ids
    }
    const refresh = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        outdate(client, { queryKey: dbKeys.rowsOf(databaseId) })
        // Rows that come and go change the counts and sums too.
        outdate(client, { queryKey: dbKeys.summaries(databaseId) })
      }, 250)
    }
    return onLiveEvent((event) => {
      switch (event.type) {
        case 'properties.changed':
          if (event.databaseId === databaseId) refresh()
          // Rows of other databases name this one's rows in relations; their titles may have changed.
          else if (rowIds().has(event.pageId)) refresh()
          outdate(client, { queryKey: dbKeys.row(event.pageId) })
          outdate(client, { queryKey: dbKeys.log(event.pageId) })
          break
        case 'page.created':
        case 'page.deleted':
        case 'page.restored':
        case 'page.updated':
          if (event.parentId === databaseId || rowIds().has(event.pageId)) refresh()
          if (event.type === 'page.updated') outdate(client, { queryKey: dbKeys.row(event.pageId) })
          break
        case 'page.moved':
          if (event.parentId === databaseId || event.oldParentId === databaseId) refresh()
          break
        case 'database.changed':
          if (event.databaseId === databaseId) refresh()
          break
        case 'access.changed':
          refresh()
          break
      }
    })
  }, [client, databaseId])
}

// Changes ------------------------------------------------------------------------------------------------------------

/** Says why something was refused. `text` is what somebody typed for it, if no field holds it any more. */
export function notifyRefused(error: unknown, text?: string) {
  notifyFailed({
    title: i18next.t('databases.errors.refused'),
    message:
      error instanceof Error && errorKey(error) === 'errors.badRequest' ? error.message : i18next.t(errorKey(error)),
    text,
  })
}

const setsOf = (client: QueryClient, databaseId: string) =>
  client
    .getQueriesData<RowSet>({ queryKey: dbKeys.rowsOf(databaseId) })
    .flatMap(([key, set]) => (set ? [{ key, set }] : []))

/** The row as the screen shows it. */
function currentRow(client: QueryClient, databaseId: string, rowId: string): Row | undefined {
  for (const { set } of setsOf(client, databaseId)) {
    const row = set.rows.find((r) => r.id === rowId) ?? set.ahead?.rows.find((r) => r.id === rowId)
    if (row) return row
  }
  return client.getQueryData<RowResult>(dbKeys.row(rowId))?.row
}

/** Puts rows into every set that holds them, and into their own pages. A title that is being typed stays. */
function showRows(client: QueryClient, databaseId: string, rows: ReadonlyMap<string, Row>, refs: Partial<Refs> = {}) {
  const titled = (pageId: string) => {
    const typed = typedTitle(pageId)
    return typed && !typed.refused ? typed.text : undefined
  }
  for (const { key, set } of setsOf(client, databaseId)) {
    const next = mapRows(set, (row) => {
      const now = rows.get(row.id)
      return now ? withTitle({ ...now, childCount: row.childCount }, titled) : row
    })
    if (next !== set) client.setQueryData<RowSet>(key, { ...next, refs: mergeRefs(set.refs, refs) })
  }
  for (const [rowId, row] of rows)
    client.setQueryData<RowResult>(
      dbKeys.row(rowId),
      (single) => single && { ...single, ...mergeRefs(single, refs), row: withTitle(row, titled) },
    )
}

/** Loads the rows of a database again, everywhere. */
const reloadRows = (client: QueryClient, databaseId: string, rowIds: Iterable<string>) => {
  outdate(client, { queryKey: dbKeys.rowsOf(databaseId) })
  for (const rowId of rowIds) outdate(client, { queryKey: dbKeys.row(rowId) })
}

/**
 * Changes rows on the screen at once, then on the server. Trouble with the connection does not undo it: it is sent again
 * until the server has it. A refusal takes back this change only, and says why, with the text that was typed.
 */
async function change(
  client: QueryClient,
  databaseId: string,
  rows: ReadonlyMap<string, ChangeProperties>,
  send: () => Promise<RowResult | null>,
  refs?: Partial<Refs>,
): Promise<boolean> {
  const properties = client.getQueryData<Database>(dbKeys.database(databaseId))?.properties ?? []
  const text = [...rows.values()]
    .map((one) => typedText(properties, one))
    .filter(Boolean)
    .join('\n')
  const result = await sendRows(
    {
      databaseId,
      rows,
      text,
      send,
      current: (rowId) => currentRow(client, databaseId, rowId),
      show: (shown, more) => showRows(client, databaseId, shown, more),
      reload: () => reloadRows(client, databaseId, rows.keys()),
    },
    refs,
  )
  if (!result) return true
  if (result !== GIVEN_UP) notifyRefused(result, text)
  // What the rows hold now may be newer than what they held before.
  reloadRows(client, databaseId, rows.keys())
  return false
}

export function changeRow(
  client: QueryClient,
  databaseId: string,
  rowId: string,
  values: ChangeProperties,
  refs?: Partial<Refs>,
): Promise<boolean> {
  // The same for every attempt: the server makes the change once, also when an answer got lost.
  const key = newId()
  return change(client, databaseId, new Map([[rowId, values]]), () => dbApi.change(rowId, values, key), refs)
}

/**
 * A title typed into a cell. It goes the way of all typed titles (`title-saver.ts`): one request per page at a time, and
 * the newest text wins wherever it was typed. A refusal is told here, with the text, unless newer text follows.
 */
export function renameRow(client: QueryClient, databaseId: string, rowId: string, title: string): void {
  typeTitle(rowId, title, async (text, key) => {
    try {
      const page = await api.updatePage(rowId, { title: text }, key)
      client.setQueryData<Page>(keys.page(rowId), page)
    } catch (error) {
      if (isRefusal(error) && typedTitle(rowId)?.text === text) {
        dropTitle(rowId)
        notifyRefused(error, text)
        reloadRows(client, databaseId, [rowId])
      }
      throw error
    }
  })
  const row = currentRow(client, databaseId, rowId)
  if (row) showRows(client, databaseId, new Map([[rowId, row]]))
  void saveTitle(rowId)
}

/** Several rows at once, in one transaction per thousand rows. */
export async function bulkChange(
  client: QueryClient,
  databaseId: string,
  changes: { pageId: string; change: ChangeProperties }[],
): Promise<boolean> {
  if (changes.length === 0) return true
  const rows = new Map(changes.map((one) => [one.pageId, one.change]))
  let sent = 0
  // One key per thousand rows, the same for every attempt.
  const repeatKeys: string[] = []
  const ok = await change(client, databaseId, rows, async () => {
    for (; sent < changes.length; sent += 1000) {
      repeatKeys[sent] ??= newId()
      await dbApi.bulk(databaseId, { rows: changes.slice(sent, sent + 1000) }, repeatKeys[sent])
    }
    return null
  })
  void client.invalidateQueries({ queryKey: dbKeys.rowsOf(databaseId) })
  return ok
}

export async function deleteRows(client: QueryClient, databaseId: string, ids: string[]) {
  const gone = new Set(ids)
  const before = setsOf(client, databaseId).map(({ key, set }) => {
    const next = mapRows(set, (row) => (gone.has(row.id) ? null : row))
    if (next !== set) client.setQueryData<RowSet>(key, next)
    return { key, set, next }
  })
  try {
    for (let i = 0; i < ids.length; i += 1000)
      await dbApi.bulk(databaseId, { rows: ids.slice(i, i + 1000).map((pageId) => ({ pageId, delete: true })) })
    void client.invalidateQueries({ queryKey: keys.trash() })
    return true
  } catch (error) {
    // Only where nothing newer has arrived. The rows are loaded again in any case.
    for (const { key, set, next } of before)
      if (client.getQueryData<RowSet>(key) === next) client.setQueryData<RowSet>(key, set)
    outdate(client, { queryKey: dbKeys.rowsOf(databaseId) })
    notifyRefused(error)
    return false
  }
}

export const rowFromPage = (page: Page): Row => ({
  id: page.id,
  title: page.title,
  icon: page.icon,
  cover: page.cover,
  properties: page.properties,
  createdAt: page.createdAt,
  updatedAt: page.updatedAt,
})

/**
 * A new row, shown at once at the end of the set it was added to. If it cannot be created, the message offers the title,
 * unless `takeBack` has put it into the field again where it was typed.
 */
export async function createRow(
  client: QueryClient,
  database: { id: string; spaceId: string },
  input: {
    title?: string
    change?: ChangeProperties
    templateId?: string | null
    into?: RowSpec
    takeBack?(title: string): boolean
  },
): Promise<Page | null> {
  const id = newId()
  // Until the server has it, like everything else that is on its way.
  setUnsent(`new row:${id}`, { kind: 'cell', pageId: database.id, fate: 'sending', text: () => input.title ?? '' })
  try {
    const page = await dbApi.createRow({
      id,
      spaceId: database.spaceId,
      parentId: database.id,
      title: input.title ?? '',
      ...(input.change ? { properties: input.change } : {}),
      ...(input.templateId ? { templateId: input.templateId } : {}),
    })
    client.setQueryData(keys.page(page.id), page)
    void client.invalidateQueries({ queryKey: dbKeys.summaries(database.id) })
    if (input.into) {
      const key = dbKeys.rows(database.id, input.into)
      const set = client.getQueryData<RowSet>(key)
      if (set && !set.rows.some((r) => r.id === page.id))
        client.setQueryData<RowSet>(key, { ...set, rows: [...set.rows, rowFromPage(page)], total: set.total + 1 })
    }
    return page
  } catch (error) {
    const { title = '', takeBack } = input
    notifyRefused(error, title && takeBack?.(title) ? undefined : title)
    return null
  } finally {
    setUnsent(`new row:${id}`, null)
  }
}

// Personal changes of a view ------------------------------------------------------------------------------------------

export interface Draft {
  filter?: Filter | null
  sorts?: Sort[]
  search?: string
}

const STORE = 'twigpage.database-drafts'
const readDrafts = (): Record<string, Draft> => {
  try {
    return JSON.parse(sessionStorage.getItem(STORE) ?? '{}') as Record<string, Draft>
  } catch {
    return {}
  }
}

/**
 * Filters, sorts and search that somebody set without changing the view for everyone. Kept for the browser tab, so a
 * reload does not lose them, but nobody else sees them.
 */
export const useDrafts = create<{
  drafts: Record<string, Draft>
  set(viewId: string, draft: Draft): void
  reset(viewId: string): void
}>((set) => ({
  drafts: readDrafts(),
  set: (viewId, draft) =>
    set((state) => {
      const drafts = { ...state.drafts, [viewId]: { ...state.drafts[viewId], ...draft } }
      sessionStorage.setItem(STORE, JSON.stringify(drafts))
      return { drafts }
    }),
  reset: (viewId) =>
    set((state) => {
      const { [viewId]: _, ...drafts } = state.drafts
      sessionStorage.setItem(STORE, JSON.stringify(drafts))
      return { drafts }
    }),
}))

/** The person's own filter and sorts without what no longer fits. The same object if everything does. */
export function fittingDraft(draft: Draft | undefined, view: View, props: readonly Property[]): Draft | undefined {
  if (!draft) return draft
  const filter = draft.filter && fittingFilter(draft.filter, props, view.config.filter)
  const sorts = draft.sorts && fittingSorts(draft.sorts, props)
  return filter === draft.filter && sorts === draft.sorts ? draft : { ...draft, filter, sorts }
}

export const hasUnsaved = (draft: Draft | undefined): boolean =>
  Boolean(draft && (draft.filter !== undefined || draft.sorts !== undefined))

/** The view as the person sees it now: saved settings with their personal filter and sorts. */
export function effectiveConfig(view: View, draft: Draft | undefined): ViewConfig {
  return {
    ...view.config,
    filter: draft?.filter !== undefined ? draft.filter : view.config.filter,
    sorts: draft?.sorts !== undefined ? draft.sorts : view.config.sorts,
  }
}

export function specOf(view: View, draft: Draft | undefined): RowSpec {
  return {
    viewId: view.id,
    ...(draft?.filter !== undefined ? { filter: draft.filter } : {}),
    ...(draft?.sorts !== undefined ? { sorts: draft.sorts } : {}),
    ...(draft?.search ? { search: draft.search } : {}),
  }
}

export function updateDatabaseCache(client: QueryClient, id: string, update: (db: Database) => Database) {
  client.setQueryData<Database>(dbKeys.database(id), (db) => (db ? update(db) : db))
}
