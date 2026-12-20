import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  allUnsent,
  type Fate,
  forgetUnsent,
  knownTitle,
  lostWhenLeaving,
  sentWithin,
  setUnsent,
  type Unsent,
  useShowsPage,
  useUnsentElsewhere,
  useUnsentOn,
} from './unsent.ts'

const one = (pageId: string, fate: Fate = 'sending', more: Partial<Unsent> = {}): Unsent => ({
  kind: 'text',
  pageId,
  fate,
  ...more,
})

/** What the browser asks when somebody closes the tab. */
const browserAsks = () => {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

afterEach(() => act(forgetUnsent))

describe('unsent work', () => {
  it('makes the browser ask before the tab closes, whatever it is and whichever page it is on', () => {
    expect(browserAsks()).toBe(false)
    setUnsent('a', one('p1'))
    setUnsent('b', one('p2', 'kept', { kind: 'comment' }))
    expect(browserAsks()).toBe(true)
    setUnsent('a', null)
    expect(browserAsks()).toBe(true)
    setUnsent('b', null)
    expect(browserAsks()).toBe(false)
  })

  it('is lost with the page only if the server refuses it and the page is on the screen', () => {
    setUnsent('a', one('p1', 'refused'))
    setUnsent('b', one('p1', 'sending'))
    expect(lostWhenLeaving()).toEqual([])
    const page = renderHook(() => useShowsPage('p1', 'Plan'))
    expect(lostWhenLeaving().map((x) => x.fate)).toEqual(['refused'])
    page.unmount()
    expect(lostWhenLeaving()).toEqual([])
  })

  it('tells the pages that are not on the screen apart from those that are', () => {
    setUnsent('a', one('p1'))
    setUnsent('b', one('p2'))
    const elsewhere = renderHook(() => useUnsentElsewhere().map((x) => x.pageId))
    const onPage = renderHook(() => useUnsentOn('p1'))
    expect(elsewhere.result.current).toEqual(['p1', 'p2'])
    // The title and the text of a page both say that it is shown.
    const title = renderHook(() => useShowsPage('p1', 'Plan'))
    const text = renderHook(() => useShowsPage('p1', 'Plan'))
    expect(elsewhere.result.current).toEqual(['p2'])
    text.unmount()
    expect(elsewhere.result.current).toEqual(['p2'])
    title.unmount()
    expect(elsewhere.result.current).toEqual(['p1', 'p2'])
    expect(knownTitle('p1')).toBe('Plan')
    expect(onPage.result.current).toBe(true)
    act(() => setUnsent('a', null))
    expect(onPage.result.current).toBe(false)
  })

  it('does not disturb anything while somebody types on', () => {
    const seen = vi.fn(() => useUnsentOn('p1'))
    setUnsent('a', one('p1'))
    renderHook(seen)
    const before = seen.mock.calls.length
    const list = allUnsent()
    for (let key = 0; key < 20; key++) act(() => setUnsent('a', one('p1')))
    expect(allUnsent()).toBe(list)
    expect(seen).toHaveBeenCalledTimes(before)
  })

  it('waits a moment before signing out, but not for what will not go by itself', async () => {
    vi.useFakeTimers()
    try {
      setUnsent('a', one('p1'))
      const sent = sentWithin(3000)
      setTimeout(() => setUnsent('a', null), 500)
      await vi.advanceTimersByTimeAsync(700)
      expect(await sent).toBe(true)

      setUnsent('a', one('p1', 'kept'))
      expect(await sentWithin(3000)).toBe(false)

      setUnsent('a', one('p1'))
      const never = sentWithin(3000)
      await vi.advanceTimersByTimeAsync(3200)
      expect(await never).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('forgets everything when the person gives it up', () => {
    const discard = vi.fn()
    setUnsent('a', one('p1', 'refused', { discard }))
    setUnsent('b', one('p2'))
    forgetUnsent()
    expect(discard).toHaveBeenCalledTimes(1)
    expect(allUnsent()).toEqual([])
    expect(browserAsks()).toBe(false)
  })
})
