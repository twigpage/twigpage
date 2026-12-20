import { useWindowEvent } from '@mantine/hooks'
import { useEffect, useState, useSyncExternalStore } from 'react'

/** Open dialogs in the order in which they were opened. The last one lies on top of the others. */
const open: object[] = []
const listeners = new Set<() => void>()
const changed = () => {
  for (const listener of listeners) listener()
}

/**
 * Whether a dialog lies on top of all others. Only that one closes with Escape: the library asks every open dialog, and
 * one key would close a whole pile.
 */
export function useTopmost(opened: boolean): boolean {
  const [self] = useState(() => ({}))
  useEffect(() => {
    if (!opened) return
    open.push(self)
    changed()
    return () => {
      open.splice(open.indexOf(self), 1)
      // Not before every dialog has seen the key that closed this one.
      setTimeout(changed)
    }
  }, [opened, self])
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => open.at(-1) === self,
  )
}

/** For the content of a dialog that is not opened through a component: closes it with Escape if it is on top. */
export function useEscape(close: () => void): void {
  const top = useTopmost(true)
  useWindowEvent(
    'keydown',
    (event) => {
      if (event.key === 'Escape' && !event.isComposing && top) close()
    },
    { capture: true },
  )
}

const MENU = '[data-mantine-escape-popover]'
/** Nobody should wait longer than this for a dialog, whatever a menu does with the focus. */
const LONGEST_WAIT = 1000
/** A menu that is gone gives the focus back right after, or never. */
const WAIT_WHEN_GONE = 100

/**
 * Closes menus and small windows that are open, for shortcuts that open a dialog. A menu behind the dialog would get the
 * keys, and take the focus back once it closes. `then` runs when the focus is at the menu's button again, so that the
 * dialog returns it there.
 */
export function closeMenus(then: () => void): void {
  const menu = document.activeElement?.closest(MENU)
  // Every menu closes when somebody presses the mouse outside of it.
  document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
  if (!menu) {
    then()
    return
  }
  let giveUpAt = performance.now() + LONGEST_WAIT
  let isGone = false
  // A closing menu loses its mark at once, but keeps the focus for a moment: how long depends on the computer.
  const check = () => {
    if (!isGone && !menu.isConnected) {
      isGone = true
      giveUpAt = Math.min(giveUpAt, performance.now() + WAIT_WHEN_GONE)
    }
    const focused = document.activeElement
    const isBack = focused !== null && focused !== document.body && !menu.contains(focused)
    if (isBack || performance.now() >= giveUpAt) then()
    else setTimeout(check, 10)
  }
  check()
}
