import { fireEvent, render, screen } from '@testing-library/react'
import type { Group, Webhook } from '@twigpage/schema/api'
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { browserFeatures, cleanScreen, fakeServer, STALE, screenParts, settled } from '../../test/dialogs.tsx'
import { Groups } from './Groups.tsx'
import { Webhooks } from './Webhooks.tsx'

const id = (n: number) => `00000000-0000-7000-8000-00000000000${n}`
const team: Group = { id: id(1), name: 'Team', externalId: null, memberCount: 0 }
const hook: Webhook = {
  id: id(2),
  name: 'Chat',
  url: 'https://hooks.example.com/one',
  events: ['page.created'],
  scopeId: null,
  enabled: true,
  createdAt: '2030-01-01T00:00:00.000Z',
  lastSuccessAt: null,
  lastError: null,
  lastErrorAt: null,
  owner: null,
}

beforeAll(browserFeatures)
afterEach(cleanScreen)

/** What the server has. */
let groups: Group[]
let hooks: Webhook[]
let server: ReturnType<typeof fakeServer>
let parts: ReturnType<typeof screenParts>
beforeEach(() => {
  groups = [team]
  hooks = [hook]
  server = fakeServer((method, path) => {
    if (method !== 'GET') return undefined
    if (path === '/admin/groups') return groups
    if (path === '/webhooks') return hooks
    return []
  })
  parts = screenParts()
})

const show = async (page: React.ReactNode) => {
  render(<parts.Screen>{page}</parts.Screen>)
  await settled(() => {})
}
const input = (label: string | RegExp) => screen.getByLabelText(label) as HTMLInputElement
const type = (label: string | RegExp, value: string) => fireEvent.change(input(label), { target: { value } })
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

it('keeps what is typed into a group while it is saved, and offers to save it, too', async () => {
  await show(<Groups />)
  click('Edit: Team')
  type(/Group name/, 'Writers')
  click('Save')
  const change = await server.change('PATCH')
  expect(change.body).toEqual({ name: 'Writers' })
  type(/Group in the sign-in provider/, 'writers')
  await change.answer(200, { ...team, name: 'Writers' })
  expect(screen.getByText('Saved, except for what you have changed since')).toBeTruthy()
  expect(input(/Group name/).value).toBe('Writers')
  expect(input(/Group in the sign-in provider/).value).toBe('writers')
  click('Save')
  expect((await server.change('PATCH')).body).toEqual({ externalId: 'writers' })
})

it('changes a new group that was created while somebody went on typing, instead of creating another one', async () => {
  await show(<Groups />)
  click('New group')
  type(/Group name/, 'Writers')
  click('Save')
  const create = await server.change('POST')
  type(/Group name/, 'Writers and editors')
  await create.answer(200, { ...team, id: id(3), name: 'Writers' })
  expect(input(/Group name/).value).toBe('Writers and editors')
  click('Save')
  const change = await server.change('PATCH')
  expect(change.path).toBe(`/admin/groups/${id(3)}`)
  expect(change.body).toEqual({ name: 'Writers and editors' })
})

it('tells about a group that was not saved also when the dialog is closed by then', async () => {
  await show(<Groups />)
  click('New group')
  type(/Group name/, 'Writers')
  click('Save')
  const create = await server.change('POST')
  click('Cancel')
  await create.answer(409, { error: { code: 'conflict', message: 'Exists' } })
  expect(await screen.findByText('Not saved: Writers')).toBeTruthy()
})

it('keeps what is typed into a webhook while a refused change is on its way', async () => {
  await show(<Webhooks />)
  click('Edit: Chat')
  type(/Address/, 'https://hooks.example.com/two')
  click('Save')
  const change = await server.change('PATCH')
  expect(change.body).toMatchObject({ url: 'https://hooks.example.com/two', before: { url: hook.url } })
  type(/Name/, 'Team chat')
  hooks = [{ ...hook, enabled: false }]
  await change.answer(409, STALE)
  expect(screen.getByTestId('changed-meanwhile')).toBeTruthy()
  expect(input(/Name/).value).toBe('Team chat')
  expect(input(/Address/).value).toBe('https://hooks.example.com/two')
  expect(input(/Enabled/).checked).toBe(false)
})

it('tells about a webhook that was not saved also when the dialog is closed by then', async () => {
  await show(<Webhooks />)
  click('Edit: Chat')
  type(/Name/, 'Team chat')
  click('Save')
  const change = await server.change('PATCH')
  click('Cancel')
  await change.answer(409, STALE)
  expect(await screen.findByText('Not saved: Team chat')).toBeTruthy()
})
