import { BlockNoteEditor } from '@blocknote/core'
import { withCollaboration } from '@blocknote/core/yjs'
import { DOC_FRAGMENT, EDITOR_SCHEMA_OPTIONS, type TwigpagePartialBlock } from '@twigpage/schema/editor'
import { TextSelection } from 'prosemirror-state'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { yUndoPluginKey } from 'y-prosemirror'
import * as Y from 'yjs'
import { type BrowserEditor, browserSchema } from '../schema.ts'
import { mapOffset } from './caretHandover.ts'
import { fastSyncExtension } from './fastSync.ts'

interface Person {
  doc: Y.Doc
  editor: BrowserEditor
}

const open: Person[] = []

/** Browsers have client numbers from 2^31 on (`client-ids.ts`). */
function person(index: number): Person {
  const doc = new Y.Doc()
  doc.clientID = 0x8000_0000 + index
  const editor = BlockNoteEditor.create(
    withCollaboration({
      ...EDITOR_SCHEMA_OPTIONS,
      schema: browserSchema,
      extensions: [fastSyncExtension],
      collaboration: { fragment: doc.getXmlFragment(DOC_FRAGMENT), provider: {}, user: { name: 'A', color: '#111' } },
    }),
  ) as unknown as BrowserEditor
  const element = document.createElement('div')
  document.body.append(element)
  editor.mount(element)
  const created = { doc, editor }
  open.push(created)
  return created
}

