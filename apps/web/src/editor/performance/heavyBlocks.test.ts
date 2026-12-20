import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** Stands in for the browser: tells which elements are near the window. */
const elements = new Map<Element, (near: boolean) => void>()
class Observer {
  private readonly tell: (entries: { target: Element; isIntersecting: boolean }[]) => void
  constructor(tell: Observer['tell']) {
    this.tell = tell
  }
  observe(target: Element) {
    elements.set(target, (isIntersecting) => this.tell([{ target, isIntersecting }]))
  }
  unobserve(target: Element) {
    elements.delete(target)
  }
}
vi.stubGlobal('IntersectionObserver', Observer)
const { useTurn } = await import('./heavyBlocks.ts')

const blockAt = (near: boolean) => {
  const current = document.createElement('div')
  const hook = renderHook(() => useTurn({ current }))
  act(() => elements.get(current)?.(near))
  return { current, hook, turn: () => hook.result.current }
}
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms))

describe('turn of heavy blocks', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    elements.clear()
  })

  it('comes at once near the window and is kept', () => {
    const { current, hook, turn } = blockAt(true)
    expect(turn()).toBe(true)
    expect(elements.has(current)).toBe(false)
    hook.unmount()
  })

  it('comes one by one far away, only while nobody does anything', () => {
    const far = [blockAt(false), blockAt(false), blockAt(false)]
    const turns = () => far.filter((block) => block.turn()).length
    for (let i = 0; i < 10; i++) {
      wait(1000)
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
    }
    expect(turns(), 'while typing').toBe(0)
    wait(2000)
    expect(turns()).toBe(1)
    wait(200)
    expect(turns()).toBe(2)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
    wait(1500)
    expect(turns(), 'typing again').toBe(2)
    wait(1000)
    expect(turns()).toBe(3)
    expect(vi.getTimerCount()).toBe(0)
    for (const { hook } of far) hook.unmount()
  })

  it('comes as soon as a far block is scrolled near', () => {
    const { current, hook, turn } = blockAt(false)
    expect(turn()).toBe(false)
    act(() => elements.get(current)?.(true))
    expect(turn()).toBe(true)
    hook.unmount()
  })

  it('leaves no timer behind when the page closes', () => {
    const { current, hook } = blockAt(false)
    hook.unmount()
    expect(vi.getTimerCount()).toBe(0)
    expect(elements.has(current)).toBe(false)
  })
})
