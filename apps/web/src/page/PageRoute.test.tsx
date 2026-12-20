import { MantineProvider } from '@mantine/core'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import type { Page } from '@twigpage/schema/api'
import { createBrowserRouter, RouterProvider } from 'react-router'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import '../i18n/index.ts'
import { ApiError } from '../api/errors.ts'
import { keys, queries } from '../api/queries.ts'
import { PageRoute, SlugRoute } from './PageRoute.tsx'

const PLAN = '0193a5b2-7c41-7d2e-9f3a-1b2c3d4e5f60'
const NOTES = '0193a5b2-7c41-7d2e-9f3a-aaaaaaaaaaaa'
const SOURCE = '0190a1b2aaaa7bbb8cccddddeeeeffff'

const pages = new Map<string, Page>()
const bySource = new Map<string, string>()
const asked: string[] = []
vi.mock('../api/client.ts', () => ({
  api: {
    page: async (id: string) => {
      asked.push(id)
      const page = pages.get(id)
      if (!page) throw new ApiError('not_found', 'Not found', 404)
      return page
    },
    pageBySource: async (sourceId: string) => {
      const page = pages.get(bySource.get(sourceId) ?? '')
      if (!page) throw new ApiError('not_found', 'Not found', 404)
      return page
    },
  },
}))
// The page itself has its own tests. Here it only loads the page, like the real one, and says which one it shows.
vi.mock('./PageView.tsx', () => ({
  PageView: ({ pageId }: { pageId: string }) => {
    const page = useQuery(queries.page(pageId))
    return <div data-testid="shown">{page.isError ? 'missing' : `${pageId}: ${page.data?.title ?? '…'}`}</div>
  },
}))

beforeAll(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia
})

const page = (id: string, title: string) => ({ id, title, kind: 'page' }) as unknown as Page
let client: QueryClient
const routers: { dispose(): void }[] = []
beforeEach(() => {
  pages.clear()
  bySource.clear()
  asked.length = 0
  pages.set(PLAN, page(PLAN, 'Plan for the week'))
  pages.set(NOTES, page(NOTES, 'Notes'))
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})
afterEach(() => {
  cleanup()
  for (const router of routers.splice(0)) router.dispose()
})

/** Opens an address in the app the way a browser does, coming from another place of the app. */
async function open(to: string, state?: unknown) {
  window.history.replaceState(null, '', '/start')
  const router = createBrowserRouter([
    { path: '/start', element: <div>Start</div> },
    { path: '/p/:segment', element: <PageRoute /> },
    { path: '/:segment', element: <SlugRoute /> },
  ])
  routers.push(router)
  render(
    <MantineProvider>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </MantineProvider>,
  )
  const moves: string[] = []
  router.subscribe((now) => moves.push(`${now.historyAction} ${now.location.pathname}`))
  const address = () => `${window.location.pathname}${window.location.search}${window.location.hash}`
  await act(async () => {
    await router.navigate(to, { state })
  })
  return { router, moves, address }
}

const rename = async (id: string, title: string) => {
  await act(async () => {
    pages.set(id, page(id, title))
    client.setQueryData(keys.page(id), pages.get(id))
  })
}
const pause = async (ms: number) => {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, ms))
  })
}

