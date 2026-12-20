import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { api } from './client.ts'
import { ApiError } from './errors.ts'
import { invalidationsFor, invalidator, outdate, startLiveEvents } from './live-events.ts'
import { keys } from './queries.ts'
import { session } from './session.ts'

const PAGE = '01a280af-e773-7b03-b574-86fa05e1b801'
const SPACE = '01a280af-e773-7b03-b574-86fa05e1b802'
const PARENT = '01a280af-e773-7b03-b574-86fa05e1b803'
const OTHER = '01a280af-e773-7b03-b574-86fa05e1b804'

describe('invalidationsFor', () => {
  it('refreshes the parent level when a page is created', () => {
    const list = invalidationsFor({ type: 'page.created', pageId: PAGE, spaceId: SPACE, parentId: PARENT })
    expect(list).toContainEqual(keys.children(SPACE, PARENT))
    expect(list).toContainEqual(keys.page(PAGE))
  })

  it('refreshes both the old and the new level after a move', () => {
    const list = invalidationsFor({
      type: 'page.moved',
      pageId: PAGE,
      spaceId: SPACE,
      parentId: null,
      oldSpaceId: OTHER,
      oldParentId: PARENT,
    })
    expect(list).toContainEqual(keys.children(SPACE, null))
    expect(list).toContainEqual(keys.children(OTHER, PARENT))
  })

  it('refreshes the trash and personal lists after a delete', () => {
    const list = invalidationsFor({ type: 'page.deleted', pageId: PAGE, spaceId: SPACE, parentId: null })
    expect(list).toContainEqual(keys.trash())
    expect(list).toContainEqual(keys.favorites())
    expect(list).toContainEqual(keys.recent())
  })

  it('refreshes everything that depends on access after a permission change', () => {
    const list = invalidationsFor({ type: 'access.changed' })
    expect(list).toContainEqual(keys.tree())
    expect(list).toContainEqual(keys.spaces())
    expect(list).toContainEqual(keys.searchAll())
    // A deleted space takes its pages out of these, and a restored one brings them back.
    expect(list).toContainEqual(keys.trash())
    expect(list).toContainEqual(keys.notifications())
  })

  it('refreshes the deleted spaces with the spaces', () => {
    const [spaces] = invalidationsFor({ type: 'space.changed', spaceId: 's' })
    expect(keys.deletedSpaces().slice(0, spaces!.length)).toEqual(spaces)
  })
})

describe('outdate', () => {
  it('loads again what is there, and once more what is still under way, but nothing else', async () => {
    const client = new QueryClient()
    const watch = (key: string[], answer: () => Promise<string>) => {
      const queryFn = vi.fn(answer)
      const stop = new QueryObserver(client, { queryKey: key, queryFn, staleTime: 60_000 }).subscribe(() => {})
      return { queryFn, stop }
    }
    const loaded = watch(['tree', 'loaded'], async () => 'a')
    const other = watch(['other'], async () => 'b')
    await vi.waitFor(() => expect(client.getQueryData(['tree', 'loaded'])).toBe('a'))
    const slow = Promise.withResolvers<string>()
    let asked = 0
    const underWay = watch(['tree', 'under way'], () => (asked++ === 0 ? slow.promise : Promise.resolve('new')))

    outdate(client, { queryKey: ['tree'] })
    const later = watch(['tree', 'later'], async () => 'c')
    await vi.waitFor(() => expect(client.getQueryData(['tree', 'later'])).toBe('c'))
    await vi.waitFor(() => expect(loaded.queryFn).toHaveBeenCalledTimes(2))
    expect(underWay.queryFn).toHaveBeenCalledTimes(1)
    slow.resolve('old')
    await vi.waitFor(() => expect(client.getQueryData(['tree', 'under way'])).toBe('new'))
    expect(underWay.queryFn).toHaveBeenCalledTimes(2)
    for (const { queryFn } of [later, other]) expect(queryFn).toHaveBeenCalledTimes(1)
    for (const { stop } of [loaded, other, underWay, later]) stop()
  })
})

