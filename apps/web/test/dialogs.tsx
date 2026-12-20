import { MantineProvider } from '@mantine/core'
import { Notifications, notifications } from '@mantine/notifications'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import '../src/i18n/index.ts'

/** What jsdom does not have and the components ask for. */
export function browserFeatures() {
  window.matchMedia ??= ((media: string) => ({
    matches: false,
    media,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Element.prototype.scrollIntoView ??= () => {}
  if (!('fonts' in document))
    Object.assign(document, { fonts: { addEventListener: () => {}, removeEventListener: () => {} } })
}

export interface Call {
  method: string
  /** Below `/api/v1`. */
  path: string
  body: unknown
  answer(status: number, body: unknown): Promise<void>
}

/** How the server refuses a change that was made from an old state. */
export const STALE = { error: { code: 'conflict', message: 'Changed', details: { changedSince: ['something'] } } }

/**
 * Stands in for the server. `answer` gives the body for a request that is answered at once; undefined leaves it
 * waiting, for the test to answer.
 */
export function fakeServer(answer: (method: string, path: string) => unknown) {
  const calls: Call[] = []
  globalThis.fetch = ((url: string, init: RequestInit) =>
    new Promise<Response>((resolve) => {
      const send = (status: number, body: unknown) =>
        resolve(
          new Response(JSON.stringify(body), {
            status,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          }),
        )
      const call: Call = {
        method: init.method ?? 'GET',
        path: url.replace('/api/v1', ''),
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
        answer: (status, body) => settled(() => send(status, body)),
      }
      calls.push(call)
      const body = answer(call.method, call.path)
      if (body !== undefined) send(200, body)
    })) as typeof fetch
  return {
    calls,
    /** The next change on its way, once it is. */
    async change(method: string): Promise<Call> {
      for (let i = 0; i < 100; i++) {
        const [call] = calls.filter((c) => c.method === method)
        if (call) {
          calls.splice(calls.indexOf(call), 1)
          return call
        }
        await settled(() => {})
      }
      throw new Error(`No ${method} was sent`)
    },
  }
}

/** Does something and gives the screen the time to show what follows from it. */
export const settled = (run: () => unknown) =>
  act(async () => {
    await run()
    await new Promise((resolve) => setTimeout(resolve, 30))
  })

let current: QueryClient

/** What a component needs around it, with the client of the last `screenParts`. */
function Screen({ children }: { children?: ReactNode }) {
  return (
    <MantineProvider env="test">
      <Notifications />
      <QueryClientProvider client={current}>
        <MemoryRouter>{children}</MemoryRouter>
      </QueryClientProvider>
    </MantineProvider>
  )
}

export function screenParts() {
  current = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return { client: current, Screen }
}

export function cleanScreen() {
  act(() => notifications.clean())
  cleanup()
}
