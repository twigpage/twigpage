import type { QueryClient } from '@tanstack/react-query'
import { useEffect, useSyncExternalStore } from 'react'

/**
 * What somebody typed or picked and the server does not have yet, from every part of the app: the text of a page, its
 * title, uploads, comments, values of rows. The browser's question before a tab closes, the router and the way to the sign-in page all
 * ask here, so that nothing typed disappears without notice.
 */
export interface Unsent {
  readonly kind: 'text' | 'title' | 'upload' | 'comment' | 'cell'
  readonly pageId: string
  readonly fate: Fate
  /** The text to copy when the page is not on the screen. The client knows the names of pages and people in it. */
  text?(client: QueryClient): string
  /** Forgets it, because the person has copied it or does not want it. */
  discard?(): void
}

/**
 * What becomes of it when its page leaves the screen:
 * - `sending`: it goes on in the background until the server has it.
 * - `kept`: it waits in this tab until the person comes back, like a half-written comment.
 * - `refused`: the server will not take it. It stays in this tab, but only a copy can save it.
 * - `displaced`: its place on the page is gone. The server keeps it in a version; the person is told until they have
 *   seen it.
 */
export type Fate = 'sending' | 'kept' | 'refused' | 'displaced'

const work = new Map<string, Unsent>()
/** Pages on the screen, with the number of places that show them. */
const shown = new Map<string, number>()
/** What the pages that were on the screen are called. */
const titles = new Map<string, string>()
const listeners = new Set<() => void>()
let all: readonly Unsent[] = []
let elsewhere: readonly Unsent[] = []

const warn = (event: BeforeUnloadEvent) => {
  event.preventDefault()
  // Older browsers need a value; the text itself is not shown.
  event.returnValue = ''
}

const same = (a: readonly Unsent[], b: readonly Unsent[]) => a.length === b.length && a.every((x, i) => x === b[i])

function changed() {
  all = [...work.values()]
  const next = all.filter((one) => !shown.has(one.pageId))
  // Typing on the open page changes `all` every few seconds; what shows the rest is left alone.
  if (!same(next, elsewhere)) elsewhere = next
  // Only while it is needed: browsers keep no page with such a listener ready for the back button.
  if (all.length > 0) window.addEventListener('beforeunload', warn)
  else window.removeEventListener('beforeunload', warn)
  for (const listener of listeners) listener()
}

/** Says that something is unsent, or with `null` that it is not any more. `key` names the one thing, not its state. */
export function setUnsent(key: string, next: Unsent | null): void {
  const before = work.get(key)
  if (next ? before?.fate === next.fate && before.pageId === next.pageId : !before) return
  if (next) work.set(key, next)
  else work.delete(key)
  changed()
}

/** Waits a moment for what is on its way. Says whether everything is sent; not if something will not go by itself. */
export async function sentWithin(ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (all.length > 0 && all.every((one) => one.fate === 'sending') && Date.now() < end)
    await new Promise((resolve) => setTimeout(resolve, 100))
  return all.length === 0
}

/** The person leaves and gives up what is not sent. */
export function forgetUnsent(): void {
  for (const one of all) one.discard?.()
  work.clear()
  changed()
}

export const allUnsent = (): readonly Unsent[] => all
export const unsentOn = (pageId: string): readonly Unsent[] => all.filter((one) => one.pageId === pageId)
/** On the screen, and lost when the person leaves it. */
export const lostWhenLeaving = (): readonly Unsent[] =>
  all.filter((one) => one.fate === 'refused' && shown.has(one.pageId))

export function onUnsentChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Whether something of a page is unsent. */
export const useUnsentOn = (pageId: string): boolean =>
  useSyncExternalStore(onUnsentChange, () => all.some((one) => one.pageId === pageId))

/** Everything unsent, wherever it is. */
export const useUnsentAnywhere = (): readonly Unsent[] => useSyncExternalStore(onUnsentChange, () => all)

/** Everything unsent that belongs to pages which are not on the screen. */
export const useUnsentElsewhere = (): readonly Unsent[] => useSyncExternalStore(onUnsentChange, () => elsewhere)

/** The last known title, for a page that may not be loaded or not be allowed any more. */
export const knownTitle = (pageId: string): string => titles.get(pageId) ?? ''

/** For every place that shows a page with its own signs for what is not sent yet. */
export function useShowsPage(pageId: string, title: string): void {
  useEffect(() => void titles.set(pageId, title), [pageId, title])
  useEffect(() => {
    shown.set(pageId, (shown.get(pageId) ?? 0) + 1)
    changed()
    return () => {
      const left = (shown.get(pageId) ?? 1) - 1
      if (left > 0) shown.set(pageId, left)
      else shown.delete(pageId)
      changed()
    }
  }, [pageId])
}
