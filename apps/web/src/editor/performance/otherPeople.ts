import type { Awareness } from 'y-protocols/awareness'
import { readOwnCaret } from '../collab/ownCaret.ts'

interface Change {
  added: number[]
  updated: number[]
  removed: number[]
}
type Listener = (change: Change, origin: unknown) => void

/** A place in the page as the cursor plugin sends it. */
interface SentPosition {
  item?: { clock?: unknown } | null
  type?: { clock?: unknown } | null
}
type State = Record<string, unknown> & { cursor?: { anchor?: SentPosition; head?: SentPosition } | null }

const isPossible = (position: SentPosition | undefined): boolean =>
  [position?.item, position?.type].every((id) => !id || (Number.isInteger(id.clock) && (id.clock as number) >= 0))
const isCursorPossible = (cursor: State['cursor']): boolean =>
  !cursor || (isPossible(cursor.anchor) && isPossible(cursor.head))

/**
 * The same awareness, but its `change` event leaves out what this browser changed itself. The cursor plugin redraws
 * the cursors of the others on every such event with an extra editor transaction, and typing moves the own cursor with
 * every key.
 *
 * Cursors at places that cannot exist are neither sent nor shown. While a page has parts that the editor does not show
 * (until the server has repaired a block, see `fitNodes.ts`), y-prosemirror can compute such a place, and looking it up
 * is an error, which would keep the next change of somebody else from being shown.
 */
export function changesOfOthers(awareness: Awareness): Awareness {
  const wrapped = new Map<Listener, Listener>()
  const on = (event: string, listener: Listener) => {
    const filtered: Listener = (change, origin) => {
      const { added, updated, removed } = change
      if (![...added, ...updated, ...removed].some((id) => id !== awareness.clientID)) return
      // The cursor plugin draws in a timer of its own, which this one comes before.
      setTimeout(readOwnCaret)
      listener(change, origin)
    }
    wrapped.set(listener, event === 'change' ? filtered : listener)
    awareness.on(event as 'change', wrapped.get(listener) as Listener)
  }
  const off = (event: string, listener: Listener) => {
    awareness.off(event as 'change', wrapped.get(listener) ?? listener)
    wrapped.delete(listener)
  }
  const setLocalStateField = (field: string, value: unknown) => {
    if (field !== 'cursor' || isCursorPossible(value as State['cursor'])) awareness.setLocalStateField(field, value)
  }
  const getStates = () => {
    const states = awareness.getStates() as Map<number, State>
    if ([...states.values()].every(({ cursor }) => isCursorPossible(cursor))) return states
    return new Map(
      [...states].map(([id, state]) => [id, isCursorPossible(state.cursor) ? state : { ...state, cursor: null }]),
    )
  }
  return Object.create(awareness, {
    on: { value: on },
    off: { value: off },
    setLocalStateField: { value: setLocalStateField },
    getStates: { value: getStates },
  }) as Awareness
}
