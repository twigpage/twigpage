import { Fragment, type ReactNode, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'

/**
 * Small React parts inside blocks that are plain DOM otherwise. A React node view costs a component tree, a portal
 * and a forced layout for every block of the page; a page with 120 code blocks needs the language picker only for the
 * few blocks in the window.
 */
export interface Island {
  render(content: ReactNode): void
  remove(): void
}

interface Entry {
  key: number
  container: Element
  content: ReactNode
}

class IslandStore {
  private entries: readonly Entry[] = []
  private readonly listeners = new Set<() => void>()
  private nextKey = 0
  private scheduled = false

  add(container: Element): Island {
    const key = this.nextKey++
    return {
      render: (content) => {
        const entry = { key, container, content }
        const known = this.entries.some((other) => other.key === key)
        this.change(known ? this.entries.map((other) => (other.key === key ? entry : other)) : [...this.entries, entry])
      },
      remove: () => this.change(this.entries.filter((other) => other.key !== key)),
    }
  }

  private change(entries: readonly Entry[]) {
    this.entries = entries
    if (this.scheduled) return
    this.scheduled = true
    // Blocks appear and disappear in the middle of editor transactions, where React must not render.
    queueMicrotask(() => {
      this.scheduled = false
      for (const listener of this.listeners) listener()
    })
  }

  readonly get = () => this.entries
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

const stores = new WeakMap<object, IslandStore>()

function storeOf(editor: object): IslandStore {
  const known = stores.get(editor)
  if (known) return known
  const created = new IslandStore()
  stores.set(editor, created)
  return created
}

/** A place inside a block where React may render. Nothing is there until `render` is called. */
export const islandIn = (editor: object, container: Element): Island => storeOf(editor).add(container)

/** Renders the islands of an editor; belongs inside the editor view, so that they have its contexts. */
export function Islands({ editor }: { editor: object }) {
  const store = storeOf(editor)
  const entries = useSyncExternalStore(store.subscribe, store.get)
  return entries.map(({ key, container, content }) => <Fragment key={key}>{createPortal(content, container)}</Fragment>)
}
