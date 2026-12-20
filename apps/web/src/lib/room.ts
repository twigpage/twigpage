import type { PopoverProps } from '@mantine/core'

/** Small windows scroll at least this much at once, even if the menu then ends outside of the window. */
const LEAST = 100

type Middlewares = NonNullable<PopoverProps['middlewares']>
type Fit = NonNullable<Exclude<Middlewares['size'], boolean | undefined>['apply']>

/**
 * Keeps a dropdown inside the window. In a low window (enlarged page, phone held sideways) it scrolls, so that its last
 * entries can be reached. One that fits stays as it is, with its own limit of height if it has one.
 */
const fit: Fit = ({ availableHeight, elements }) => {
  const box = elements.floating
  const room = Math.max(LEAST, Math.floor(availableHeight))
  const scrolled = box.scrollTop
  box.style.removeProperty('max-height')
  box.style.removeProperty('overflow-y')
  if (box.offsetHeight <= room) return
  box.style.maxHeight = `${room}px`
  box.style.overflowY = 'auto'
  box.scrollTop = scrolled
}

/** For every menu, list and small window, through the theme: on the side with the most room, and never higher than that. */
export const inWindow: Middlewares = {
  shift: true,
  flip: { fallbackStrategy: 'bestFit', padding: 5 },
  size: { apply: fit, padding: 5 },
}

/** Menus that open beside an entry of another menu. They move up if there is too little room below. */
export const besideMenu: Middlewares = { ...inWindow, shift: { crossAxis: true } }

/**
 * For small windows in which somebody writes. They stay at the edge when their place in the text leaves the window. By
 * default they would hide, and others may push the place away at any time: the next keys would go nowhere.
 */
export const staysInView = {
  hideDetached: false,
  middlewares: { ...inWindow, shift: { crossAxis: true, limiter: undefined } },
} satisfies Partial<PopoverProps>
