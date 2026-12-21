import { createExtension } from '@blocknote/core'
import { Plugin } from 'prosemirror-state'
import type { Awareness } from 'y-protocols/awareness'
import type * as Y from 'yjs'

/** How long a name stays after the last letter, as long as the editor keeps it after a caret has moved. */
export const NAME_SHOWN_MS = 2000

interface CaretUser {
  id?: unknown
  name?: unknown
  color?: unknown
}

const FALLBACK_COLOR = '#ffa500'

/** White text on dark colours, black on light ones. */
function isDark(color: string): boolean {
  const channel = (at: number) => {
    const value = Number.parseInt(color.slice(at, at + 2), 16) / 255
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5) <= 0.179
}

/** The caret of another person with their name, built the way the editor builds it, so that its styles apply. */
function caretElement(user: CaretUser): HTMLElement {
  const color = typeof user.color === 'string' && /^#[0-9a-f]{6}$/i.test(user.color) ? user.color : FALLBACK_COLOR
  const text = isDark(color) ? 'white' : 'black'
  const base = document.createElement('span')
  base.classList.add('bn-collaboration-cursor__base')
  const caret = document.createElement('span')
  caret.classList.add('bn-collaboration-cursor__caret')
  caret.style.backgroundColor = color
  caret.style.color = text
  const label = document.createElement('span')
  label.classList.add('bn-collaboration-cursor__label')
  label.style.backgroundColor = color
  label.style.color = text
  label.append(typeof user.name === 'string' ? user.name : '')
  caret.append(label)
  // Word joiners: the caret takes no room and does not let the line break around it.
  base.append('\u2060', caret, '\u2060')
  return base
}

/**
 * Shows the names of the others at their carets while they write.
 *
 * The editor shows a name when the place of a caret changes. Writing does not change it: the place is kept relative to
 * the character after the caret, and that character stays the same however much is typed in front of it. So a person
 * who writes had a caret without a name, and the name only came when the mouse rested on it. Here the name is shown
 * whenever text of that person arrives, in an attribute of its own: the editor takes its own attribute away two seconds
 * after the caret has moved, also in the middle of a sentence.
 */
export function caretNames(awareness: Awareness, doc: Y.Doc) {
  const carets = new Map<number, HTMLElement>()
  const timers = new Map<number, ReturnType<typeof setTimeout>>()

  /** The connection a caret belongs to. The editor hands over the very object that the connection has sent. */
  const clientOf = (user: CaretUser): number | undefined => {
    const states = [...(awareness.getStates() as Map<number, { user?: CaretUser }>)]
    const same = states.find(([, state]) => state.user === user)
    if (same) return same[0]
    const alike = states.filter(([id, state]) => id !== awareness.clientID && state.user?.id === user.id)
    return alike.length === 1 ? alike[0]![0] : undefined
  }

  /** Given to the editor as its way to draw a caret. It asks once per connection and keeps the element. */
  const renderCursor = (user: CaretUser): HTMLElement => {
    const element = caretElement(user)
    const client = clientOf(user)
    if (client !== undefined) carets.set(client, element)
    return element
  }

  const show = (client: number, element: HTMLElement) => {
    element.setAttribute('data-typing', '')
    clearTimeout(timers.get(client))
    timers.set(
      client,
      setTimeout(() => {
        element.removeAttribute('data-typing')
        timers.delete(client)
      }, NAME_SHOWN_MS),
    )
  }

  const afterTransaction = (transaction: Y.Transaction) => {
    if (transaction.local) return
    // Only connections with a caret are looked at: a page that many have written knows thousands of connections.
    for (const [client, element] of carets) {
      const before = transaction.beforeState.get(client) ?? 0
      if ((transaction.afterState.get(client) ?? 0) > before) show(client, element)
    }
  }

  /** Starts to watch the page. Returns the way to stop. */
  const watch = (): (() => void) => {
    doc.on('afterTransaction', afterTransaction)
    return () => {
      doc.off('afterTransaction', afterTransaction)
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      // The elements outlive this: the editor keeps them when it takes its plugins away and puts them back.
      for (const element of carets.values()) element.removeAttribute('data-typing')
    }
  }

  const extension = createExtension({
    key: 'twigpageCaretNames',
    // A plugin view lives exactly as long as the editor shows the page.
    prosemirrorPlugins: [new Plugin({ view: () => ({ destroy: watch() }) })],
  })

  return { renderCursor, watch, extension }
}
