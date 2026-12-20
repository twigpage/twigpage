import { useQuery } from '@tanstack/react-query'
import { act, render, renderHook, screen } from '@testing-library/react'
import type { AccessInfo, GrantWithName, Role } from '@twigpage/schema/api'
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { browserFeatures, cleanScreen, fakeServer, STALE, screenParts, settled } from '../../test/dialogs.tsx'
import { api } from '../api/client.ts'
import { queries } from '../api/queries.ts'
import { useGrantDraft } from './useGrantDraft.ts'

const PAGE = '00000000-0000-7000-8000-0000000000aa'
const ids = { Ada: 1, Ben: 2, Cleo: 3, Dan: 4 }
type Name = keyof typeof ids
const subject = (name: Name) => ({ kind: 'user' as const, id: `00000000-0000-7000-8000-00000000000${ids[name]}` })
const grant = (name: Name, role: Role): GrantWithName => ({ subject: subject(name), role, name })
const access = (...grants: GrantWithName[]): AccessInfo => ({
  source: { kind: 'self', id: PAGE, title: 'Plan' },
  grants,
})

beforeAll(browserFeatures)
afterEach(cleanScreen)

let stored: AccessInfo | undefined
let server: ReturnType<typeof fakeServer>
let parts: ReturnType<typeof screenParts>
beforeEach(() => {
  stored = access(grant('Ada', 'full'), grant('Cleo', 'view'))
  server = fakeServer((method) => (method === 'GET' ? stored : undefined))
  parts = screenParts()
})

/** The hook as a dialog uses it. */
async function open() {
  const key = queries.access(PAGE).queryKey
  const { result, unmount } = renderHook(
    () => {
      const info = useQuery(queries.access(PAGE))
      const send = async (body: Parameters<typeof api.saveGrants>[1]) => {
        const saved = await api.saveGrants(PAGE, body)
        parts.client.setQueryData(key, saved)
        return saved
      }
      return useGrantDraft(PAGE, info, send, 'Plan')
    },
    { wrapper: parts.Screen },
  )
  await settled(() => {})
  const save = () => {
    let saving!: Promise<boolean>
    act(() => {
      saving = result.current.save()
    })
    return saving
  }
  const news = (info: AccessInfo) => {
    stored = info
    return settled(() => parts.client.invalidateQueries({ queryKey: key }))
  }
  const shown = () => result.current.draft!.grants.map((g) => `${g.name}: ${g.role}`)
  return { draft: result, save, close: unmount, news, shown }
}

it('tells about refused permissions also when the dialog is closed by then', async () => {
  const { draft, save, close } = await open()
  act(() => draft.current.remove(subject('Cleo')))
  const saving = save()
  const change = await server.change('PUT')
  close()
  render(null, { wrapper: parts.Screen })
  await change.answer(409, STALE)
  expect(await saving).toBe(false)
  expect(await screen.findByText('Not saved: Permissions of “Plan”')).toBeTruthy()
})

it('keeps what is changed while the refusal is on its way', async () => {
  const { draft, save, shown } = await open()
  act(() => draft.current.set(grant('Ben', 'view')))
  const saving = save()
  const change = await server.change('PUT')
  act(() => draft.current.set(grant('Ben', 'edit')))
  stored = access(grant('Ada', 'full'), grant('Cleo', 'comment'))
  await change.answer(409, STALE)
  expect(await saving).toBe(false)
  expect(shown()).toEqual(['Ada: full', 'Cleo: comment', 'Ben: edit'])
  expect(draft.current.draft!.overtaken).toBe(true)
})

it('stays with what is changed while the saving is under way, also when the news about it come first', async () => {
  const { draft, save, news, shown } = await open()
  act(() => draft.current.set(grant('Ben', 'view')))
  const saving = save()
  const change = await server.change('PUT')
  act(() => draft.current.remove(subject('Ben')))
  const saved = access(grant('Ada', 'full'), grant('Cleo', 'view'), grant('Ben', 'view'))
  await news(saved)
  expect(shown()).toEqual(['Ada: full', 'Cleo: view'])
  await change.answer(200, saved)
  expect(await saving).toBe(false)
  // Ben is on the server now, and not in the list: there is something left to save.
  expect(shown()).toEqual(['Ada: full', 'Cleo: view'])
  expect(draft.current.draft).toMatchObject({ base: saved, overtaken: false })
  expect(screen.getByText('Saved, except for what you have changed since')).toBeTruthy()
  // Others go on from there.
  await news(access(...saved.grants, grant('Dan', 'view')))
  expect(shown()).toEqual(['Ada: full', 'Cleo: view', 'Dan: view'])
})

it('takes over the news that came while a change failed for another reason', async () => {
  const { draft, save, news, shown } = await open()
  act(() => draft.current.set(grant('Ben', 'view')))
  const saving = save()
  const change = await server.change('PUT')
  await news(access(grant('Ada', 'full'), grant('Cleo', 'view'), grant('Dan', 'view')))
  await change.answer(500, { error: { code: 'internal', message: 'Broken' } })
  expect(await saving).toBe(false)
  expect(shown()).toEqual(['Ada: full', 'Cleo: view', 'Dan: view', 'Ben: view'])
  expect(screen.getByText('Something went wrong. Please try again.')).toBeTruthy()
})

it('says so when the new state cannot be loaded, instead of showing the old one as new', async () => {
  const { draft, save, shown } = await open()
  act(() => draft.current.set(grant('Ben', 'view')))
  const saving = save()
  const change = await server.change('PUT')
  fakeServer(() => ({ not: 'what was asked for' }))
  await change.answer(409, STALE)
  expect(await saving).toBe(false)
  expect(shown()).toEqual(['Ada: full', 'Cleo: view', 'Ben: view'])
  expect(draft.current.draft!.overtaken).toBe(false)
  expect(screen.getByText('Somebody else changed this at the same time. Please try again.')).toBeTruthy()
})
