import { MantineProvider } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ChangeProperties, Me, Property, Row } from '@twigpage/schema/api'
import { type ReactNode, useState } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { browserFeatures } from '../../../test/dialogs.tsx'
import {
  at,
  beforeUnloadAsks,
  bodyOf,
  calls,
  DB,
  database,
  fakeServer,
  ME,
  prop,
  row,
  SPACE,
  setAuto,
} from '../../../test/fake-server.ts'
import { keys } from '../../api/queries.ts'
import { CurrentUserContext } from '../../app/current-user.ts'
import { allUnsent, forgetUnsent } from '../../lib/unsent.ts'
import { dbKeys } from '../data.ts'
import { applyChange, type CellValue } from '../model/values.ts'
import { ValueEditor } from './editors.tsx'

let client: QueryClient
const options = [
  { id: 'high0001', name: 'High', color: 'red' },
  { id: 'low00001', name: 'Low', color: 'gray' },
]
const me = { user: { id: ME, name: 'Ada', kind: 'person', avatarUrl: null } } as Me
const All = ({ children }: { children: ReactNode }) => (
  <MantineProvider env="test">
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <CurrentUserContext value={me}>{children}</CurrentUserContext>
      </MemoryRouter>
    </QueryClientProvider>
  </MantineProvider>
)
const settle = async (ms = 0) => {
  for (let i = 0; i < 10; i++) await act(() => vi.advanceTimersByTimeAsync(ms / 10))
}
const value = () => screen.getByTestId('value').textContent

