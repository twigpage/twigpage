import { BlockNoteEditor } from '@blocknote/core'
import { withCollaboration } from '@blocknote/core/yjs'
import { DOC_FRAGMENT, EDITOR_SCHEMA_OPTIONS } from '@twigpage/schema/editor'
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { browserSchema, commentMarkExtension } from '../schema.ts'
import {
  blockIdAt,
  liveRange,
  OBJECT_CHAR,
  occurrenceAt,
  passageFromRange,
  rangeOfPassage,
  trimRange,
} from './passage.ts'

function editorWith(content: unknown[]) {
  return BlockNoteEditor.create({
    ...EDITOR_SCHEMA_OPTIONS,
    schema: browserSchema,
    extensions: [commentMarkExtension],
    initialContent: content as never,
  })
}

/** Document position of the n-th character of a block's text. */
function posOf(editor: ReturnType<typeof editorWith>, blockId: string, offset: number): number {
  let result = -1
  editor.prosemirrorState.doc.descendants((node, pos) => {
    if (node.type.name === 'blockContainer' && node.attrs['id'] === blockId) result = pos + 2 + offset
    return result < 0
  })
  return result
}

describe('commented passages', () => {
  it('counts overlapping occurrences like the server', () => {
    expect(occurrenceAt('aaaa', 'aa', 0)).toBe(0)
    expect(occurrenceAt('aaaa', 'aa', 1)).toBe(1)
    expect(occurrenceAt('aaaa', 'aa', 2)).toBe(2)
    expect(occurrenceAt('one two one', 'one', 8)).toBe(1)
    expect(occurrenceAt('one two one', 'one', 4)).toBeNull()
  })

  it('trims white space around the selection', () => {
    expect(trimRange('  word ', 3)).toEqual({ text: 'word', offset: 5 })
  })

  it('finds the block, text and occurrence of a selection', () => {
    const editor = editorWith([
      { id: 'b1', type: 'paragraph', content: 'the cat and the cat' },
      { id: 'b2', type: 'paragraph', content: 'other' },
    ])
    const doc = editor.prosemirrorState.doc
    const from = posOf(editor, 'b1', 16)
    expect(passageFromRange(doc, from, from + 3)).toEqual({ blockId: 'b1', text: 'cat', occurrence: 1 })
    expect(blockIdAt(doc, posOf(editor, 'b2', 2))).toBe('b2')
  })

  it('limits a selection across blocks to the first block', () => {
    const editor = editorWith([
      { id: 'b1', type: 'paragraph', content: 'first block' },
      { id: 'b2', type: 'paragraph', content: 'second' },
    ])
    const doc = editor.prosemirrorState.doc
    const passage = passageFromRange(doc, posOf(editor, 'b1', 6), posOf(editor, 'b2', 3))
    expect(passage).toEqual({ blockId: 'b1', text: 'block', occurrence: 0 })
  })

  it('counts inline objects such as mentions as one character', () => {
    const editor = editorWith([
      {
        id: 'b1',
        type: 'paragraph',
        content: [
          { type: 'text', text: 'ask ', styles: {} },
          { type: 'userMention', props: { userId: 'u' } },
          { type: 'text', text: ' now', styles: {} },
        ],
      },
    ])
    const doc = editor.prosemirrorState.doc
    const passage = passageFromRange(doc, posOf(editor, 'b1', 0), posOf(editor, 'b1', 9))
    expect(passage).toEqual({ blockId: 'b1', text: `ask ${OBJECT_CHAR} now`, occurrence: 0 })
  })

  it('has nothing to comment on in an empty selection', () => {
    const editor = editorWith([{ id: 'b1', type: 'paragraph', content: 'text' }])
    const pos = posOf(editor, 'b1', 1)
    expect(passageFromRange(editor.prosemirrorState.doc, pos, pos)).toBeNull()
  })
})

