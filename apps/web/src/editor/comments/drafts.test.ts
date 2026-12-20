import type { CommentThread } from '@twigpage/schema/api'
import { afterEach, describe, expect, it } from 'vitest'
import { allUnsent, forgetUnsent } from '../../lib/unsent.ts'
import { draftPlace, hasDraft, keepDraft, moveToPage, rescueDrafts, setDraftPlace } from './drafts.ts'

const typed = (text: string, name?: string) => ({ text, mentions: name ? [{ id: name.toLowerCase(), name }] : [] })
const thread = (id: string, ...comments: [string, string | null][]) =>
  ({ id, comments: comments.map(([id, body]) => ({ id, body })) }) as unknown as CommentThread

afterEach(forgetUnsent)

describe('half-written comments', () => {
  it('are unsent work until they are sent, thrown away or emptied', () => {
    keepDraft('p1', 'reply:t1', typed('Half a'))
    keepDraft('p1', 'page', typed('Another'))
    expect(allUnsent()).toMatchObject([
      { kind: 'comment', pageId: 'p1', fate: 'kept' },
      { kind: 'comment', pageId: 'p1', fate: 'kept' },
    ])
    keepDraft('p1', 'reply:t1', null)
    keepDraft('p1', 'page', typed('  '))
    expect(allUnsent()).toEqual([])
    expect(hasDraft('p1', 'page')).toBe(false)
  })

  it('are thrown away from the hint about other pages too', () => {
    keepDraft('p1', 'reply:t1', typed('Half a'))
    for (const one of allUnsent()) one.discard?.()
    expect(hasDraft('p1', 'reply:t1')).toBe(false)
    expect(allUnsent()).toEqual([])
  })

  it('keep their place in the text as long as something is typed', () => {
    const place = { kind: 'block', blockId: 'b1' } as const
    setDraftPlace('p1', place)
    expect(draftPlace('p1')).toBeNull()
    keepDraft('p1', 'place', typed('Half a'))
    expect(draftPlace('p1')).toEqual(place)
    expect(draftPlace('p2')).toBeNull()
  })

  it('go to the field for the whole page when their thread or comment is deleted', () => {
    keepDraft('p1', 'reply:t1', typed('To somebody @Ada', 'Ada'))
    keepDraft('p1', 'edit:c2', typed('A better text'))
    keepDraft('p1', 'edit:c3', typed('Stays'))
    keepDraft('p2', 'reply:t1', typed('On another page'))
    const threads = [thread('t2', ['c2', null], ['c3', 'Text'])]
    expect(rescueDrafts('p1', threads)).toBe(true)
    expect(hasDraft('p1', 'reply:t1')).toBe(false)
    expect(hasDraft('p1', 'edit:c2')).toBe(false)
    expect(hasDraft('p1', 'edit:c3')).toBe(true)
    expect(hasDraft('p1', 'page')).toBe(true)
    expect(hasDraft('p2', 'reply:t1')).toBe(true)
    expect(rescueDrafts('p1', threads)).toBe(false)
  })

  it('never replace what is in the field for the whole page already', () => {
    keepDraft('p1', 'page', typed('First', 'Ada'))
    keepDraft('p1', 'place', typed('Second', 'Sam'))
    moveToPage('p1', 'place')
    expect(allUnsent()).toHaveLength(1)
    expect(allUnsent()[0]?.text?.({} as never)).toBe('First\n\nSecond')
  })
})
