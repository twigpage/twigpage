import { act, renderHook } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { allUnsent, setUnsent } from '../../lib/unsent.ts'

interface Fake {
  pageId: string
  destroyed: boolean
  present: boolean
  resumed: number
  /** Plays what the server has: `false` while something typed is not on it. */
  save(persisted: boolean): void
}
const created: Fake[] = []

vi.mock('./connection.ts', () => ({
  connectPage: (pageId: string) => {
    const key = `text:${pageId}:${created.length}`
    let persisted = true
    const connection = {
      pageId,
      destroyed: false,
      present: true,
      resumed: 0,
      getState: () => ({ phase: 'connecting', persisted, readOnly: false, everSynced: false, copied: false }),
      subscribe: () => () => {},
      setPresent(present: boolean) {
        connection.present = present
      },
      resume() {
        connection.resumed += 1
      },
      save(next: boolean) {
        persisted = next
        setUnsent(key, next ? null : { kind: 'text', pageId, fate: 'sending' })
      },
      destroy() {
        connection.destroyed = true
        setUnsent(key, null)
      },
    }
    created.push(connection)
    return connection
  },
}))

const { usePageConnection } = await import('./useConnection.ts')
const { isLeft } = await import('./pool.ts')

afterEach(() => {
  created.length = 0
})

describe('page connection', () => {
  it('closes the connection of the previous page when the page changes', () => {
    const { result, rerender, unmount } = renderHook(({ pageId }) => usePageConnection(pageId), {
      initialProps: { pageId: 'a' },
    })
    expect(result.current?.pageId).toBe('a')
    rerender({ pageId: 'b' })
    expect(result.current?.pageId).toBe('b')
    expect(created.filter((c) => c.pageId === 'a').every((c) => c.destroyed)).toBe(true)
    unmount()
    expect(created.every((c) => c.destroyed)).toBe(true)
  })

  it('leaves no connection open in strict mode, where effects run twice', () => {
    const { unmount } = renderHook(() => usePageConnection('a'), { wrapper: StrictMode })
    const open = created.filter((c) => !c.destroyed)
    expect(open).toHaveLength(1)
    act(() => unmount())
    expect(created.every((c) => c.destroyed)).toBe(true)
  })

  it('never hands out the connection of another page', () => {
    const { result, rerender } = renderHook(({ pageId }) => usePageConnection(pageId), {
      initialProps: { pageId: 'a' },
    })
    rerender({ pageId: 'b' })
    expect(result.current === null || result.current.pageId === 'b').toBe(true)
  })
})

describe('a page that is left with something to send', () => {
  const open = (pageId: string) => renderHook((props) => usePageConnection(props.pageId), { initialProps: { pageId } })
  const only = (pageId: string) => {
    const all = created.filter((c) => c.pageId === pageId)
    expect(all).toHaveLength(1)
    return all[0] as Fake
  }

  it('keeps its connection, unseen by others, until the server has everything', () => {
    const { rerender, unmount } = open('a')
    only('a').save(false)
    rerender({ pageId: 'b' })
    expect(only('a')).toMatchObject({ destroyed: false, present: false })
    expect(isLeft('a')).toBe(true)
    only('a').save(true)
    expect(only('a').destroyed).toBe(true)
    expect(isLeft('a')).toBe(false)
    unmount()
    expect(allUnsent()).toEqual([])
  })

  it('goes on with the same document when the page is opened again', () => {
    const { result, rerender, unmount } = open('a')
    only('a').save(false)
    rerender({ pageId: 'b' })
    rerender({ pageId: 'a' })
    expect(result.current).toBe(only('a'))
    expect(only('a')).toMatchObject({ destroyed: false, present: true, resumed: 1 })
    expect(isLeft('a')).toBe(false)
    // It is an ordinary open page again: saved is no reason to close it.
    only('a').save(true)
    expect(only('a').destroyed).toBe(false)
    unmount()
    expect(only('a').destroyed).toBe(true)
  })

  it('waits for an upload as well, which ends with a change of the document', () => {
    const { rerender, unmount } = open('a')
    setUnsent('upload:1', { kind: 'upload', pageId: 'a', fate: 'sending' })
    rerender({ pageId: 'b' })
    expect(only('a').destroyed).toBe(false)
    only('a').save(false)
    setUnsent('upload:1', null)
    expect(only('a').destroyed, 'the block of the file is not sent yet').toBe(false)
    only('a').save(true)
    expect(only('a').destroyed).toBe(true)
    unmount()
  })

  it('keeps words without a place on the page until the person has seen them', () => {
    const { rerender, unmount } = open('a')
    only('a').save(false)
    rerender({ pageId: 'b' })
    setUnsent('displaced:1', { kind: 'text', pageId: 'a', fate: 'displaced' })
    only('a').save(true)
    expect(only('a').destroyed).toBe(false)
    setUnsent('displaced:1', null)
    expect(only('a').destroyed).toBe(true)
    unmount()
  })
})