describe('finding a passage again', () => {
  const mention = { type: 'userMention', props: { userId: 'u' } }
  const editor = editorWith([
    { id: 'b1', type: 'paragraph', content: ['the cat, ', mention, ' and the cat'] },
    {
      id: 'b2',
      type: 'bulletListItem',
      content: 'list',
      children: [{ id: 'b3', type: 'paragraph', content: 'the cat' }],
    },
  ])
  const doc = editor.prosemirrorState.doc

  it('is the reverse of taking it from a selection, also behind a mention and in nested blocks', () => {
    for (const [blockId, offset, length] of [
      ['b1', 4, 3],
      ['b1', 19, 3],
      ['b1', 4, 18],
      ['b3', 0, 7],
    ] as const) {
      const from = posOf(editor, blockId, offset)
      const passage = passageFromRange(doc, from, from + length)
      expect(passage?.blockId).toBe(blockId)
      expect(rangeOfPassage(doc, passage!)).toEqual({ from, to: from + length })
    }
  })

  it('finds nothing when the words or the block are gone', () => {
    expect(rangeOfPassage(doc, { blockId: 'b1', text: 'cat', occurrence: 2 })).toBeNull()
    expect(rangeOfPassage(doc, { blockId: 'b1', text: 'dog', occurrence: 0 })).toBeNull()
    expect(rangeOfPassage(doc, { blockId: 'gone', text: 'cat', occurrence: 0 })).toBeNull()
  })
})

describe('a passage while the text changes', () => {
  const open: { unmount(): void }[] = []
  afterEach(() => {
    for (const editor of open.splice(0)) editor.unmount()
  })

  /** Two people in the same document, each change sent to the other at once. */
  function together(content: unknown[]) {
    const docs = [new Y.Doc(), new Y.Doc()]
    docs.forEach((doc, index) => {
      doc.on('update', (update: Uint8Array, origin: unknown) => {
        if (origin !== 'sent') Y.applyUpdate(docs[1 - index]!, update, 'sent')
      })
    })
    const editors = docs.map((doc) => {
      const options = withCollaboration({
        ...EDITOR_SCHEMA_OPTIONS,
        schema: browserSchema,
        extensions: [commentMarkExtension],
        collaboration: { fragment: doc.getXmlFragment(DOC_FRAGMENT), user: { name: 'A', color: '#000' }, provider: {} },
      })
      const editor = BlockNoteEditor.create(options)
      editor.mount(document.createElement('div'))
      open.push(editor)
      return editor
    })
    editors[0]!.replaceBlocks(editors[0]!.document, content as never)
    return editors as [(typeof editors)[0], (typeof editors)[0]]
  }
  const insert = (editor: ReturnType<typeof together>[0], text: string, offset: number) => {
    const pos = posOf(editor as never, 'b1', offset)
    editor.transact((tr) => tr.insertText(text, pos))
  }
  const words = (editor: ReturnType<typeof together>[0], range: { from: number; to: number } | null) =>
    range && editor.prosemirrorState.doc.textBetween(range.from, range.to)

  it('moves with the text, whoever changes it', () => {
    const [mine, theirs] = together([
      { id: 'b1', type: 'paragraph', content: 'the red cat sleeps' },
      { id: 'b2', type: 'paragraph', content: 'other' },
    ])
    const from = posOf(mine as never, 'b1', 4)
    const range = liveRange(mine, { from, to: from + 7 })
    expect(words(mine, range())).toBe('red cat')
    theirs.insertBlocks([{ type: 'paragraph', content: 'A new first line' }], 'b1', 'before')
    expect(words(mine, range())).toBe('red cat')
    insert(mine, 'very ', 0)
    expect(words(mine, range())).toBe('red cat')
    insert(theirs, 'big ', 13)
    expect(words(mine, range())).toBe('red big cat')
  })

  it('ends when the block is deleted', () => {
    const [mine, theirs] = together([
      { id: 'b1', type: 'paragraph', content: 'the red cat sleeps' },
      { id: 'b2', type: 'paragraph', content: 'other' },
    ])
    const from = posOf(mine as never, 'b1', 4)
    const range = liveRange(mine, { from, to: from + 7 })
    theirs.removeBlocks(['b1'])
    expect(range()).toBeNull()
  })
})
