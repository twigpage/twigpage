import { MantineProvider } from '@mantine/core'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { Page } from '@twigpage/schema/api'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import '../i18n/index.ts'
import { ApiError } from '../api/errors.ts'
import { useConnection } from '../api/live-events.ts'
import { allUnsent } from '../lib/unsent.ts'
import { TitleInput } from './TitleInput.tsx'
import { dropTitle } from './title-saver.ts'

/** The requests to the server, answered by the tests; at once unless `slow` is set. */
interface Request {
  title: string
  answer(error?: unknown): Promise<void>
}
const requests: Request[] = []
let slow = false
const update = vi.fn(
  (_id: string, { title = '' }: { title?: string }) =>
    new Promise<void>((resolve, reject) => {
      const answer = (error?: unknown) =>
        act(async () => {
          if (error) reject(error)
          else resolve()
        })
      requests.push({ title, answer })
      if (!slow) resolve()
    }),
)
vi.mock('../tree/actions.tsx', () => ({ useUpdatePage: () => update }))

beforeAll(() => {
  // Mantine reads these browser features, which jsdom does not have.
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
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

beforeEach(() => {
  vi.useFakeTimers()
  update.mockClear()
  requests.length = 0
  slow = false
})
afterEach(() => {
  cleanup()
  dropTitle('p1')
  vi.useRealTimers()
})

const page = (title: string) => ({ id: 'p1', title }) as Page
const type = (input: HTMLElement, value: string) => {
  fireEvent.focus(input)
  fireEvent.change(input, { target: { value } })
}
const pause = (ms = 450) => act(() => vi.advanceTimersByTimeAsync(ms))
const titles = () => requests.map((request) => request.title)
const offline = new ApiError('network', 'No answer', 0)

function show(title: string) {
  const ui = (p: Page) => (
    <MantineProvider>
      <MemoryRouter>
        <TitleInput page={p} readOnly={false} />
      </MemoryRouter>
    </MantineProvider>
  )
  const result = render(ui(page(title)))
  return { input: screen.getByTestId('page-title'), rerender: (t: string) => result.rerender(ui(page(t))) }
}

describe('TitleInput', () => {
  it('saves once, a moment after the last key', () => {
    const { input } = show('Old')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'Ne' } })
    act(() => vi.advanceTimersByTime(200))
    fireEvent.change(input, { target: { value: 'New' } })
    act(() => vi.advanceTimersByTime(200))
    expect(update).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(250))
    expect(update).toHaveBeenCalledTimes(1)
    expect(titles()).toEqual(['New'])
  })

  it('saves at once when leaving the field and keeps titles on one line', () => {
    const { input } = show('Old')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'Two\nlines' } })
    fireEvent.blur(input)
    expect(titles()).toEqual(['Two lines'])
  })

  it('goes on in the text after Enter, also when the editor is still loading', () => {
    const { input } = show('New page')
    input.focus()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(document.activeElement).toBe(input)
    const page = document.createElement('div')
    page.className = 'tp-page'
    page.innerHTML = '<div contenteditable="true" tabindex="0"></div>'
    document.body.append(page)
    act(() => vi.advanceTimersByTime(60))
    expect(document.activeElement).toBe(page.firstChild)

    // Somebody who has gone elsewhere keeps the cursor.
    page.remove()
    input.focus()
    fireEvent.keyDown(input, { key: 'Enter' })
    input.blur()
    document.body.append(page)
    act(() => vi.advanceTimersByTime(10_000))
    expect(document.activeElement).toBe(document.body)
    page.remove()
  })

  it('shows changes by others only while the person is not typing', () => {
    const { input, rerender } = show('Mine')
    fireEvent.focus(input)
    rerender('Theirs')
    expect(input).toHaveProperty('value', 'Mine')
    fireEvent.blur(input)
    expect(input).toHaveProperty('value', 'Theirs')
    rerender('Theirs again')
    expect(input).toHaveProperty('value', 'Theirs again')
  })

  it('sends one title after the other, so that a slow older one cannot win', async () => {
    slow = true
    const { input } = show('Old')
    type(input, 'First')
    await pause()
    type(input, 'Second')
    await pause()
    type(input, 'Third')
    await pause()
    expect(titles(), 'the first one is still on its way').toEqual(['First'])
    await requests[0]?.answer()
    expect(titles(), 'only the newest one follows').toEqual(['First', 'Third'])
    expect(allUnsent().map((one) => one.kind)).toEqual(['title'])
    await requests[1]?.answer()
    expect(allUnsent()).toEqual([])
  })

  it('keeps the text after a failure and sends it again by itself', async () => {
    slow = true
    const { input, rerender } = show('Old')
    type(input, 'New')
    fireEvent.blur(input)
    await requests[0]?.answer(offline)
    rerender('Old')
    expect(input).toHaveProperty('value', 'New')
    expect(screen.getByTestId('title-not-saved')).toBeTruthy()
    await pause(5100)
    expect(titles()).toEqual(['New', 'New'])
    await requests[1]?.answer()
    expect(screen.queryByTestId('title-not-saved')).toBeNull()
  })

  it('sends it at once when the connection is back', async () => {
    slow = true
    const { input } = show('Old')
    type(input, 'New')
    fireEvent.blur(input)
    await requests[0]?.answer(offline)
    act(() => useConnection.setState({ online: true, events: 'reconnecting' }))
    expect(requests).toHaveLength(1)
    act(() => useConnection.setState({ online: true, events: 'open' }))
    expect(requests).toHaveLength(2)
    await requests[1]?.answer()
    expect(allUnsent()).toEqual([])
  })

  it('keeps a refused text in the field, says so, and tries again with the next key', async () => {
    slow = true
    const { input } = show('Old')
    type(input, 'New')
    fireEvent.blur(input)
    await requests[0]?.answer(new ApiError('forbidden', 'No', 403))
    expect(input).toHaveProperty('value', 'New')
    expect(screen.getByTestId('title-not-saved')).toBeTruthy()
    expect(allUnsent().map((one) => one.fate)).toEqual(['refused'])
    await pause(20_000)
    expect(requests, 'the answer would be the same').toHaveLength(1)
    type(input, 'Newer')
    await pause()
    expect(titles()).toEqual(['New', 'Newer'])
  })

  it('goes on sending when the person has left the page, and shows the text when they come back', async () => {
    slow = true
    const { input } = show('Old')
    type(input, 'New')
    cleanup()
    expect(titles(), 'leaving does not wait for a pause').toEqual(['New'])
    await requests[0]?.answer(offline)
    expect(show('Old').input).toHaveProperty('value', 'New')
    await pause(5100)
    await requests[1]?.answer()
    expect(allUnsent()).toEqual([])
  })
})
