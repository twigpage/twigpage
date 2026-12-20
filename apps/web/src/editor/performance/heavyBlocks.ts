import { type RefObject, useEffect, useState } from 'react'
import { usePrinting } from '../print/printing.ts'
import { watchNearView } from './nearView.ts'

/** Nobody has typed, scrolled or clicked for this long: time for blocks that are not near the window. */
const QUIET_MS = 2000
/** Between two blocks that are far away, so that the browser gets its turn in between. */
const PAUSE_MS = 200

const ACTIVITY = ['keydown', 'pointerdown', 'wheel', 'touchmove'] as const

const waiting = new Set<() => void>()
let lastActivity = 0
let timer: ReturnType<typeof setTimeout> | undefined

const noteActivity = () => {
  lastActivity = performance.now()
}

function start(): void {
  if (timer !== undefined) return
  noteActivity()
  for (const type of ACTIVITY) document.addEventListener(type, noteActivity, { capture: true, passive: true })
  timer = setTimeout(next, QUIET_MS)
}

function next(): void {
  const left = lastActivity + QUIET_MS - performance.now()
  if (left <= 0) {
    const [first] = waiting
    if (first) {
      waiting.delete(first)
      first()
    }
  }
  if (waiting.size > 0) timer = setTimeout(next, Math.max(left, PAUSE_MS))
  else stop()
}

function stop(): void {
  clearTimeout(timer)
  timer = undefined
  for (const type of ACTIVITY) document.removeEventListener(type, noteActivity, { capture: true })
}

/**
 * Whether a block that is expensive to show (a diagram, a database view) should do so now. Blocks near the window come
 * at once. The others follow one by one while the person does nothing, so that opening a long page and typing on it
 * stay fast and the page is still complete for printing a little later. Printing from the page menu needs all of them at
 * once. Once true, it stays true.
 */
export function useTurn(element: RefObject<Element | null>): boolean {
  const [turn, setTurn] = useState(false)
  const printing = usePrinting()
  if (printing && !turn) setTurn(true)
  useEffect(() => {
    if (turn || !element.current) return
    const take = () => setTurn(true)
    const unwatch = watchNearView(element.current, (near) => {
      if (near) take()
      else {
        waiting.add(take)
        start()
      }
    })
    return () => {
      unwatch()
      waiting.delete(take)
      if (waiting.size === 0) stop()
    }
  }, [turn, element])
  return turn
}
