import { BlockNoteEditor, type ExtensionFactoryInstance } from '@blocknote/core'
import { withCollaboration } from '@blocknote/core/yjs'
import { DOC_FRAGMENT, EDITOR_SCHEMA_OPTIONS, type TwigpagePartialBlock } from '@twigpage/schema/editor'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { yUndoPluginKey, yXmlFragmentToProseMirrorRootNode } from 'y-prosemirror'
import * as Y from 'yjs'
import { type BrowserEditor, browserSchema } from '../schema.ts'
import { bindingOf, fastSyncExtension } from './fastSync.ts'

interface Person {
  doc: Y.Doc
  editor: BrowserEditor
}

const open: Person[] = []

function person(clientId: number, extensions: ExtensionFactoryInstance[]): Person {
  const doc = new Y.Doc()
  doc.clientID = clientId
  const editor = BlockNoteEditor.create(
    withCollaboration({
      ...EDITOR_SCHEMA_OPTIONS,
      schema: browserSchema,
      extensions,
      collaboration: {
        fragment: doc.getXmlFragment(DOC_FRAGMENT),
        provider: {},
        user: { name: 'Ada', color: '#111111' },
      },
    }),
  ) as unknown as BrowserEditor
  const element = document.createElement('div')
  document.body.append(element)
  const created = { doc, editor }
  open.push(created)
  editor.mount(element)
  return created
}

const fast = (clientId: number) => person(clientId, [fastSyncExtension])
/** The same editor with y-prosemirror as it is. */
const standard = (clientId: number) => person(clientId, [])

