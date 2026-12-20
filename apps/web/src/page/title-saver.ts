import { useSyncExternalStore } from 'react'
import { isApiError } from '../api/errors.ts'
import { useConnection } from '../api/live-events.ts'
import { session } from '../api/session.ts'
import { newId } from '../lib/ids.ts'
import { setUnsent } from '../lib/unsent.ts'

/**
 * Titles that were typed and are not on the server yet, by page. Outside of the title field, so that they are sent also
 * when the person has gone to another page meanwhile. One request per page at a time and always with the newest text,
 * wherever it was typed (page, tree, cell of a table): two at once could overtake each other, and the older title would
 * win.
 */
export interface TypedTitle {
  readonly text: string
  /** The server does not take it (no access, page gone). It stays in the field; typing on tries again. */
  readonly refused: boolean
  /** The last attempt did not reach the server. It is tried again. */
  readonly late: boolean
}

interface Entry extends TypedTitle {
  /** `key` is the same for every attempt with the same text, so that the server saves it only once. */
  send: (title: string, key: string) => Promise<unknown>
  key: string
  sending: boolean
  timer: ReturnType<typeof setTimeout> | undefined
}

/** A moment after the last key. */
const SAVE_DELAY = 400
const RETRY_DELAY = 5000

const titles = new Map<string, Entry>()
const listeners = new Set<() => void>()
/** Saved titles, for answers to requests that were under way meanwhile. */
const saved: { at: number; pageId: string; text: string }[] = []
let clock = 0
/** More than can be saved while one request is under way. */
const REMEMBERED = 100

/** A changed entry is a new object, which is how the field sees the change. */
function put(pageId: string, next: Entry | null) {
  if (next) titles.set(pageId, next)
  else titles.delete(pageId)
  setUnsent(
    `title:${pageId}`,
    next && {
      kind: 'title',
      pageId,
      fate: next.refused ? 'refused' : 'sending',
      text: () => titles.get(pageId)?.text ?? '',
      discard: () => dropTitle(pageId),
    },
  )
  for (const listener of listeners) listener()
}

/** Takes over what somebody types, and sends it a moment after the last key. `send` changes the title of the page. */
export function typeTitle(pageId: string, text: string, send: Entry['send']): void {
  const before = titles.get(pageId)
  clearTimeout(before?.timer)
  const timer = setTimeout(() => void saveTitle(pageId), SAVE_DELAY)
  const key = before && before.text === text ? before.key : newId()
  put(pageId, {
    text,
    key,
    send,
    refused: false,
    late: before?.late ?? false,
    sending: before?.sending ?? false,
    timer,
  })
}

export function dropTitle(pageId: string): void {
  clearTimeout(titles.get(pageId)?.timer)
  put(pageId, null)
}

/** Sends the typed title now. If an older one is on its way, the newer one follows it. */
export async function saveTitle(pageId: string): Promise<void> {
  const entry = titles.get(pageId)
  if (!entry || entry.sending || entry.refused) return
  clearTimeout(entry.timer)
  const retry = () => setTimeout(() => void saveTitle(pageId), RETRY_DELAY)
  if (session.ended) return put(pageId, { ...entry, timer: retry() })
  put(pageId, { ...entry, sending: true, timer: undefined })
  let error: unknown = null
  try {
    await entry.send(entry.text, entry.key)
  } catch (reason) {
    error = reason
  }
  if (!error) {
    clock += 1
    saved.push({ at: clock, pageId, text: entry.text })
    if (saved.length > REMEMBERED) saved.shift()
  }
  const now = titles.get(pageId)
  if (!now) return
  clearTimeout(now.timer)
  // Somebody went on typing: the newer text counts, also after a refusal of the older one.
  const newer = now.text !== entry.text
  if (!error) {
    if (!newer) return put(pageId, null)
    put(pageId, { ...now, sending: false, late: false })
    return saveTitle(pageId)
  }
  if (isRefusal(error) && !newer) return put(pageId, { ...now, sending: false, refused: true, late: false })
  put(pageId, { ...now, sending: false, late: true, timer: retry() })
}

/** Answers that will be the same for the same title. */
export const isRefusal = (error: unknown): boolean =>
  isApiError(error) &&
  ['forbidden', 'not_found', 'bad_request', 'conflict', 'too_large', 'invalid_response'].includes(error.code)

// The connection is back: no need to wait for the next attempt.
useConnection.subscribe(({ online, events }) => {
  if (!online || events !== 'open') return
  for (const [pageId, entry] of titles) if (entry.late) void saveTitle(pageId)
})

export const typedTitle = (pageId: string): TypedTitle | null => titles.get(pageId) ?? null

/**
 * To be called when pages or rows are requested. The function it returns gives the title that the answer may not have
 * yet: typed and not refused, or saved while the request was under way.
 */
export function requestTitles(): (pageId: string) => string | undefined {
  const start = clock
  return (pageId) => {
    const typed = titles.get(pageId)
    if (typed) return typed.refused ? undefined : typed.text
    return saved.findLast((one) => one.at > start && one.pageId === pageId)?.text
  }
}

/** What was typed as the title of a page and is not on the server yet; null if the server has everything. */
export const useTypedTitle = (pageId: string): TypedTitle | null =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => typedTitle(pageId),
  )