afterEach(() => {
  for (const { doc, editor } of open.splice(0)) {
    editor.unmount()
    doc.destroy()
  }
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

/** Everything from one to the other, as one update. */
function send(from: Person, to: Person): void {
  Y.applyUpdate(to.doc, Y.encodeStateAsUpdate(from.doc, Y.encodeStateVector(to.doc)))
}

function exchange(ada: Person, ben: Person): void {
  send(ada, ben)
  send(ben, ada)
}

function typeHere({ editor }: Person, text: string): void {
  for (const letter of text) editor.prosemirrorView.dispatch(editor.prosemirrorState.tr.insertText(letter))
}

const textOf = ({ editor }: Person, id: string): string => {
  const block = editor.getBlock(id) as { content?: unknown } | undefined
  if (!Array.isArray(block?.content)) return ''
  return (block.content as { text?: string }[]).map((part) => part.text ?? '').join('')
}

const caretBlock = ({ editor }: Person): string => editor.getTextCursorPosition().block.id

const LONG = 'a neighbour with a much longer text than the block in the middle'

/** Two people on a page; Ada has typed into "two" and her caret is at its end. */
function start(blocks: TwigpagePartialBlock[], at = 'two'): [Person, Person] {
  const [ada, ben] = [person(1), person(2)]
  ada.editor.replaceBlocks(ada.editor.document, blocks)
  exchange(ada, ben)
  for (const { editor } of [ada, ben]) yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager.clear()
  ada.editor.setTextCursorPosition(at, 'end')
  typeHere(ada, ' the')
  exchange(ada, ben)
  return [ada, ben]
}

const page = (type = 'paragraph'): TwigpagePartialBlock[] => [
  { id: 'one', type: 'paragraph', content: 'One' },
  { id: 'two', type, content: 'Two:' } as TwigpagePartialBlock,
  { id: 'three', type: 'paragraph', content: 'Three' },
]

/** Ada types on, after Ben's change reached her; everything she typed is in her block, in both copies. */
function expectWhole(ada: Person, ben: Person, others: Record<string, string> = { one: 'One', three: 'Three' }): void {
  expect(caretBlock(ada)).toBe('two')
  typeHere(ada, ' words')
  exchange(ada, ben)
  for (const one of [ada, ben]) {
    expect(textOf(one, 'two')).toBe('Two: the words')
    for (const [id, text] of Object.entries(others)) expect(textOf(one, id)).toBe(text)
  }
}

describe('the caret stays in its block when somebody else writes the block anew', () => {
  it.each([
    ['paragraph', 'heading'],
    ['heading', 'paragraph'],
    ['paragraph', 'bulletListItem'],
    ['bulletListItem', 'numberedListItem'],
    ['numberedListItem', 'checkListItem'],
    ['checkListItem', 'paragraph'],
    ['paragraph', 'quote'],
    ['quote', 'heading'],
    ['paragraph', 'codeBlock'],
    ['codeBlock', 'paragraph'],
  ])('changes from %s to %s', (from, to) => {
    const [ada, ben] = start(page(from))
    ben.editor.updateBlock('two', { type: to } as never)
    exchange(ada, ben)
    expect(ada.editor.getBlock('two')!.type).toBe(to)
    expectWhole(ada, ben)
  })

  it('nests the block', () => {
    const [ada, ben] = start(page())
    ben.editor.setTextCursorPosition('two')
    ben.editor.nestBlock()
    exchange(ada, ben)
    expect(ada.editor.getBlock('one')!.children.map((block) => block.id)).toEqual(['two'])
    expectWhole(ada, ben)
  })

  it('unnests the block', () => {
    const [ada, ben] = start([
      {
        id: 'one',
        type: 'bulletListItem',
        content: 'One',
        children: [{ id: 'two', type: 'bulletListItem', content: 'Two:' }],
      },
      { id: 'three', type: 'paragraph', content: 'Three' },
    ])
    ben.editor.setTextCursorPosition('two')
    ben.editor.unnestBlock()
    exchange(ada, ben)
    expect(ada.editor.document.map((block) => block.id)).toEqual(['one', 'two', 'three'])
    expectWhole(ada, ben)
  })

  it.each(['up', 'down'])('moves the block %s', (direction) => {
    const [ada, ben] = start([
      { id: 'one', type: 'paragraph', content: LONG },
      { id: 'two', type: 'paragraph', content: 'Two:' },
      { id: 'three', type: 'paragraph', content: LONG },
    ])
    ben.editor.setTextCursorPosition('two')
    if (direction === 'up') ben.editor.moveBlocksUp()
    else ben.editor.moveBlocksDown()
    exchange(ada, ben)
    expect(ada.editor.document.map((block) => block.id)).toEqual(
      direction === 'up' ? ['two', 'one', 'three'] : ['one', 'three', 'two'],
    )
    expectWhole(ada, ben, { one: LONG, three: LONG })
  })

  it.each(['nest', 'move'])('follows the block when its parent is written anew (%s)', (action) => {
    const [ada, ben] = start([
      { id: 'zero', type: 'paragraph', content: LONG },
      { id: 'one', type: 'paragraph', content: 'One', children: [{ id: 'two', type: 'paragraph', content: 'Two:' }] },
      { id: 'three', type: 'paragraph', content: LONG },
    ])
    ben.editor.setTextCursorPosition('one')
    if (action === 'nest') ben.editor.nestBlock()
    else ben.editor.moveBlocksDown()
    exchange(ada, ben)
    expect(ada.editor.getBlock('one')!.children.map((block) => block.id)).toEqual(['two'])
    expectWhole(ada, ben, { zero: LONG, one: 'One', three: LONG })
  })

  it('follows undo and redo of the other person', () => {
    const [ada, ben] = start(page())
    ben.editor.updateBlock('two', { type: 'heading' })
    exchange(ada, ben)
    ben.editor.undo()
    exchange(ada, ben)
    expect(ada.editor.getBlock('two')!.type).toBe('paragraph')
    expect(caretBlock(ada)).toBe('two')
    ben.editor.redo()
    exchange(ada, ben)
    expect(ada.editor.getBlock('two')!.type).toBe('heading')
    expectWhole(ada, ben)
  })

  it('keeps a selection', () => {
    const [ada, ben] = start(page())
    const { from } = ada.editor.prosemirrorState.selection
    ada.editor.prosemirrorView.dispatch(
      ada.editor.prosemirrorState.tr.setSelection(
        TextSelection.create(ada.editor.prosemirrorState.doc, from - 3, from),
      ),
    )
    ben.editor.updateBlock('two', { type: 'heading' })
    exchange(ada, ben)
    const { from: first, to } = ada.editor.prosemirrorState.selection
    expect(ada.editor.prosemirrorState.doc.textBetween(first, to)).toBe('the')
    expect(caretBlock(ada)).toBe('two')
  })

  it('gives the next shortcut to the right block', () => {
    const [ada, ben] = start(page())
    ben.editor.updateBlock('two', { type: 'heading' })
    exchange(ada, ben)
    ada.editor.updateBlock(ada.editor.getTextCursorPosition().block, { type: 'quote' })
    exchange(ada, ben)
    expect(ben.editor.document.map((block) => block.type)).toEqual(['paragraph', 'quote', 'paragraph'])
  })

  it('puts the caret at the end of the new text if its offset is past it', () => {
    const [ada, ben] = start(page())
    ben.editor.updateBlock('two', { type: 'heading', content: 'Tw' })
    exchange(ada, ben)
    expect(caretBlock(ada)).toBe('two')
    typeHere(ada, 'o')
    expect(textOf(ada, 'two')).toBe('Two')
  })

  it('keeps letters typed after a change that did not know the last ones in the block', () => {
    const [ada, ben] = start(page())
    typeHere(ada, ' wo')
    ben.editor.updateBlock('two', { type: 'heading' })
    // Ben's change comes first; Ada's " wo" are gone from her copy until the server puts them back.
    send(ben, ada)
    expect(caretBlock(ada)).toBe('two')
    typeHere(ada, 'rds')
    expect(textOf(ada, 'two')).toBe('Two: therds')
    expect(textOf(ada, 'three')).toBe('Three')
  })

  it('stays in the block when both change its type at the same moment', () => {
    const [ada, ben] = start(page())
    ada.editor.updateBlock('two', { type: 'bulletListItem' })
    ben.editor.updateBlock('two', { type: 'heading' })
    send(ben, ada)
    expect(caretBlock(ada)).toBe('two')
    typeHere(ada, ' words')
    expect(textOf(ada, 'two')).toBe('Two: the words')
    expect(textOf(ada, 'three')).toBe('Three')
  })

  it('stays in its table cell when the other person adds a column', () => {
    const table = (rows: string[][]): TwigpagePartialBlock =>
      ({ id: 'two', type: 'table', content: { type: 'tableContent', rows: rows.map((cells) => ({ cells })) } }) as never
    const [ada, ben] = [person(1), person(2)]
    ada.editor.replaceBlocks(ada.editor.document, [
      table([
        ['a', 'b'],
        ['c', 'd'],
      ]),
      page()[2]!,
    ])
    exchange(ada, ben)
    const cell = ada.editor.prosemirrorState.doc.textContent.indexOf('d')
    let place = 0
    ada.editor.prosemirrorState.doc.descendants((node, position) => {
      if (node.isText && node.text === 'd') place = position + 1
    })
    expect(cell).toBeGreaterThan(-1)
    ada.editor.prosemirrorView.dispatch(
      ada.editor.prosemirrorState.tr.setSelection(TextSelection.near(ada.editor.prosemirrorState.doc.resolve(place))),
    )
    typeHere(ada, 'e')
    exchange(ada, ben)
    ben.editor.updateBlock(
      'two',
      table([
        ['new', 'a', 'b'],
        ['new', 'c', 'de'],
      ]) as never,
    )
    exchange(ada, ben)
    typeHere(ada, 'f')
    exchange(ada, ben)
    const rows = (ben.editor.getBlock('two') as unknown as { content: { rows: { cells: unknown[] }[] } }).content.rows
    const texts = rows.map((row) =>
      row.cells.map((one) => {
        const content = (one as { content?: { text: string }[] }).content ?? (one as { text: string }[])
        return content.map((part) => part.text).join('')
      }),
    )
    expect(texts).toEqual([
      ['new', 'a', 'b'],
      ['new', 'c', 'def'],
    ])
  })

  it('goes to a nearby place when the block is deleted for good, as before', () => {
    const [ada, ben] = start(page())
    ben.editor.removeBlocks(['two'])
    exchange(ada, ben)
    expect(ada.editor.getBlock('two')).toBeUndefined()
    typeHere(ada, 'x')
    exchange(ada, ben)
    expect(ben.editor.prosemirrorState.doc.textContent).toContain('x')
  })

  it('searches only what the change wrote, not the whole page', () => {
    const blocks = Array.from(
      { length: 400 },
      (_, i): TwigpagePartialBlock => ({ id: i === 200 ? 'two' : `block-${i}`, type: 'paragraph', content: `${i}` }),
    )
    const [ada, ben] = start(blocks)
    ben.editor.setTextCursorPosition('two')
    ben.editor.nestBlock()
    const update = Y.encodeStateAsUpdate(ben.doc, Y.encodeStateVector(ada.doc))
    // Block ids that the handover reads (other extensions read some of every block, which is not counted here).
    const getAttribute = Y.XmlElement.prototype.getAttribute
    let read = 0
    vi.spyOn(Y.XmlElement.prototype, 'getAttribute').mockImplementation(function (this: Y.XmlElement, name: string) {
      if (new Error().stack?.includes('caretHandover.ts:')) read += 1
      return getAttribute.call(this, name)
    })
    Y.applyUpdate(ada.doc, update)
    expect(read).toBeGreaterThan(0)
    expect(read).toBeLessThan(10)
    vi.restoreAllMocks()
    expect(caretBlock(ada)).toBe('two')
    typeHere(ada, '!')
    expect(textOf(ada, 'two')).toBe('200 the!')
  })
})

describe('the caret and own letters go along when somebody else splits the line or joins it with another one', () => {
  /** Presses a key as the editor gets it from the browser. */
  const press = ({ editor }: Person, key: string): void => {
    const view = editor.prosemirrorView
    view.someProp('handleKeyDown', (handle) => handle(view, new KeyboardEvent('keydown', { key })))
  }
  const caretAt = ({ editor }: Person, id: string, offset: number): void => {
    editor.setTextCursorPosition(id, 'start')
    const { doc, selection, tr } = editor.prosemirrorState
    editor.prosemirrorView.dispatch(tr.setSelection(TextSelection.create(doc, selection.from + offset)))
  }
  const textsOf = (one: Person): string[] => one.editor.document.map((block) => textOf(one, block.id))

  it('Enter in the middle of the line', () => {
    const [ada, ben] = start(page())
    caretAt(ben, 'two', 4)
    press(ben, 'Enter')
    exchange(ada, ben)
    typeHere(ada, ' words')
    exchange(ada, ben)
    for (const one of [ada, ben]) expect(textsOf(one)).toEqual(['One', 'Two:', ' the words', 'Three'])
  })

  it('Enter while letters are on their way', () => {
    const [ada, ben] = start(page())
    typeHere(ada, ' wo')
    caretAt(ben, 'two', 4)
    press(ben, 'Enter')
    exchange(ada, ben)
    typeHere(ada, 'rds')
    exchange(ada, ben)
    for (const one of [ada, ben]) expect(textsOf(one)).toEqual(['One', 'Two:', ' the words', 'Three'])
    // As if typed there: one undo takes them back.
    ada.editor.undo()
    expect(textsOf(ada).join('|')).not.toContain('words')
    expect(textsOf(ada)[1]).toBe('Two:')
  })

  it('Enter after the letters on their way left the caret behind', () => {
    const [ada, ben] = start(page())
    typeHere(ada, ' words')
    ada.editor.setTextCursorPosition('three', 'end')
    caretAt(ben, 'two', 4)
    press(ben, 'Enter')
    exchange(ada, ben)
    expect(caretBlock(ada)).toBe('three')
    exchange(ada, ben)
    for (const one of [ada, ben]) expect(textsOf(one)).toEqual(['One', 'Two:', ' the words', 'Three'])
  })

  it('the caret stays in the upper line if it was there', () => {
    const [ada, ben] = start(page())
    caretAt(ada, 'two', 3)
    caretAt(ben, 'two', 4)
    press(ben, 'Enter')
    exchange(ada, ben)
    typeHere(ada, 'x')
    exchange(ada, ben)
    for (const one of [ada, ben]) expect(textsOf(one)).toEqual(['One', 'Twox:', ' the', 'Three'])
  })

  it('letters typed into the upper line after the split stay there', () => {
    const [ada, ben] = start(page())
    caretAt(ben, 'two', 4)
    press(ben, 'Enter')
    exchange(ada, ben)
    ada.editor.setTextCursorPosition('two', 'end')
    typeHere(ada, ' new')
    ben.editor.updateBlock('three', { type: 'heading' })
    exchange(ada, ben)
    for (const one of [ada, ben]) expect(textsOf(one)).toEqual(['One', 'Two: new', ' the', 'Three'])
  })

  it('Backspace at the start of the line, and Delete at the end of the one before', () => {
    for (const key of ['Backspace', 'Delete']) {
      const [ada, ben] = start(page())
      if (key === 'Backspace') caretAt(ben, 'two', 0)
      else ben.editor.setTextCursorPosition('one', 'end')
      press(ben, key)
      exchange(ada, ben)
      expect(caretBlock(ada)).toBe('one')
      typeHere(ada, ' words')
      exchange(ada, ben)
      for (const one of [ada, ben]) expect(textsOf(one), key).toEqual(['OneTwo: the words', 'Three'])
    }
  })

  it('deleting from the line before into this one', () => {
    const [ada, ben] = start(page())
    caretAt(ben, 'one', 2)
    const { from } = ben.editor.prosemirrorState.selection
    caretAt(ben, 'two', 3)
    const { doc, selection, tr } = ben.editor.prosemirrorState
    ben.editor.prosemirrorView.dispatch(tr.setSelection(TextSelection.create(doc, from, selection.from)))
    press(ben, 'Backspace')
    exchange(ada, ben)
    typeHere(ada, ' words')
    exchange(ada, ben)
    for (const one of [ada, ben]) expect(textsOf(one)).toEqual(['On: the words', 'Three'])
  })

  it('the caret does not go into a word of somebody else that begins like the own one', () => {
    const [ada, ben] = start(page())
    typeHere(ada, ' there')
    ben.editor.updateBlock('two', { type: 'heading' })
    send(ben, ada)
    // Ben's word arrives before the server has put Ada's back.
    ben.editor.setTextCursorPosition('two', 'end')
    typeHere(ben, ' that')
    send(ben, ada)
    expect(textOf(ada, 'two')).toBe('Two: the that')
    typeHere(ada, '!')
    expect(textOf(ada, 'two')).toMatch(/^Two: the! that$|^Two: the that!$/)
  })
})

describe('mapOffset', () => {
  it.each([
    ['Two: the word', 'Two: the word', 13, 13, ''],
    ['Two: the word', 'Two: the wo', 13, 11, 'rd'],
    ['Two: XY tail', 'Two:  tail', 7, 5, 'XY'],
    ['Two: the', 'Tw', 8, 2, 'o: the'],
    ['abc', 'xabc', 1, 2, ''],
    ['', 'new', 0, 0, ''],
    // What was just typed is missing, not the same letters after the caret.
    ['hello hello there', 'hello there', 6, 0, 'hello '],
    ['it is is', 'it is', 5, 2, ' is'],
    ['it is is', 'it is', 2, 2, ''],
  ])('%j to %j at %i', (before, now, offset, expected, letters) => {
    expect(mapOffset(before, now, offset)).toEqual({ offset: expected, letters })
  })
})
