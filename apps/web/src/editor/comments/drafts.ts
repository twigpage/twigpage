import type { CommentThread } from '@twigpage/schema/api'
import { useSyncExternalStore } from 'react'
import { setUnsent } from '../../lib/unsent.ts'
import type { MentionRef } from './body.ts'
import type { PassageRef } from './passage.ts'

/**
 * Half-written comments of this tab. They are kept outside the fields, which come and go with clicks, panels, pages and
 * what others do, until they are sent or thrown away with "Cancel" or by emptying the field.
 */
export interface CommentDraft {
  readonly text: string
  readonly mentions: readonly MentionRef[]
}

/** Where a new comment goes: a passage, a block, or the whole page. */
export type DraftTarget =
  { kind: 'passage'; passage: PassageRef } | { kind: 'block'; blockId: string } | { kind: 'page' }

/** What the text is for. One reply per thread, one change per comment, one comment on the page, one on a place in it. */
export type DraftKey = `reply:${string}` | `edit:${string}` | 'page' | 'place'

const drafts = new Map<string, CommentDraft>()
/** Where the comment on a place in the text goes, by page. */
const places = new Map<string, DraftTarget>()
const listeners = new Set<() => void>()

const idOf = (pageId: string, key: DraftKey) => `${pageId}/${key}`

const readDraft = (pageId: string, key: DraftKey): CommentDraft | null => drafts.get(idOf(pageId, key)) ?? null

/** Keeps what is in a field, or with `null` forgets it, because it is sent or the person does not want it. */
export function keepDraft(pageId: string, key: DraftKey, draft: CommentDraft | null): void {
  const id = idOf(pageId, key)
  if (draft) drafts.set(id, draft)
  else if (!drafts.delete(id)) return
  setUnsent(
    `comment:${id}`,
    hasDraft(pageId, key)
      ? {
          kind: 'comment',
          pageId,
          fate: 'kept',
          text: () => readDraft(pageId, key)?.text ?? '',
          discard: () => keepDraft(pageId, key, null),
        }
      : null,
  )
  for (const listener of listeners) listener()
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Something is typed. An empty field, or only spaces in it, is nothing to lose. */
export const hasDraft = (pageId: string, key: DraftKey): boolean => (readDraft(pageId, key)?.text.trim() ?? '') !== ''

export const useDraft = (pageId: string, key: DraftKey): CommentDraft | null =>
  useSyncExternalStore(subscribe, () => readDraft(pageId, key))

/** Whether the thread has a half-written reply, or a comment whose change is not saved. */
const threadHasDraft = (pageId: string, thread: CommentThread): boolean =>
  hasDraft(pageId, `reply:${thread.id}`) || thread.comments.some((comment) => hasDraft(pageId, `edit:${comment.id}`))

export const useHasDraft = (pageId: string, key: DraftKey): boolean =>
  useSyncExternalStore(subscribe, () => hasDraft(pageId, key))

export const useThreadHasDraft = (pageId: string, thread: CommentThread): boolean =>
  useSyncExternalStore(subscribe, () => threadHasDraft(pageId, thread))

/** The ids of the threads with something half-written, as one text so that it only changes when they do. */
export const useThreadsWithDraft = (pageId: string, threads: readonly CommentThread[]): string =>
  useSyncExternalStore(subscribe, () =>
    threads
      .filter((thread) => threadHasDraft(pageId, thread))
      .map((thread) => thread.id)
      .join(' '),
  )

export const draftPlace = (pageId: string): DraftTarget | null =>
  hasDraft(pageId, 'place') ? (places.get(pageId) ?? null) : null

export function setDraftPlace(pageId: string, target: DraftTarget): void {
  places.set(pageId, target)
}

/** Puts a draft whose place is gone into the field for the whole page, behind what is there. */
export function moveToPage(pageId: string, key: DraftKey): void {
  const draft = readDraft(pageId, key)
  if (!draft) return
  const there = hasDraft(pageId, 'page') ? readDraft(pageId, 'page') : null
  keepDraft(pageId, 'page', {
    text: there ? `${there.text}\n\n${draft.text}` : draft.text,
    mentions: [...(there?.mentions ?? []), ...draft.mentions],
  })
  keepDraft(pageId, key, null)
}

/** Moves replies and changes whose thread or comment is gone. Says whether there were any. */
export function rescueDrafts(pageId: string, threads: readonly CommentThread[]): boolean {
  const there = new Set<string>(['page', 'place'])
  for (const thread of threads) {
    there.add(`reply:${thread.id}`)
    for (const comment of thread.comments) if (comment.body !== null) there.add(`edit:${comment.id}`)
  }
  const prefix = `${pageId}/`
  const lost = [...drafts.keys()]
    .filter((id) => id.startsWith(prefix) && !there.has(id.slice(prefix.length)))
    .map((id) => id.slice(prefix.length) as DraftKey)
    .filter((key) => hasDraft(pageId, key))
  for (const key of lost) moveToPage(pageId, key)
  return lost.length > 0
}
