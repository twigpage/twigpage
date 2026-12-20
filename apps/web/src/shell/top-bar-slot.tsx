import { createContext, type ReactNode, useContext } from 'react'
import { createPortal } from 'react-dom'

/**
 * The top bar of a page has a slot between the breadcrumbs and the share button. The editor puts its own controls
 * there (people on the page, save state, comments, versions) with `TopBarPortal`, so they sit in one row with the
 * frame's controls. Outside a page, children render where they are.
 */
export const TopBarSlotContext = createContext<HTMLElement | null>(null)

export function TopBarPortal({ children }: { children: ReactNode }) {
  const slot = useContext(TopBarSlotContext)
  return slot ? createPortal(children, slot) : children
}

export const useTopBarSlot = (): HTMLElement | null => useContext(TopBarSlotContext)

/**
 * Entries the editor adds to the page's "more" menu, so the top bar has one such menu. The page renders them inside
 * its menu; the editor sets them while it is open and clears them when it closes.
 */
export const PageMenuExtrasContext = createContext<((items: ReactNode) => void) | null>(null)

export const useSetPageMenuExtras = (): ((items: ReactNode) => void) | null => useContext(PageMenuExtrasContext)