afterEach(() => {
  for (const { doc, editor } of open.splice(0)) {
    editor.unmount()
    doc.destroy()
  }
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

function exchange(people: Person[]): void {
  const updates = people.map(({ doc }) => Y.encodeStateAsUpdate(doc))
  for (const { doc } of people) for (const update of updates) Y.applyUpdate(doc, update)
}

const shownBy = ({ editor }: Person) => editor.prosemirrorState.doc
const storedBy = ({ doc, editor }: Person) =>
  yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment(DOC_FRAGMENT), editor.pmSchema)

/**
 * What the editor shows, what Yjs holds and what everybody else has must be the same. Ids are left out: if two people
 * create the same block at the same time (both undo a removal), BlockNote gives one of them a new id, with and without
 * the fast connection, and stores it only with the next change.
 */
function expectSame(people: Person[]): void {
  const content = (node: { toJSON(): unknown }) =>
    JSON.parse(JSON.stringify(node.toJSON(), (key, value: unknown) => (key === 'id' ? undefined : value)))
  const [first] = people
  for (const each of people) {
    expect(content(shownBy(each))).toEqual(content(storedBy(each)))
    expect(content(shownBy(each))).toEqual(content(shownBy(first!)))
  }
}

const paragraphs = (count: number): TwigpagePartialBlock[] =>
  Array.from({ length: count }, (_, i) => ({ id: `block-${i}`, type: 'paragraph', content: `Paragraph ${i}` }))

/** Types at the end of a block, the way a key press arrives: one transaction that inserts text. */
function type({ editor }: Person, blockId: string, text: string): void {
  editor.setTextCursorPosition(blockId, 'end')
  editor.prosemirrorView.dispatch(editor.prosemirrorState.tr.insertText(text))
}

/** Types where the caret is. */
function typeHere({ editor }: Person, text: string): void {
  if (text) editor.prosemirrorView.dispatch(editor.prosemirrorState.tr.insertText(text))
}

describe('fast connection to Yjs', () => {
  it('writes a key press without comparing the other blocks', () => {
    const ada = fast(1)
    ada.editor.replaceBlocks(ada.editor.document, paragraphs(300))
    type(ada, 'block-10', 'a')
    const compared = vi.spyOn(Y.XmlText.prototype, 'toDelta')
    const created = vi.spyOn(Y.XmlElement.prototype, 'getAttributes')
    type(ada, 'block-200', 'b')
    type(ada, 'block-200', 'c')
    // Two per key: whether the text of the paragraph differs. The standard connection reads all 300 texts.
    expect(compared.mock.calls.length).toBeLessThan(8)
    expect(created.mock.calls.length).toBeLessThan(16)
    expectSame([ada])
  })

  it('applies a change from somebody else as exactly that change', () => {
    const [ada, ben] = [fast(1), fast(2)]
    ada.editor.replaceBlocks(ada.editor.document, paragraphs(50))
    exchange([ada, ben])
    const before = shownBy(ben)
    const steps: [number, number, number][] = []
    ben.editor._tiptapEditor.on('transaction', ({ transaction }) => {
      for (const map of transaction.mapping.maps)
        map.forEach((from, to, _start, end) => {
          steps.push([from, to, end - from])
        })
    })
    type(ada, 'block-20', 'x')
    exchange([ada, ben])
    expect(steps).toHaveLength(1)
    expect(steps[0]![1] - steps[0]![0]).toBe(0)
    expect(steps[0]![2]).toBe(1)
    // All other blocks are still the same objects, so nothing is drawn or computed again for them.
    const [group, next] = [before.firstChild!, shownBy(ben).firstChild!]
    const kept = Array.from({ length: 50 }, (_, i) => group.child(i) === next.child(i))
    expect(kept.filter((same) => !same)).toHaveLength(1)
    expectSame([ada, ben])
  })

  it('keeps the caret in its text when somebody writes above', () => {
    const [ada, ben] = [fast(1), fast(2)]
    ada.editor.replaceBlocks(ada.editor.document, paragraphs(5))
    exchange([ada, ben])
    ben.editor.setTextCursorPosition('block-3', 'end')
    type(ada, 'block-1', ' longer')
    ada.editor.insertBlocks([{ type: 'heading', content: 'New' }], 'block-0', 'before')
    exchange([ada, ben])
    expect(ben.editor.getTextCursorPosition().block.id).toBe('block-3')
    type(ben, 'block-3', '!')
    expect(shownBy(ben).textContent).toContain('Paragraph 3!')
  })

  it.each([
    ['different words', 'alpha one', 'bravo two'],
    ['the same words', 'note number', 'note number'],
    ['almost the same words', 'note [P1-171]', 'note [P2-167]'],
  ])('keeps the letters of two people together who write at the same place: %s', (_, first, second) => {
    for (const rhythm of [1, 2, 3]) {
      const people = [fast(1), fast(2)]
      const [ada, ben] = people as [Person, Person]
      ada.editor.replaceBlocks(ada.editor.document, paragraphs(2))
      exchange(people)
      for (const { editor } of people) editor.setTextCursorPosition('block-1', 'end')
      for (let i = 0; i < Math.max(first.length, second.length); i++) {
        typeHere(ada, first[i] ?? '')
        if (rhythm === 3) exchange(people)
        typeHere(ben, second[i] ?? '')
        if (i % rhythm === 0) exchange(people)
      }
      exchange(people)
      const { content } = ada.editor.getBlock('block-1') as unknown as { content: { text: string }[] }
      const text = content.map((part) => part.text).join('')
      expect([`Paragraph 1${first}${second}`, `Paragraph 1${second}${first}`]).toContain(text)
      expectSame(people)
    }
  })

  it('moves a block without touching the blocks it passes', () => {
    const [ada, ben] = [fast(1), fast(2)]
    ada.editor.replaceBlocks(ada.editor.document, paragraphs(5))
    exchange([ada, ben])
    const words = [0, 2, 3, 4].map((i) => ({ id: `block-${i}`, text: `Paragraph ${i} word${i}` }))
    for (const [at, { id }] of words.entries()) type(ben, id, ` word${[0, 2, 3, 4][at]}`)
    const [moved] = ada.editor.document.slice(1, 2)
    yUndoPluginKey.getState(ada.editor.prosemirrorState)?.undoManager.clear()
    ada.editor.transact(() => {
      ada.editor.removeBlocks(['block-1'])
      ada.editor.insertBlocks([moved!], 'block-3', 'after')
    })
    exchange([ada, ben])
    expect(ada.editor.document.map(({ id }) => id)).toEqual([0, 2, 3, 1, 4].map((i) => `block-${i}`))
    for (const { id, text } of words)
      expect(ada.editor.getBlock(id)).toMatchObject({ content: [{ type: 'text', text }] })
    expectSame([ada, ben])
    ada.editor.undo()
    exchange([ada, ben])
    expect(ada.editor.document.map(({ id }) => id)).toEqual([0, 1, 2, 3, 4].map((i) => `block-${i}`))
    expectSame([ada, ben])
  })

  it('moves a block next to two copies of another without rewriting a block in place', () => {
    const [ada, ben] = [fast(1), fast(2)]
    ada.editor.replaceBlocks(ada.editor.document, paragraphs(5))
    exchange([ada, ben])
    for (const { editor } of [ada, ben]) yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager.clear()
    // Both move the same block at the same moment: until the server keeps one, both copies are on the page.
    const move = ({ editor }: Person, id: string, after: string) =>
      editor.transact(() => {
        const block = editor.getBlock(id)!
        editor.removeBlocks([id])
        editor.insertBlocks([block], after, 'after')
      })
    move(ada, 'block-1', 'block-3')
    move(ben, 'block-1', 'block-4')
    exchange([ada, ben])
    const containers = () =>
      [...ada.doc.getXmlFragment(DOC_FRAGMENT).createTreeWalker((type) => type instanceof Y.XmlElement)].filter(
        (type): type is Y.XmlElement => type instanceof Y.XmlElement && type.nodeName === 'blockContainer',
      )
    expect(containers().filter((element) => element.getAttribute('id') === 'block-1')).toHaveLength(2)
    const ids = new Map(containers().map((element) => [element, element.getAttribute('id')]))
    move(ada, 'block-2', 'block-4')
    // A block that moves gets an element of its own; y-prosemirror would pair the blocks by position and write another
    // block's id and text into the copy of the moved one, whose author's undo then deleted that block.
    for (const element of containers()) if (ids.has(element)) expect(element.getAttribute('id')).toBe(ids.get(element))
    exchange([ada, ben])
    ben.editor.undo()
    exchange([ada, ben])
    const texts = shownBy(ada).textContent
    for (const i of [0, 2, 3, 4]) expect(texts).toContain(`Paragraph ${i}`)
    expectSame([ada, ben])
  })

  it('undoes only the own change', () => {
    const [ada, ben] = [fast(1), fast(2)]
    ada.editor.replaceBlocks(ada.editor.document, paragraphs(5))
    exchange([ada, ben])
    type(ben, 'block-2', ' from Ben')
    exchange([ada, ben])
    type(ada, 'block-2', ' and Ada')
    exchange([ada, ben])
    ben.editor.undo()
    exchange([ada, ben])
    expect(shownBy(ada).textContent).toContain('Paragraph 2 and Ada')
    expect(shownBy(ada).textContent).not.toContain('from Ben')
    expectSame([ada, ben])
  })

  it('writes a change that another extension adds to a change from somebody else', () => {
    const [ada, ben] = [fast(1), fast(2)]
    ada.editor.replaceBlocks(ada.editor.document, paragraphs(3))
    exchange([ada, ben])
    // Not through the binding: the editor changes while the remote change is being applied.
    const view = ben.editor.prosemirrorView
    const binding = bindingOf(view.state)!
    const dispatch = view.dispatch.bind(view)
    let added = false
    vi.spyOn(view, 'dispatch').mockImplementation((tr) => {
      if (!added && tr.docChanged) {
        added = true
        tr.insertText('!', tr.doc.content.size - 3)
      }
      dispatch(tr)
    })
    type(ada, 'block-0', '?')
    exchange([ada, ben])
    expect(added).toBe(true)
    expect(binding.prosemirrorView).toBe(view)
    type(ben, 'block-1', '.')
    expect(shownBy(ben).toJSON()).toEqual(storedBy(ben).toJSON())
  })

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('gives the same documents as the standard connection (run %i)', (seed) => {
    const random = randomNumbers(seed * 7919)
    const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!
    const people = [fast(1), fast(2), standard(3)]
    people[0]!.editor.replaceBlocks(people[0]!.editor.document, [
      ...paragraphs(6),
      { type: 'bulletListItem', content: 'One', children: [{ type: 'bulletListItem', content: 'Two' }] },
      { type: 'callout', content: 'Careful' },
      { type: 'table', content: { type: 'tableContent', rows: [{ cells: ['a', 'b'] }, { cells: ['c', 'd'] }] } },
      { type: 'codeBlock', props: { language: 'text' }, content: 'let x = 1' },
    ])
    exchange(people)
    // Undoing the start would leave an empty Yjs document, for which every editor shows a paragraph of its own.
    for (const { editor } of people) yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager.clear()
    for (let round = 0; round < 25; round++) {
      // Several changes before anybody hears of them, so that they really meet.
      for (let i = 0; i < 3; i++) change(pick(people), random, pick)
      exchange(people)
      exchange(people)
      expectSame(people)
    }
  })
})

type Pick = <T>(list: readonly T[]) => T

/** One thing a person does somewhere on the page. */
function change({ editor }: Person, random: () => number, pick: Pick): void {
  const all: { id: string; type: string; children: unknown[] }[] = []
  editor.forEachBlock((block) => {
    all.push(block)
    return true
  })
  const block = pick(all)
  const text = pick(['a', 'word ', '😀', 'ä', ' more text'])
  const state = editor.prosemirrorState
  const places: [number, number][] = []
  state.doc.descendants((node, position) => {
    if (node.isTextblock) places.push([position + 1, position + 1 + node.content.size])
  })
  const [from, to] = pick(places)
  const anywhere = from + Math.floor(random() * (to - from + 1))
  // A caret is never inside of an emoji.
  const inEmoji = /[\uD800-\uDBFF]/.test(state.doc.textBetween(Math.max(from, anywhere - 1), anywhere))
  const place = inEmoji ? anywhere - 1 : anywhere
  switch (pick(['type', 'type', 'type', 'bold', 'delete', 'insert', 'remove', 'turn', 'indent', 'move', 'undo'])) {
    case 'type':
      editor.prosemirrorView.dispatch(state.tr.insertText(text, place))
      return
    case 'bold':
      editor.prosemirrorView.dispatch(state.tr.addMark(from, place, state.schema.marks['bold']!.create()))
      return
    case 'delete':
      editor.prosemirrorView.dispatch(state.tr.delete(from, place))
      return
    case 'insert':
      editor.insertBlocks([{ type: pick(['paragraph', 'heading', 'callout']), content: text }], block.id, 'after')
      return
    case 'remove':
      if (all.length > 4 && block.children.length === 0) editor.removeBlocks([block.id])
      return
    case 'turn':
      if (['paragraph', 'heading', 'bulletListItem', 'callout'].includes(block.type))
        editor.updateBlock(block.id, { type: pick(['paragraph', 'heading', 'bulletListItem', 'callout']) })
      return
    case 'indent':
      editor.setTextCursorPosition(block.id, 'start')
      if (editor.canNestBlock()) editor.nestBlock()
      return
    case 'move':
      editor.setTextCursorPosition(block.id, 'start')
      if (random() < 0.5) editor.moveBlocksUp()
      else editor.moveBlocksDown()
      return
    case 'undo':
      editor.undo()
  }
}

/** Mulberry32: the same numbers for the same seed in every run. */
function randomNumbers(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}
