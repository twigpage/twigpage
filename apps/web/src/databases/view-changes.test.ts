import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { type View, ViewConfig } from '@twigpage/schema/api'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { calls, DB, database, fakeServer, setAuto, VIEW } from '../../test/fake-server.ts'
import { databaseQuery, dbKeys } from './data.ts'
import { changeView } from './view-changes.ts'

let client: QueryClient
let stop = () => {}
const view = (config: Partial<ViewConfig>): View => ({
  id: VIEW,
  databaseId: DB,
  name: 'V',
  type: 'table',
  config: ViewConfig.parse(config),
})
/** The server holds `v`; the database is loaded again. */
const load = (v: View) => {
  setAuto((c) => (c.method === 'GET' ? [200, { ...database([]), views: [v] }] : undefined))
  return client.fetchQuery({ ...databaseQuery(DB), staleTime: 0 }).then(() => {
    // On the screen.
    stop()
    stop = new QueryObserver(client, databaseQuery(DB)).subscribe(() => {})
  })
}
const config = () => client.getQueryData<{ views: View[] }>(dbKeys.database(DB))!.views[0]!.config

beforeEach(() => {
  vi.useFakeTimers()
  fakeServer()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})
afterEach(() => {
  stop()
  stop = () => {}
  vi.useRealTimers()
})

it('a late answer of a change of a view does not bring back what somebody else has changed since', async () => {
  await load(view({}))
  void changeView(client, DB, VIEW, { config: { cardSize: 'large' } })
  await vi.advanceTimersByTimeAsync(0)
  // Ben has changed the view after mine; the live event has loaded it again.
  await load(view({ cardSize: 'large', hideEmptyGroups: true }))
  const loads = calls.filter((c) => c.method === 'GET').length
  calls.find((c) => c.method === 'PATCH')!.answer(200, view({ cardSize: 'large' }))
  await vi.advanceTimersByTimeAsync(1000)
  expect({ cardSize: config().cardSize, hideEmptyGroups: config().hideEmptyGroups }).toEqual({
    cardSize: 'large',
    hideEmptyGroups: true,
  })
  // Loaded again, because neither the answer nor the loaded view could be trusted.
  expect(calls.filter((c) => c.method === 'GET').length).toBeGreaterThan(loads)
})
