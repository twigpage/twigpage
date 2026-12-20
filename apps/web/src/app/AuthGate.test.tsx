import { MantineProvider } from '@mantine/core'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import '../i18n/index.ts'
import { ApiError } from '../api/errors.ts'
import { keys } from '../api/queries.ts'
import { session } from '../api/session.ts'
import { setUnsent } from '../lib/unsent.ts'
import { AuthGate } from './AuthGate.tsx'

const me = vi.fn()
vi.mock('../api/client.ts', () => ({ api: { me: () => me(), instance: async () => ({ defaultLocale: 'en' }) } }))
const liveEvents = { open: 0 }
vi.mock('../api/live-events.ts', () => ({
  startLiveEvents: () => {
    liveEvents.open += 1
    return () => {
      liveEvents.open -= 1
    }
  },
  outdate: () => {},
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

let client: QueryClient
beforeEach(() => {
  me.mockReset()
  me.mockResolvedValueOnce({ user: { id: 'u1' }, csrfToken: 'c', settings: { locale: null, theme: 'light' } })
  client = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } })
})
afterEach(() => {
  cleanup()
  setUnsent('text', null)
  session.renewed('')
})

/** Asks the server again and lets the screen take over the result, which happens a moment after the answer. */
const loadAgain = () =>
  act(async () => {
    await client.invalidateQueries({ queryKey: keys.me() })
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

const show = () =>
  render(
    <MantineProvider>
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <Routes>
            <Route path="/sign-in" element="Signed out" />
            <Route element={<AuthGate />}>
              <Route path="/" element="The app" />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </MantineProvider>,
  )

describe('AuthGate', () => {
  it('keeps the app open when asking for the person again fails', async () => {
    show()
    await screen.findByText('The app')
    me.mockRejectedValue(new ApiError('internal', 'The database restarts', 500))
    await loadAgain()
    expect(client.getQueryState(keys.me())?.status).toBe('error')
    expect(screen.queryByText('The app')).not.toBeNull()
  })

  it('asks to sign in again when the session has ended', async () => {
    show()
    await screen.findByText('The app')
    me.mockRejectedValue(new ApiError('unauthenticated', 'Sign in', 401))
    await loadAgain()
    expect(await screen.findByText('Signed out')).toBeTruthy()
  })

  describe('while something is not sent yet', () => {
    const personIs = (id: string) =>
      me.mockResolvedValue({ user: { id }, csrfToken: `token of ${id}`, settings: { locale: null, theme: 'light' } })
    const comeBack = () =>
      act(async () => {
        window.dispatchEvent(new Event('focus'))
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
    const endSession = async () => {
      show()
      await screen.findByText('The app')
      setUnsent('text', { kind: 'text', pageId: 'p1', fate: 'sending' })
      me.mockRejectedValue(new ApiError('unauthenticated', 'Sign in', 401))
      await loadAgain()
    }

    it('stays open when the session has ended, and stops asking for news', async () => {
      await endSession()
      expect(screen.queryByText('The app')).not.toBeNull()
      expect(session.ended).toBe(true)
      expect(liveEvents.open).toBe(0)
      await comeBack()
      expect(session.ended, 'still signed out').toBe(true)
    })

    it('goes on when the same person comes back signed in', async () => {
      await endSession()
      const renewed = vi.fn()
      const stop = session.onRenewed(renewed)
      personIs('u1')
      await comeBack()
      expect(renewed).toHaveBeenCalledTimes(1)
      expect(session.ended).toBe(false)
      expect(session.csrfToken).toBe('token of u1')
      expect(liveEvents.open).toBe(1)
      stop()
    })

    it('ends the session here when somebody else has signed in in another tab', async () => {
      show()
      await screen.findByText('The app')
      setUnsent('text', { kind: 'text', pageId: 'p1', fate: 'sending' })
      // No request has failed: the browser simply sends the cookie of the other person now.
      personIs('u2')
      await loadAgain()
      expect({ ended: session.ended, byOther: session.byOther, token: session.csrfToken }).toEqual({
        ended: true,
        byOther: true,
        token: null,
      })
      expect(screen.queryByText('The app')).not.toBeNull()
    })

    it('takes over somebody else who has signed in when nothing waits', async () => {
      show()
      await screen.findByText('The app')
      personIs('u2')
      await loadAgain()
      expect({ ended: session.ended, person: session.person }).toEqual({ ended: false, person: 'u2' })
      session.signedIn('u1', 'c')
    })

    it('sends nothing in the name of somebody else', async () => {
      await endSession()
      personIs('u2')
      await comeBack()
      expect(session.ended).toBe(true)
      expect(session.csrfToken).toBeNull()
      expect(screen.queryByText('The app')).not.toBeNull()
    })
  })
})