/** A cell with its editor: shows what was chosen, like the table. */
function Cell({ p, start = {}, log }: { p: Property; start?: Record<string, CellValue>; log?: ChangeProperties[] }) {
  const [values, setValues] = useState(start)
  const [open, setOpen] = useState(true)
  return (
    <>
      <output data-testid="value">{JSON.stringify(values[p.id] ?? null)}</output>
      {open && (
        <ValueEditor
          prop={p}
          row={row(values as Row['properties'])}
          refs={{ pages: {}, users: {}, files: {} }}
          databaseId={DB}
          onChange={(c) => {
            log?.push(c)
            setValues((v) => applyChange(v, c))
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

beforeAll(browserFeatures)
beforeEach(() => {
  vi.useFakeTimers()
  fakeServer()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.spyOn(notifications, 'show').mockReturnValue('x')
})
afterEach(() => {
  cleanup()
  forgetUnsent()
  vi.useRealTimers()
})

it('a new option that arrives late does not replace the option chosen after it', async () => {
  const p = prop('prio', 'select', { options })
  client.setQueryData(dbKeys.database(DB), database([p]))
  render(
    <All>
      <Cell p={p} />
    </All>,
  )
  fireEvent.change(screen.getByTestId('option-search'), { target: { value: 'Medium' } })
  fireEvent.keyDown(screen.getByTestId('option-search'), { key: 'Enter' })
  // The server is slow; meanwhile the new option counts as unsent.
  await settle(2000)
  expect(allUnsent().map((one) => one.text?.(client))).toEqual(['Medium'])
  fireEvent.change(screen.getByTestId('option-search'), { target: { value: '' } })
  fireEvent.click(screen.getByRole('option', { name: /High/ }))
  expect(value()).toBe('"high0001"')
  const patch = calls.find((c) => c.method === 'PATCH')!
  patch.answer(200, { ...p, config: bodyOf<{ definition: { config: object } }>(patch).definition.config })
  await settle(10)
  expect(value()).toBe('"high0001"')
  expect(allUnsent()).toEqual([])
})

it('Tab takes the highlighted option instead of dropping what was typed', async () => {
  const p = prop('prio', 'select', { options })
  render(
    <All>
      <Cell p={p} />
    </All>,
  )
  fireEvent.change(screen.getByTestId('option-search'), { target: { value: 'hig' } })
  fireEvent.keyDown(screen.getByTestId('option-search'), { key: 'Tab' })
  await settle(100)
  expect(screen.queryByTestId('option-search')).toBeNull()
  expect(value()).toBe('"high0001"')
})

it('the own choice is not announced as a change by somebody else', async () => {
  const p = prop('tags', 'multi_select', { options })
  const mine = { field: 'tags', author: { user: { id: ME, name: 'Ada' }, agent: false } }
  setAuto((c) => (c.path.includes('/property-log') ? [200, { items: [mine], nextCursor: null }] : undefined))
  render(
    <All>
      <Cell p={p} />
    </All>,
  )
  fireEvent.click(screen.getByRole('option', { name: /High/ }))
  await settle(50)
  expect(screen.queryByTestId('edited-meanwhile')).toBeNull()
})

it('a file on its way into a cell counts as unsent, also when the editor is closed', async () => {
  const p = prop('docs', 'files')
  const { unmount } = render(
    <All>
      <Cell p={p} />
    </All>,
  )
  const input = document.querySelector('input[type=file]')!
  fireEvent.change(input, { target: { files: [new File(['x'], 'contract.pdf')] } })
  await settle()
  unmount()
  await settle()
  expect(calls.some((c) => c.method === 'POST')).toBe(true)
  expect({ unsent: allUnsent().length, asks: beforeUnloadAsks() }).toEqual({ unsent: 1, asks: true })
})

it('a time typed in the open date editor counts as unsent', async () => {
  const p = prop('due1', 'date', { withTime: true, withEnd: false })
  const log: ChangeProperties[] = []
  render(
    <All>
      <Cell p={p} start={{ due1: { start: '2030-01-05T09:00:00Z', end: null } }} log={log} />
    </All>,
  )
  fireEvent.change(document.querySelector('input[type=time]')!, { target: { value: '17:45' } })
  await settle(100)
  expect({ saved: log.length, unsent: allUnsent().length, asks: beforeUnloadAsks() }).toEqual({
    saved: 0,
    unsent: 1,
    asks: true,
  })
})

it('a day picked again is sent again, so a refused date can be tried once more', async () => {
  const p = prop('due1', 'date', { withTime: false, withEnd: false })
  const log: ChangeProperties[] = []
  render(
    <All>
      <Cell p={p} start={{ due1: { start: '2030-01-05', end: null } }} log={log} />
    </All>,
  )
  const day = () => document.querySelector<HTMLElement>('[data-selected]')!
  fireEvent.click(day())
  fireEvent.click(day())
  await settle()
  expect(log).toHaveLength(2)
})

const OTHER = '00000000-0000-7000-8000-0000000000b1'
const PICK = '00000000-0000-7000-8000-0000000000b2'
it('a row created late for a single relation does not replace the one picked after it', async () => {
  const page = (id: string, title: string) => ({
    id,
    spaceId: SPACE,
    parentId: OTHER,
    kind: 'page',
    title,
    icon: null,
    cover: null,
    role: 'full',
    restricted: false,
    deletedAt: null,
    createdAt: at(0),
    updatedAt: at(0),
    databaseId: OTHER,
    properties: {},
    fullWidth: false,
    linkOnly: false,
    breadcrumbs: [],
    createdBy: { user: null, agent: false },
    updatedBy: { user: null, agent: false },
    verification: null,
    favorite: false,
    watching: false,
    openThreads: 0,
    isTemplate: false,
    sourceUrl: null,
    locked: false,
    publishing: null,
  })
  client.setQueryDefaults(keys.page(OTHER), { staleTime: Number.POSITIVE_INFINITY })
  client.setQueryData(keys.page(OTHER), { ...page(OTHER, 'Customers'), kind: 'database' })
  const existing = { ...row({}), id: PICK, title: 'Existing Ltd' }
  setAuto((c) =>
    c.path.endsWith('/query')
      ? [200, { rows: [existing], nextCursor: null, total: 1, pages: {}, users: {}, files: {} }]
      : undefined,
  )
  const p = prop('cust', 'relation', { databaseId: OTHER, inverseId: null, single: true, role: null })
  render(
    <All>
      <Cell p={p} />
    </All>,
  )
  await settle(500)
  fireEvent.change(screen.getByTestId('editor-search'), { target: { value: 'New Ltd' } })
  await settle(500)
  fireEvent.click(screen.getByTestId('editor-extra'))
  await settle(2000)
  expect(allUnsent().map((one) => one.text?.(client))).toEqual(['New Ltd'])
  fireEvent.click(screen.getByRole('option', { name: /Existing Ltd/ }))
  expect(value()).toBe(JSON.stringify([PICK]))
  const post = calls.find((c) => c.method === 'POST' && c.path === '/pages')!
  post.answer(200, page(bodyOf<{ id: string }>(post).id, 'New Ltd'))
  await settle(100)
  expect(value()).toBe(JSON.stringify([PICK]))
  expect(allUnsent()).toEqual([])
})
