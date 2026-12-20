import { notifications } from '@mantine/notifications'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bodyOf, calls, DB, database, fakeServer, ME, prop, ROW, row, setAuto } from '../../test/fake-server.ts'
import '../i18n/index.ts'
import { api } from '../api/client.ts'
import { ApiError } from '../api/errors.ts'
import { session } from '../api/session.ts'
import { allUnsent, forgetUnsent } from '../lib/unsent.ts'
import { saveTitle, typeTitle } from '../page/title-saver.ts'
import { changeRow, dbKeys, type RowSet, renameRow, rowSetQuery, updateDatabaseCache } from './data.ts'

const spec = { viewId: null }
type Notes = { set: { notes: string } }
const result = (r: ReturnType<typeof row>) => ({
  rows: [r],
  nextCursor: null,
  total: 1,
  pages: {},
  users: {},
  files: {},
})
const single = (r: ReturnType<typeof row>) => ({ row: r, pages: {}, users: {}, files: {} })
let client: QueryClient
let stop = () => {}
/** The server holds `r`; the rows are loaded again. */
const load = (r: ReturnType<typeof row>) => {
  setAuto((call) => (call.path.endsWith('/query') ? [200, result(r)] : undefined))
  return client.fetchQuery({ ...rowSetQuery(client, DB, spec), staleTime: 0 }).then(observe)
}
/** A table on the screen. */
const observe = () => {
  stop()
  stop = new QueryObserver(client, rowSetQuery(client, DB, spec)).subscribe(() => {})
}
const shown = () => client.getQueryData<RowSet>(dbKeys.rows(DB, spec))!.rows[0]!
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  fakeServer()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(dbKeys.database(DB), database([prop('notes', 'text'), prop('owner1', 'text')]))
})
afterEach(() => {
  stop()
  stop = () => {}
  forgetUnsent()
  vi.useRealTimers()
})

describe('row changes', () => {
  it('a late answer does not bring back what somebody else has changed since', async () => {
    await load(row({ notes: 'old', owner1: 'Ann' }))
    void changeRow(client, DB, ROW, { set: { notes: 'mine' } })
    await tick()
    const patch = calls.find((c) => c.method === 'PATCH')!
    // The server has saved mine, then Ben changes both cells; the live event loads the rows again.
    await load(row({ notes: 'ben newer', owner1: 'Ben' }, 2))
    patch.answer(200, single(row({ notes: 'mine', owner1: 'Ann' }, 1)))
    await tick(2000)
    expect(allUnsent()).toEqual([])
    expect(shown().properties).toEqual({ notes: 'ben newer', owner1: 'Ben' })
  })

  it('rows that were being loaded when the answer came are loaded again', async () => {
    await load(row({ notes: 'old', owner1: 'Ann' }))
    void changeRow(client, DB, ROW, { set: { notes: 'mine' } })
    await tick()
    const patch = calls.find((c) => c.method === 'PATCH')!
    setAuto(() => undefined)
    const loading = client.fetchQuery({ ...rowSetQuery(client, DB, spec), staleTime: 0 })
    await tick()
    const query = calls.findLast((c) => c.path.endsWith('/query'))!
    patch.answer(200, single(row({ notes: 'mine', owner1: 'Ann' }, 1)))
    await tick()
    // Ben has changed the row after mine; the rows requested before the answer arrive after it.
    setAuto((c) =>
      c.path.endsWith('/query') ? [200, result(row({ notes: 'ben newer', owner1: 'Ben' }, 2))] : undefined,
    )
    query.answer(200, result(row({ notes: 'ben newer', owner1: 'Ben' }, 2)))
    await loading
    await tick(1000)
    expect(shown().properties).toEqual({ notes: 'ben newer', owner1: 'Ben' })
  })

  it('offers the typed text for copying when its property was deleted meanwhile', async () => {
    const show = vi.spyOn(notifications, 'show').mockReturnValue('x')
    await load(row({ notes: 'old' }))
    // Somebody else has deleted the column; the live event has loaded the database.
    updateDatabaseCache(client, DB, (db) => ({ ...db, properties: db.properties.filter((p) => p.id !== 'notes') }))
    setAuto((c) =>
      c.method === 'PATCH' ? [400, { error: { code: 'bad_request', message: 'Unknown property notes' } }] : undefined,
    )
    void changeRow(client, DB, ROW, { set: { notes: 'Ten lines I typed' } })
    await tick()
    expect(show).toHaveBeenCalledTimes(1)
    // The message with the text stays.
    expect(show.mock.calls[0]![0].autoClose).toBe(false)
  })

  it('sends a change again with the same key, so the server does not make it twice', async () => {
    await load(row({ notes: 'old' }))
    let stored = 'old'
    const keys = new Set<string | null>()
    let lost = true
    setAuto((c) => {
      if (c.method !== 'PATCH') return undefined
      if (!c.key || !keys.has(c.key)) stored = bodyOf<Notes>(c).set.notes
      keys.add(c.key)
      // Saved, but the first answer never arrives.
      if (lost) {
        lost = false
        return 'fail'
      }
      return [200, single(row({ notes: stored }, 3))]
    })
    void changeRow(client, DB, ROW, { set: { notes: 'mine' } })
    await tick(1000)
    expect(stored).toBe('mine')
    stored = 'ben newer'
    await tick(6000)
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(2)
    expect(stored).toBe('ben newer')
  })

  it('does not send again what the person gave up when signing out', async () => {
    await load(row({ notes: 'old' }))
    setAuto((c) => (c.method === 'PATCH' ? 'fail' : undefined))
    void changeRow(client, DB, ROW, { set: { notes: 'given up' } })
    await tick(100)
    forgetUnsent()
    // The sign-out itself fails as well (no connection): the app stays open.
    const before = calls.filter((c) => c.method === 'PATCH').length
    setAuto((c) => (c.method === 'PATCH' ? [200, single(row({ notes: 'given up' }, 1))] : undefined))
    await tick(6000)
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(before)
    expect(allUnsent()).toEqual([])
  })
})

