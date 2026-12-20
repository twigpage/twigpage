import { MantineProvider } from '@mantine/core'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import { createMemoryRouter, Outlet, RouterProvider, useLocation } from 'react-router'
import { afterEach, beforeAll, expect, it } from 'vitest'
import '../i18n/index.ts'
import { pageIdOfPath } from '../lib/page-url.ts'
import { setUnsent, useShowsPage } from '../lib/unsent.ts'
import { LeaveGuard } from './UnsentWork.tsx'

const PLAN = '0193a5b2-7c41-7d2e-9f3a-1b2c3d4e5f60'
const NOTES = '0193a5b2-7c41-7d2e-9f3a-aaaaaaaaaaaa'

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
afterEach(() => {
  cleanup()
  setUnsent('text', null)
})

/** Stands for the open page, which says that it is on the screen. */
function OpenPage() {
  useShowsPage(pageIdOfPath(useLocation().pathname) ?? '', 'A page')
  return null
}

function Shell() {
  return (
    <>
      <LeaveGuard />
      <Outlet />
    </>
  )
}

it('asks before another page replaces refused text, but not when only the title in the address changes', async () => {
  const router = createMemoryRouter(
    [{ element: <Shell />, children: [{ path: '/p/:segment', element: <OpenPage /> }] }],
    {
      initialEntries: [`/p/${PLAN}`],
    },
  )
  render(
    <MantineProvider>
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </MantineProvider>,
  )
  act(() => setUnsent('text', { kind: 'text', pageId: PLAN, fate: 'refused' }))
  const go = async (to: string) => {
    await act(async () => {
      await router.navigate(to, { replace: true })
    })
  }

  // The page gets its title in the address, then a new title: the person has not left it.
  await go(`/p/plan-for-the-week-${PLAN}`)
  expect(router.state.location.pathname).toBe(`/p/plan-for-the-week-${PLAN}`)
  await go(`/p/roadmap-${PLAN}`)
  expect(router.state.location.pathname).toBe(`/p/roadmap-${PLAN}`)
  expect(screen.queryByRole('dialog')).toBeNull()

  // Another page: that would lose the text, so the question comes first.
  await go(`/p/notes-${NOTES}`)
  expect(router.state.location.pathname).toBe(`/p/roadmap-${PLAN}`)
  expect(await screen.findByRole('dialog')).toBeTruthy()
})