describe('the address of a page', () => {
  it('gets the title of the page when a link came without one', async () => {
    const { address, router } = await open(`/p/${PLAN}`)
    await waitFor(() => expect(address()).toBe(`/p/plan-for-the-week-${PLAN}`))
    expect(screen.getByTestId('shown').textContent).toBe(`${PLAN}: Plan for the week`)
    // The entry is replaced: Back leads to where the person came from, not to the same page again.
    await act(async () => {
      await router.navigate(-1)
    })
    await waitFor(() => expect(address()).toBe('/start'))
  })

  it('opens the page of the id, whatever title the link has, and puts the title right', async () => {
    const { address } = await open(`/p/a-title-from-last-year-${PLAN}?view=v1#block-7`)
    expect((await screen.findByTestId('shown')).textContent).toContain(PLAN)
    await waitFor(() => expect(address()).toBe(`/p/plan-for-the-week-${PLAN}?view=v1#block-7`))
    expect(asked).toEqual([PLAN])
  })

  it('opens the right page when the title in the link belongs to another page', async () => {
    const { address } = await open(`/p/notes-${PLAN}`)
    await waitFor(() => expect(address()).toBe(`/p/plan-for-the-week-${PLAN}`))
    expect(screen.getByTestId('shown').textContent).toBe(`${PLAN}: Plan for the week`)
  })

  it('stays as it is when it is right already', async () => {
    const { address, moves } = await open(`/p/plan-for-the-week-${PLAN}`)
    await screen.findByText(`${PLAN}: Plan for the week`)
    await pause(500)
    expect(address()).toBe(`/p/plan-for-the-week-${PLAN}`)
    expect(moves).toEqual([`PUSH /p/plan-for-the-week-${PLAN}`])
  })

  it('is the id alone for a page without a title', async () => {
    pages.set(PLAN, page(PLAN, ''))
    const { address } = await open(`/p/once-it-had-a-title-${PLAN}`)
    await waitFor(() => expect(address()).toBe(`/p/${PLAN}`))
  })

  it('follows the title when the page is renamed, after a pause and in one step', async () => {
    const { address, moves, router } = await open(`/p/plan-for-the-week-${PLAN}`, { focusTitle: true })
    await screen.findByText(`${PLAN}: Plan for the week`)
    moves.length = 0
    for (const title of ['R', 'Ro', 'Roa', 'Road', 'Roadmap']) {
      await rename(PLAN, title)
      await pause(40)
    }
    // Somebody is still typing: nothing has moved yet.
    expect(moves).toEqual([])
    await waitFor(() => expect(address()).toBe(`/p/roadmap-${PLAN}`))
    expect(moves).toEqual([`REPLACE /p/roadmap-${PLAN}`])
    // What the page was opened with stays, and the page was neither closed nor loaded again.
    expect(router.state.location.state).toEqual({ focusTitle: true })
    expect(asked).toEqual([PLAN])
  })

  it('does not bring somebody back who went to another page right after renaming', async () => {
    const { address, router } = await open(`/p/plan-for-the-week-${PLAN}`)
    await screen.findByText(`${PLAN}: Plan for the week`)
    await rename(PLAN, 'Roadmap')
    await act(async () => {
      await router.navigate(`/p/notes-${NOTES}`)
    })
    await pause(600)
    expect(address()).toBe(`/p/notes-${NOTES}`)
    expect(screen.getByTestId('shown').textContent).toBe(`${NOTES}: Notes`)
  })

  it('does not bring somebody back whose click came in the moment the pause ended', async () => {
    const { address, moves, router } = await open(`/p/plan-for-the-week-${PLAN}`)
    await screen.findByText(`${PLAN}: Plan for the week`)
    moves.length = 0
    // Only the pause is under control of the test; everything else runs as usual.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await rename(PLAN, 'Roadmap')
      // The new title reaches the screen, and the pause starts.
      await act(async () => {
        vi.advanceTimersByTime(1)
      })
      expect(screen.getByTestId('shown').textContent).toBe(`${PLAN}: Roadmap`)
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      // The router has gone to the other page, but the screen has not shown it yet: the pause of the old page ends now.
      const going = router.navigate(`/p/notes-${NOTES}`)
      expect(address()).toBe(`/p/notes-${NOTES}`)
      vi.advanceTimersByTime(1000)
      vi.useRealTimers()
      await act(async () => {
        await going
      })
    } finally {
      vi.useRealTimers()
    }
    await pause(600)
    expect(address()).toBe(`/p/notes-${NOTES}`)
    expect(moves).toEqual([`PUSH /p/notes-${NOTES}`])
    expect(screen.getByTestId('shown').textContent).toBe(`${NOTES}: Notes`)
  })

  it('keeps the view somebody chose in the moment the address follows the title', async () => {
    const { address, router } = await open(`/p/plan-for-the-week-${PLAN}?view=first`)
    await screen.findByText(`${PLAN}: Plan for the week`)
    await rename(PLAN, 'Roadmap')
    await act(async () => {
      await router.navigate(`/p/plan-for-the-week-${PLAN}?view=second`, { replace: true })
    })
    await waitFor(() => expect(address()).toBe(`/p/roadmap-${PLAN}?view=second`))
  })

  it('keeps what the link says when the page cannot be shown', async () => {
    const { address } = await open(`/p/secret-plan-0193a5b2-7c41-7d2e-9f3a-000000000000`)
    await screen.findByText('missing')
    await pause(100)
    expect(address()).toBe('/p/secret-plan-0193a5b2-7c41-7d2e-9f3a-000000000000')
  })

  it('leads from an address with the id without dashes to the usual address', async () => {
    const { address } = await open(`/p/plan-${PLAN.replaceAll('-', '')}#block-7`)
    await waitFor(() => expect(address()).toBe(`/p/plan-for-the-week-${PLAN}#block-7`))
  })

  it('leads from the address of an imported page to the page it became', async () => {
    bySource.set(SOURCE, NOTES)
    const { address } = await open(`/Meeting-notes-${SOURCE}?view=v1`)
    await waitFor(() => expect(address()).toBe(`/p/notes-${NOTES}?view=v1`))
  })

  it('knows no page for an address without an id', async () => {
    await open('/p/plan-for-the-week')
    expect(screen.queryByTestId('shown')).toBeNull()
    expect(asked).toEqual([])
  })
})
