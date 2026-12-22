import { createContext, type ReactNode, useContext } from 'react'
import { createPortal } from 'react-dom'

/**
 * The frame has a slot at the right edge of the window, beside the scrolling content. The editor puts its side panels
 * there (comments, versions) with `SidePanelPortal`, so they keep their place and their full height on a wide
 * screen and the page scrolls beside them. Where there is no slot (a row opened beside its table), children render
 * where they are.
 */
export const SidePanelSlotContext = createContext<HTMLElement | null>(null)

export function SidePanelPortal({ children }: { children: ReactNode }) {
  const slot = useContext(SidePanelSlotContext)
  return slot ? createPortal(children, slot) : children
}
