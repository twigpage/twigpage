import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { ApiError } from '../../api/errors.ts'
import { toVersionError } from './api.ts'
import { createVersionStorage, waitForRemoteChange } from './storage.ts'

const pageId = '11111111-1111-4111-8111-111111111111'
const version = (id: string, minutesAgo: number, name: string | null = null) => ({
  id,
  pageId,
  createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  kind: name ? 'named' : 'auto',
  name,
  title: 'Page',
  icon: null,
  authors: [
    {
      user: { id: '00000000-0000-4000-8000-000000000001', name: 'Alex Example', kind: 'person', avatarUrl: null },
      agent: false,
    },
  ],
  sizeBytes: 120,
})
const v1 = '00000000-0000-4000-8000-0000000000a1'
const v2 = '00000000-0000-4000-8000-0000000000a2'
const v3 = '00000000-0000-4000-8000-0000000000a3'

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function mockFetch(handler: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: URL; init: RequestInit }[] = []
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, 'http://localhost')
    calls.push({ url, init })
    return handler(url, init)
  })
  return calls
}

afterEach(() => vi.unstubAllGlobals())

describe('version errors', () => {
  it('maps API errors to the versioning error types', () => {
    expect(toVersionError(new ApiError('network', '', 0))).toEqual({ type: 'network' })
    expect(toVersionError(new ApiError('forbidden', '', 403))).toEqual({ type: 'forbidden' })
    expect(toVersionError(new ApiError('unauthenticated', '', 401))).toEqual({ type: 'forbidden' })
    expect(toVersionError(new ApiError('not_found', '', 404))).toEqual({ type: 'not-found' })
    expect(toVersionError(new ApiError('conflict', '', 409))).toEqual({ type: 'conflict' })
    expect(toVersionError(new ApiError('internal', '', 500))).toEqual({ type: 'server', status: 500 })
  })

  it('leaves programming errors alone', () => {
    expect(toVersionError(new TypeError('bug'))).toBeNull()
  })
})

describe('version storage', () => {
  it('pages through the history with the server cursor', async () => {
    const calls = mockFetch((url) =>
      url.searchParams.get('cursor') === 'next-1'
        ? json(200, { items: [version(v3, 30)], nextCursor: null })
        : json(200, { items: [version(v1, 1, 'Release'), version(v2, 10)], nextCursor: 'next-1' }),
    )
    const storage = createVersionStorage(pageId, () => null)
    const first = await storage.list(new AbortController().signal)
    expect(first.ok && first.value.snapshots.map((s) => [s.id, s.name])).toEqual([
      [v1, 'Release'],
      [v2, undefined],
    ])
    expect(first.ok && first.value.nextCursor).toBe('next-1')
    expect(first.ok && first.value.snapshots[0]!.by).toEqual(['00000000-0000-4000-8000-000000000001'])
    const second = await storage.list(new AbortController().signal, 'next-1')
    expect(second.ok && second.value.snapshots.map((s) => s.id)).toEqual([v3])
    expect(second.ok && second.value.nextCursor).toBeUndefined()
    expect(calls.map((c) => c.url.pathname + c.url.search)).toEqual([
      `/api/v1/pages/${pageId}/versions`,
      `/api/v1/pages/${pageId}/versions?cursor=next-1`,
    ])
  })

  it('returns failures as values', async () => {
    mockFetch(() => json(404, { error: { code: 'not_found', message: 'Not found' } }))
    const storage = createVersionStorage(pageId, () => null)
    expect(await storage.list(new AbortController().signal)).toEqual({ ok: false, error: { type: 'not-found' } })
    expect(await storage.getContent(v1, new AbortController().signal)).toEqual({
      ok: false,
      error: { type: 'not-found' },
    })
  })

  it('reads the Yjs state of a version as bytes', async () => {
    const doc = new Y.Doc()
    doc.getXmlFragment('document').insert(0, [new Y.XmlElement('blockGroup')])
    const state = Y.encodeStateAsUpdate(doc)
    const calls = mockFetch(
      () =>
        new Response(state.slice().buffer, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        }),
    )
    const result = await createVersionStorage(pageId, () => null).getContent(v1, new AbortController().signal)
    expect(calls[0]!.url.pathname).toBe(`/api/v1/versions/${v1}/ydoc`)
    expect(result.ok && [...result.value]).toEqual([...state])
  })

  it('names, renames and clears names', async () => {
    const calls = mockFetch((url, init) =>
      url.pathname.endsWith('/versions')
        ? json(200, version(v1, 0, JSON.parse(String(init.body)).name))
        : json(200, version(v1, 0)),
    )
    const storage = createVersionStorage(pageId, () => null)
    const created = await storage.create!(new Uint8Array(), 'Release')
    expect(created.ok && created.value.name).toBe('Release')
    expect(await storage.rename!(v1, undefined)).toEqual({ ok: true, value: undefined })
    expect(calls.map((c) => [c.init.method, c.url.pathname, JSON.parse(String(c.init.body))])).toEqual([
      ['POST', `/api/v1/pages/${pageId}/versions`, { name: 'Release' }],
      ['PATCH', `/api/v1/versions/${v1}`, { name: null }],
    ])
  })

  it('counts a restore as done once the live document received the change', async () => {
    const live = new Y.Doc()
    let answered = false
    mockFetch(() => {
      // The server's change arrives shortly after its answer.
      setTimeout(() => live.getText('t').insert(0, 'restored'), 20)
      answered = true
      return json(200, { ok: true })
    })
    const started = Date.now()
    const result = await createVersionStorage(pageId, () => live).restore!(v1)
    expect(result).toEqual({ ok: true, value: undefined })
    expect(answered).toBe(true)
    expect(live.getText('t').toString()).toBe('restored')
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('does not wait for a change that already arrived', async () => {
    const live = new Y.Doc()
    const echo = waitForRemoteChange(live, 10_000)
    live.getText('t').insert(0, 'x')
    await expect(echo.done).resolves.toBeUndefined()
    echo.cancel()
  })

  it('stops waiting after the timeout when nothing changes', async () => {
    const echo = waitForRemoteChange(new Y.Doc(), 30)
    await expect(echo.done).resolves.toBeUndefined()
    echo.cancel()
  })
})