describe('row titles', () => {
  it('the newer title from the page wins over the older one from the cell', async () => {
    await load(row({}))
    let stored = 'Row'
    let first = true
    setAuto((c) => {
      if (c.method !== 'PATCH' || c.path !== `/pages/${ROW}`) return undefined
      if (first) {
        first = false
        return [503, { error: { code: 'unavailable', message: 'down' } }]
      }
      stored = bodyOf<{ title: string }>(c).title
      return [200, {}]
    })
    renameRow(client, DB, ROW, 'Older, from the cell')
    await tick(1000)
    expect(shown().title).toBe('Older, from the cell')
    typeTitle(ROW, 'Newer, from the page', (title) =>
      api.updatePage(ROW, { title }).catch((e) => {
        if (e instanceof ApiError && e.code === 'invalid_response') return
        throw e
      }),
    )
    await saveTitle(ROW)
    expect(stored).toBe('Newer, from the page')
    await tick(6000)
    expect(stored).toBe('Newer, from the page')
  })

  it('a title is sent again with the same key, a newer one with another', async () => {
    await load(row({}))
    setAuto((c) => (c.method === 'PATCH' ? 'fail' : undefined))
    renameRow(client, DB, ROW, 'First')
    await tick(6000)
    renameRow(client, DB, ROW, 'Second')
    await tick(6000)
    const sent = calls.filter((c) => c.method === 'PATCH').map((c) => [bodyOf<{ title: string }>(c).title, c.key])
    expect(sent.length).toBeGreaterThan(2)
    expect(new Set(sent.filter(([title]) => title === 'First').map(([, key]) => key)).size).toBe(1)
    expect(sent.at(-1)![1]).not.toBe(sent[0]![1])
  })

  it('a title typed into a cell stays while the rows are loaded again', async () => {
    await load(row({}))
    renameRow(client, DB, ROW, 'New title')
    await tick()
    await load(row({}))
    expect(shown().title).toBe('New title')
    calls.find((c) => c.method === 'PATCH')!.fail()
  })
})

describe('signing in again in another tab', () => {
  const OTHER = '00000000-0000-7000-8000-0000000000b1'
  const me = (id: string, csrfToken: string) => ({
    user: { id, name: 'Ada', kind: 'person', avatarUrl: null },
    email: null,
    isAdmin: false,
    settings: { locale: null, theme: 'system', email: [] },
    csrfToken,
  })
  /** The server knows the token of the new session only. */
  const server = (person: string) => {
    let stored = 'old'
    setAuto((c) => {
      if (c.path === '/me') return [200, me(person, 'new')]
      if (c.method !== 'PATCH') return undefined
      if (c.csrf !== 'new') return [403, { error: { code: 'forbidden', message: 'Security token is missing.' } }]
      stored = bodyOf<Notes>(c).set.notes
      return [200, single(row({ notes: stored }, 1))]
    })
    return () => stored
  }
  beforeEach(() => session.signedIn(ME, 'old'))
  afterEach(() => session.renewed(''))

  it('sends a change with the new security token of the same person', async () => {
    await load(row({ notes: 'old' }))
    const stored = server(ME)
    const saved = changeRow(client, DB, ROW, { set: { notes: 'mine' } })
    await tick()
    expect(await saved).toBe(true)
    expect(stored()).toBe('mine')
  })

  it('sends nothing as somebody else, and keeps the text for copying', async () => {
    await load(row({ notes: 'old' }))
    const stored = server(OTHER)
    void changeRow(client, DB, ROW, { set: { notes: 'mine' } })
    await tick(6000)
    expect(stored()).toBe('old')
    expect({ ended: session.ended, byOther: session.byOther }).toEqual({ ended: true, byOther: true })
    expect(allUnsent().map((one) => one.text?.(client))).toEqual(['mine'])
  })
})