describe('outdate after a failure', () => {
  it('does not start a failed first request again', async () => {
    const client = new QueryClient()
    const answer = Promise.withResolvers<string>()
    const queryFn = vi.fn(() => answer.promise)
    const observer = new QueryObserver(client, { queryKey: ['search'], queryFn, retry: false })
    const stop = observer.subscribe(() => {})
    outdate(client)
    answer.reject(new Error('unavailable'))
    await vi.waitFor(() => expect(observer.getCurrentResult().status).toBe('error'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(queryFn).toHaveBeenCalledTimes(1)
    expect(observer.getCurrentResult().status).toBe('error')
    stop()
  })
})

describe('startLiveEvents', () => {
  it('asks for what happened since the page was opened, and loads everything again only after a break', async () => {
    const sources: { url: string; onopen?: () => void }[] = []
    vi.stubGlobal(
      'EventSource',
      class {
        onopen?: () => void
        readonly url: string
        constructor(url: string) {
          this.url = url
          sources.push(this)
        }
        close() {}
      },
    )
    const client = new QueryClient()
    const queryFn = vi.fn(async () => 'me')
    const stop = new QueryObserver(client, { queryKey: ['me'], queryFn, staleTime: 60_000 }).subscribe(() => {})
    await vi.waitFor(() => expect(client.getQueryData(['me'])).toBe('me'))
    const end = startLiveEvents(client)
    const since = Number(new URL(sources[0]!.url, 'http://wiki.example.com').searchParams.get('since'))
    expect(since).toBeGreaterThan(0)
    expect(since).toBeLessThanOrEqual(Math.ceil(performance.now()))
    sources[0]!.onopen?.()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(queryFn).toHaveBeenCalledTimes(1)
    sources[0]!.onopen?.()
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2))
    end()
    stop()
    vi.unstubAllGlobals()
  })
})

describe('a refused event stream', () => {
  it('asks whether the session has ended, and only then says so', async () => {
    const sources: { readyState: number; onerror?: () => void }[] = []
    vi.stubGlobal(
      'EventSource',
      class {
        static readonly CLOSED = 2
        readyState = 1
        onerror?: () => void
        constructor() {
          sources.push(this)
        }
        close() {}
      },
    )
    const expired = vi.fn()
    const stopListening = session.onExpired(expired)
    const asked = vi.spyOn(api, 'me')
    const end = startLiveEvents(new QueryClient())
    const refuse = (readyState: number, error: ApiError) => {
      asked.mockRejectedValue(error)
      Object.assign(sources[0]!, { readyState })
      sources[0]!.onerror?.()
    }
    try {
      refuse(0, new ApiError('unauthenticated', 'Sign in', 401))
      expect(asked, 'the browser connects again by itself').not.toHaveBeenCalled()
      refuse(2, new ApiError('internal', 'The server restarts', 503))
      await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(1))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(expired).not.toHaveBeenCalled()
      refuse(2, new ApiError('unauthenticated', 'Sign in', 401))
      await vi.waitFor(() => expect(expired).toHaveBeenCalledTimes(1))
    } finally {
      end()
      stopListening()
      asked.mockRestore()
      session.renewed('')
      vi.unstubAllGlobals()
    }
  })
})

describe('invalidator', () => {
  it('loads a list once for thousands of events of one moment, and again for a later one', async () => {
    const client = new QueryClient()
    const queryFn = vi.fn(async () => 'rows')
    const stop = new QueryObserver(client, { queryKey: keys.database(PARENT), queryFn, staleTime: 60_000 }).subscribe(
      () => {},
    )
    await vi.waitFor(() => expect(client.getQueryData(keys.database(PARENT))).toBe('rows'))
    const invalidate = invalidator(client)
    const event = { type: 'properties.changed', pageId: PAGE, databaseId: PARENT } as const
    for (let i = 0; i < 3000; i++) invalidate({ ...event, pageId: `${PAGE.slice(0, -4)}${1000 + i}` })
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2))
    invalidate(event)
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(3))
    stop()
  })
})
