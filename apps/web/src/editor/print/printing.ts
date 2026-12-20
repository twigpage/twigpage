import { useSyncExternalStore } from 'react'

/** A block that is not drawn completely yet carries this attribute. */
export const DRAWING = 'data-tp-drawing'

let printing = false
const listeners = new Set<() => void>()

/** Says to all blocks that the page is about to be printed: they draw themselves completely, for white paper. */
export function setPrinting(next: boolean): void {
  if (printing === next) return
  printing = next
  document.documentElement.toggleAttribute('data-tp-printing', next)
  for (const listener of listeners) listener()
}

export const isPrinting = (): boolean => printing

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export const usePrinting = (): boolean => useSyncExternalStore(subscribe, isPrinting)
