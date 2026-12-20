import { BlockNoteEditor } from '@blocknote/core'
import { EDITOR_SCHEMA_OPTIONS } from '@twigpage/schema/editor'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { browserSchema } from '../../schema.ts'
import { extractHeadings, HEADINGS_DELAY_MS, headingsStore, indentLevels } from '../toc/headings.ts'

const editor = () => BlockNoteEditor.create({ ...EDITOR_SCHEMA_OPTIONS, schema: browserSchema })
type Doc = Parameters<typeof extractHeadings>[0]
const docOf = (e: ReturnType<typeof editor>) => e.prosemirrorState.doc as unknown as Doc

describe('table of contents', () => {
  it('finds headings in document order, also inside columns and nested blocks', () => {
    const e = editor()
    e.replaceBlocks(e.document, [
      { id: 'h1', type: 'heading', props: { level: 1 }, content: 'Intro' },
      {
        type: 'paragraph',
        content: 'Text',
        children: [{ id: 'h3', type: 'heading', props: { level: 3 }, content: 'Nested' }],
      },
      {
        type: 'columnList',
        children: [
          { type: 'column', children: [{ id: 'h2', type: 'heading', props: { level: 2 }, content: 'Left' }] },
          { type: 'column', children: [{ type: 'paragraph', content: 'Right' }] },
        ],
      },
      { id: 'empty', type: 'heading', props: { level: 2 }, content: '   ' },
    ] as never)
    expect(extractHeadings(docOf(e))).toEqual([
      { id: 'h1', level: 1, text: 'Intro' },
      { id: 'h3', level: 3, text: 'Nested' },
      { id: 'h2', level: 2, text: 'Left' },
    ])
  })

  it('indents by rank of the level, closing gaps', () => {
    const levels = indentLevels([
      { id: 'a', level: 2, text: 'a' },
      { id: 'b', level: 4, text: 'b' },
      { id: 'c', level: 2, text: 'c' },
    ])
    expect(levels).toEqual([0, 1, 0])
  })

  describe('shared store', () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    it('updates once after typing pauses, not on every change', () => {
      const e = editor()
      e.replaceBlocks(e.document, [{ id: 'h', type: 'heading', content: 'One' }] as never)
      const store = headingsStore(e)
      const listener = vi.fn()
      const stop = store.subscribe(listener)
      expect(store.get().map((h) => h.text)).toEqual(['One'])
      for (const text of ['Tw', 'Two', 'Two!']) e.updateBlock('h', { content: text } as never)
      expect(listener).not.toHaveBeenCalled()
      vi.advanceTimersByTime(HEADINGS_DELAY_MS)
      expect(listener).toHaveBeenCalledTimes(1)
      expect(store.get().map((h) => h.text)).toEqual(['Two!'])
      stop()
    })

    it('does not notify when only body text changed', () => {
      const e = editor()
      e.replaceBlocks(e.document, [
        { id: 'h', type: 'heading', content: 'Title' },
        { id: 'p', type: 'paragraph', content: 'a' },
      ] as never)
      const store = headingsStore(e)
      const listener = vi.fn()
      const stop = store.subscribe(listener)
      e.updateBlock('p', { content: 'ab' } as never)
      vi.advanceTimersByTime(HEADINGS_DELAY_MS)
      expect(listener).not.toHaveBeenCalled()
      stop()
    })

    it('is shared by all tables of contents of one editor', () => {
      const e = editor()
      const a = headingsStore(e)
      const b = headingsStore(e)
      const stopA = a.subscribe(() => {})
      expect(a.get()).toBe(b.get())
      stopA()
    })
  })
})
