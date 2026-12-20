// @vitest-environment jsdom
import { BlockNoteEditor } from '@blocknote/core'
import { withCollaboration } from '@blocknote/core/yjs'
import {
  createTwigpageSchema,
  DOC_FRAGMENT,
  EDITOR_SCHEMA_OPTIONS,
  isServerClientId,
  standIns,
  type TwigpageEditor,
} from '@twigpage/schema/editor'
import { markdownToBlocks } from '@twigpage/schema/markdown'
import { afterEach, describe, expect, it } from 'vitest'
import { yUndoPluginKey, yXmlFragmentToProseMirrorRootNode } from 'y-prosemirror'
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness'
import * as Y from 'yjs'
import { allSuspects, repairBlocks } from '../../apps/server/src/docs/repair-blocks.ts'
import { LostWords, Rescue } from '../../apps/server/src/docs/rescue.ts'
import { applyOperations, checksum, stateToBlocks } from '../../apps/server/src/docs/ydoc.ts'
import { fastSyncExtension } from '../../apps/web/src/editor/performance/fastSync.ts'
import { changesOfOthers } from '../../apps/web/src/editor/performance/otherPeople.ts'

/**
 * People change the type of the same block, nest, move and delete blocks, remove columns, undo and type, in editors as
 * in the browser, while an agent changes the page on the server. Every update passes the server (`Rescue`, as in
 * `live.ts`), which alone repairs blocks that the schema does not allow; browsers show them as well as they can until
 * then (`fitNodes.ts`). Every typed word must be on the page, in what its author is told, or have been deleted by
 * somebody who saw it.
 *
 * `FC_SEED` (one seed or several, separated by commas) and `FC_RUNS` (runs per seed) give other runs, for example
 * `FC_SEED=1234 FC_RUNS=1000 pnpm --filter @twigpage/chaos test blocks`. Editors leave some memory behind, so more than
 * about 1,500 runs need several processes. `BLOCKS_TRACE=1` prints what happened in a run that misses words.
 */

/**
 * The browser's schema without its React views, which need a React editor: the ProseMirror structure is the same
 * (`apps/web/src/editor/schema.test.ts`).
 */
const schema = createTwigpageSchema()

interface Person {
  doc: Y.Doc
  editor: TwigpageEditor
  /** The cursors, which everybody sees at once. */
  awareness: Awareness
  /** Updates from the server, not delivered yet. */
  inbox: Uint8Array[]
  /** Own updates, not sent yet. */
  outbox: Uint8Array[]
}

const NET = 'net'
const open: Person[] = []

afterEach(() => {
  for (const { doc, editor, awareness } of open.splice(0)) {
    editor.unmount()
    awareness.destroy()
    doc.destroy()
  }
  document.body.replaceChildren()
})

function person(index: number): Person {
  const doc = new Y.Doc()
  // As in the browser: from 2^31 on, above the server's numbers (`client-ids.ts`).
  doc.clientID = 0x8000_0000 + index
  const awareness = new Awareness(doc)
  const editor = BlockNoteEditor.create(
    withCollaboration({
      ...EDITOR_SCHEMA_OPTIONS,
      schema,
      extensions: [fastSyncExtension],
      collaboration: {
        fragment: doc.getXmlFragment(DOC_FRAGMENT),
        provider: { awareness: changesOfOthers(awareness) },
        user: { name: `Person ${index}`, color: '#111111' },
      },
    }),
  ) as unknown as TwigpageEditor
  const element = document.createElement('div')
  document.body.append(element)
  editor.mount(element)
  // Only one element of a document has the focus, but everybody here sits at a computer of their own.
  editor.prosemirrorView.hasFocus = () => true
  // Nothing has a place on a screen here.
  Object.assign(editor.prosemirrorView, { scrollToSelection: () => {} })
  const created: Person = { doc, editor, awareness, inbox: [], outbox: [] }
  awareness.on('update', (_: unknown, origin: unknown) => {
    if (origin === NET) return
    const update = encodeAwarenessUpdate(awareness, [doc.clientID])
    for (const other of open) if (other !== created) applyAwarenessUpdate(other.awareness, update, NET)
  })
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== NET) created.outbox.push(update)
  })
  open.push(created)
  return created
}

/** A page with people and the server, as in `live.ts`: every update passes `Rescue`, and the server sends all. */
class Page {
  readonly people: Person[]
  readonly server = new Y.Doc()
  readonly rescue: Rescue
  /** What the authors of lost words are told, put together as in `live.ts`. */
  readonly #lost = new Map<unknown, LostWords>()

  constructor(count: number, blocks: unknown[]) {
    this.people = Array.from({ length: count }, (_, index) => person(index + 1))
    const [first] = this.people
    first!.editor.replaceBlocks(first!.editor.document, blocks as never)
    Y.applyUpdate(this.server, Y.encodeStateAsUpdate(first!.doc))
    for (const one of this.people) {
      Y.applyUpdate(one.doc, Y.encodeStateAsUpdate(this.server), NET)
      one.outbox.length = 0
      // The page was there before: only what comes now can be undone.
      yUndoPluginKey.getState(one.editor.prosemirrorState)?.undoManager.clear()
    }
    this.rescue = new Rescue(this.server)
    this.server.on('update', (update: Uint8Array) => {
      for (const one of this.people) one.inbox.push(update)
    })
  }

  /** The server takes the next update of one person. */
  send(one: Person): void {
    const update = one.outbox.shift()
    if (update) this.apply(update, one, true)
  }

  /** Applies an update as `live.ts` does; lost words go to their author. */
  apply(update: Uint8Array, origin: unknown, isStep = false): void {
    const { strays } = this.rescue.apply(update, origin, { isStep })
    if (strays.length === 0) return
    const words = this.#lost.get(origin) ?? new LostWords()
    this.#lost.set(origin, words)
    words.add(strays)
  }

  get told(): string {
    return [...this.#lost.values()].map((words) => words.text).join('\n')
  }

  /** One person gets the next update of the server. */
  receive(one: Person): void {
    const update = one.inbox.shift()
    if (update) Y.applyUpdate(one.doc, update, NET)
  }

  settle(): void {
    for (let round = 0; round < 20; round++) {
      for (const one of this.people) while (one.outbox.length > 0) this.send(one)
      for (const one of this.people) while (one.inbox.length > 0) this.receive(one)
    }
  }

  /** An agent changes the page on the server: computed on a copy, then applied like everything else. */
  agent(change: (copy: Y.Doc) => void): void {
    const copy = new Y.Doc()
    copy.clientID = 999
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(this.server))
    const before = Y.encodeStateVector(copy)
    change(copy)
    this.apply(Y.encodeStateAsUpdate(copy, before), 'agent')
    copy.destroy()
  }

  /** An agent edits the page through the API, with the server's writer. */
  operate(operations: Parameters<typeof applyOperations>[1]['operations']): void {
    const { update } = applyOperations(Y.encodeStateAsUpdate(this.server), { operations, markdownToBlocks })
    if (update) this.apply(update, 'agent')
  }

  /** The current checksum of a block, as an agent reads it. */
  checksum(id: string): string {
    const block = stateToBlocks(Y.encodeStateAsUpdate(this.server)).find((one) => one.id === id)
    return checksum(block!)
  }
}

/** The text of the page, with the names of its images. */
const textOf = (one: Person): string => {
  const { doc } = one.editor.prosemirrorState
  return doc.textBetween(0, doc.content.size, '\n', (leaf) => String(leaf.attrs['name'] || '\u0001'))
}

/** Every copy is the same, fits the schema, and the editor shows what Yjs holds. */
function expectSound(page: Page): void {
  const server = page.server.getXmlFragment(DOC_FRAGMENT).toString()
  // Nothing is left to repair: browsers would not show all of such a block.
  const copy = new Y.Doc()
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(page.server))
  repairBlocks(copy, allSuspects(copy.getXmlFragment(DOC_FRAGMENT)), null)
  expect(copy.getXmlFragment(DOC_FRAGMENT).toString(), 'nothing to repair').toBe(server)
  for (const one of page.people) {
    one.editor.prosemirrorState.doc.check()
    const stored = yXmlFragmentToProseMirrorRootNode(one.doc.getXmlFragment(DOC_FRAGMENT), one.editor.pmSchema)
    stored.check()
    // Ids are left out: a block that two people moved at the same moment can be there twice, and the editor gives one
    // of them a new id that it stores only with the next change (see `fastSync.test.ts`).
    const content = (node: { toJSON(): unknown }) =>
      JSON.parse(JSON.stringify(node.toJSON(), (key, value: unknown) => (key === 'id' ? undefined : value)))
    expect(content(stored)).toEqual(content(one.editor.prosemirrorState.doc))
    expect(one.doc.getXmlFragment(DOC_FRAGMENT).toString()).toBe(server)
  }
}

const count = (text: string, part: string) => text.split(part).length - 1

const start = () => [
  { id: 'b1', type: 'paragraph', content: 'hello world' },
  { id: 'b2', type: 'paragraph', content: 'second' },
  { id: 'b3', type: 'paragraph', content: 'third' },
]

describe('two people change the type of one block at the same moment', () => {
  const types = [
    ['heading', 'bulletListItem'],
    ['codeBlock', 'heading'],
    ['table', 'heading'],
    ['heading', 'table'],
  ] as const
  for (const [first, second] of types)
    for (const order of ['first arrives first', 'second arrives first'])
      it(`${first} and ${second}, ${order}`, () => {
        const page = new Page(2, start())
        const [a, b] = page.people as [Person, Person]
        const as = (type: string) =>
          type === 'table' ? { type, content: { type: 'tableContent', rows: [{ cells: ['cell'] }] } } : { type }
        a.editor.updateBlock('b1', as(first) as never)
        b.editor.updateBlock('b1', as(second) as never)
        // Each gets the other one's change before the repair.
        for (const update of b.outbox) Y.applyUpdate(a.doc, update, NET)
        for (const update of a.outbox) Y.applyUpdate(b.doc, update, NET)
        for (const one of [a, b]) one.editor.prosemirrorState.doc.check()
        if (order === 'second arrives first') page.people.reverse()
        page.settle()
        expectSound(page)
        const text = textOf(a)
        expect(text).toContain('hello world')
        expect(text).toContain('second')
        expect(a.editor.getBlock('b1')).toBeDefined()
      })

  it('leaves one block if one of them had typed a letter that the other one did not see yet', () => {
    for (const isFirst of [true, false]) {
      const page = new Page(2, start())
      const [a, b] = page.people as [Person, Person]
      b.editor.setTextCursorPosition('b1', 'end')
      b.editor.insertInlineContent(' [note')
      page.settle()
      b.editor.insertInlineContent(']')
      b.editor.updateBlock('b1', { type: 'bulletListItem' } as never)
      a.editor.updateBlock('b1', { type: 'heading' } as never)
      for (const one of isFirst ? [a, b] : [b, a]) while (one.outbox.length > 0) page.send(one)
      page.settle()
      expectSound(page)
      expect(textOf(a)).toBe('hello world [note]\nsecond\nthird')
      expect(page.told).toBe('')
    }
  })

  it('keeps words typed after the change', () => {
    const page = new Page(2, start())
    const [a, b] = page.people as [Person, Person]
    a.editor.updateBlock('b1', { type: 'heading' } as never)
    b.editor.updateBlock('b1', { type: 'bulletListItem' } as never)
    b.editor.setTextCursorPosition('b1', 'end')
    b.editor.insertInlineContent(' and more')
    page.settle()
    expectSound(page)
    // The list item had the same text as the heading, so it went; what was typed into it late follows it there.
    expect(count(textOf(a), 'hello world and more')).toBe(1)
    expect(a.editor.document.map((block) => block.type)).toEqual(['heading', 'paragraph', 'paragraph'])
  })

  it('keeps words typed into the hidden content while the repair is on its way', () => {
    const page = new Page(2, start())
    const [a, b] = page.people as [Person, Person]
    a.editor.updateBlock('b1', { type: 'heading' } as never)
    b.editor.updateBlock('b1', { type: 'bulletListItem' } as never)
    page.send(a)
    page.send(b)
    b.editor.setTextCursorPosition('b1', 'end')
    // b has not heard of a's heading yet and types into its list item, which the server has just moved.
    b.editor.insertInlineContent(' typed late')
    a.editor.setTextCursorPosition('b1', 'end')
    page.settle()
    expectSound(page)
    expect(count(textOf(a), 'typed late')).toBe(1)
  })

  it('works for three people', () => {
    const page = new Page(3, start())
    const [a, b, c] = page.people as [Person, Person, Person]
    a.editor.updateBlock('b1', { type: 'heading' } as never)
    b.editor.updateBlock('b1', { type: 'bulletListItem' } as never)
    c.editor.updateBlock('b1', { type: 'codeBlock' } as never)
    c.editor.setTextCursorPosition('b1', 'end')
    c.editor.insertInlineContent('!')
    page.settle()
    expectSound(page)
    expect(count(textOf(a), 'hello world!')).toBe(1)
  })

  it('can be undone afterwards', () => {
    const page = new Page(2, start())
    const [a, b] = page.people as [Person, Person]
    a.editor.updateBlock('b1', { type: 'heading' } as never)
    b.editor.updateBlock('b1', { type: 'bulletListItem' } as never)
    page.settle()
    a.editor.undo()
    page.settle()
    b.editor.undo()
    page.settle()
    expectSound(page)
    expect(textOf(a)).toContain('hello world')
  })
})

describe('a person makes an image or something else without text of a line that somebody else changes meanwhile', () => {
  const things = [
    { type: 'image', props: { url: 'https://files.example/one', name: 'one.png' } },
    { type: 'bookmark', props: { url: 'https://example.org/one' } },
    { type: 'databaseView', props: { databaseId: 'one', viewId: 'all' } },
  ]
  const acts: Record<string, (ben: Person) => void> = {
    'changes its type': (ben) => ben.editor.updateBlock('b2', { type: 'heading' } as never),
    'makes another image of it': (ben) =>
      ben.editor.updateBlock('b2', { type: 'image', props: { url: 'https://files.example/two' } } as never),
    'nests it': (ben) => {
      ben.editor.setTextCursorPosition('b2')
      ben.editor.nestBlock()
    },
    'moves it': (ben) => {
      ben.editor.setTextCursorPosition('b2')
      ben.editor.moveBlocksUp()
    },
  }
  for (const [name, act] of Object.entries(acts))
    it(name, () => {
      for (const thing of things)
        for (const text of ['', 'second'])
          for (const isFirst of [true, false]) {
            const page = new Page(2, [
              { id: 'b1', type: 'paragraph', content: 'hello world' },
              { id: 'b2', type: 'paragraph', content: text },
              { id: 'b3', type: 'paragraph', content: 'third' },
            ])
            const [ada, ben] = page.people as [Person, Person]
            ada.editor.updateBlock('b2', thing as never)
            act(ben)
            const where = `${thing.type} for "${text}", ${isFirst ? 'first' : 'second'}`
            for (const one of isFirst ? [ada, ben] : [ben, ada]) while (one.outbox.length > 0) page.send(one)
            page.settle()
            expectSound(page)
            const xml = page.server.getXmlFragment(DOC_FRAGMENT).toString()
            for (const value of Object.values(thing.props)) expect(count(xml, `="${value}"`), where).toBe(1)
            // Who makes an image of a line removes its text; somebody who still had it on the screen keeps it.
            const isTextKept = text !== '' && name !== 'makes another image of it'
            expect(count(xml, 'second'), where).toBe(isTextKept ? 1 : 0)
            expect(count(xml, 'https://files.example/two'), where).toBe(name === 'makes another image of it' ? 1 : 0)
            expect(count(xml, '<blockcontainer'), where).toBe(
              isTextKept || name === 'makes another image of it' ? 4 : 3,
            )
            expect(page.told, where).toBe('')
          }
    })

  it('starts to write in it, as it was empty: the words are a line below the image', () => {
    for (const thing of things)
      for (const isFirst of [true, false]) {
        const page = new Page(2, [
          { id: 'b1', type: 'paragraph', content: 'hello world' },
          { id: 'b2', type: 'paragraph', content: '' },
        ])
        const [ada, ben] = page.people as [Person, Person]
        ben.editor.setTextCursorPosition('b2')
        for (const letter of 'words') ben.editor.insertInlineContent(letter)
        ada.editor.updateBlock('b2', thing as never)
        for (const one of isFirst ? [ada, ben] : [ben, ada]) while (one.outbox.length > 0) page.send(one)
        ben.editor.insertInlineContent(' typed on')
        page.settle()
        expectSound(page)
        const where = `${thing.type}, ${isFirst ? 'first' : 'second'}`
        const blocks = ada.editor.document
        expect(
          blocks.map((block) => block.type),
          where,
        ).toEqual(['paragraph', thing.type, 'paragraph'])
        expect(textOf(ada), where).toMatch(/words typed on$/)
        expect(page.told, where).toBe('')
      }
  })

  it('deletes it: its author is told what it was', () => {
    for (const [thing, name] of [
      [things[0]!, 'one.png'],
      [things[1]!, 'https://example.org/one'],
    ] as const) {
      const page = new Page(2, start())
      const [ada, ben] = page.people as [Person, Person]
      ada.editor.updateBlock('b2', thing as never)
      ben.editor.removeBlocks(['b2'])
      page.settle()
      expectSound(page)
      expect(page.told.trim()).toBe(name)
    }
  })
})

describe('two people nest blocks below the same block at the same moment', () => {
  it('the same block', () => {
    const page = new Page(2, start())
    for (const one of page.people) {
      one.editor.setTextCursorPosition('b2')
      one.editor.nestBlock()
    }
    page.settle()
    expectSound(page)
    const [a] = page.people as [Person]
    expect(a.editor.getBlock('b1')!.children.map((block) => block.id)).toEqual(['b2'])
    expect(count(textOf(a), 'second')).toBe(1)
  })

  it('different blocks, with words typed into them', () => {
    const page = new Page(2, [...start(), { id: 'b4', type: 'paragraph', content: 'fourth' }])
    const [a, b] = page.people as [Person, Person]
    a.editor.setTextCursorPosition('b2')
    a.editor.nestBlock()
    a.editor.setTextCursorPosition('b2', 'end')
    a.editor.insertInlineContent(' by a')
    b.editor.removeBlocks(['b2'])
    b.editor.setTextCursorPosition('b3')
    b.editor.nestBlock()
    b.editor.setTextCursorPosition('b3', 'end')
    b.editor.insertInlineContent(' by b')
    page.settle()
    expectSound(page)
    expect(count(textOf(a), 'third by b')).toBe(1)
  })
})

describe('two people each remove one of three columns', () => {
  it('leaves the blocks of the last column on the page', () => {
    const column = (id: string, text: string) => ({
      id,
      type: 'column',
      children: [{ id: `${id}p`, type: 'paragraph', content: text }],
    })
    const page = new Page(2, [
      { id: 'l', type: 'columnList', children: [column('c1', 'one'), column('c2', 'two'), column('c3', 'three')] },
      { id: 'b', type: 'paragraph', content: 'after' },
    ])
    const [a, b] = page.people as [Person, Person]
    a.editor.removeBlocks(['c1'])
    b.editor.removeBlocks(['c2'])
    page.settle()
    expectSound(page)
    expect(textOf(a)).toContain('three')
    expect(a.editor.document.map((block) => block.type)).toEqual(['paragraph', 'paragraph'])
  })
})

const SENTENCE = ' the words of Ada stay in one place'
const LONG = 'a neighbour with a much longer text than the line in the middle'

/** Blocks around "two", Ada's line, and what somebody else does to it. */
interface Shape {
  blocks: unknown[]
  act(page: Page, ben: Person): void
  /** The blocks around the line, as they must be at the end. */
  others: Record<string, string>
  /** The change takes away what the agent saw: only what Ada typed later must be in the line. */
  replaces?: boolean
}

const line = (type = 'paragraph', children: unknown[] = []) => ({ id: 'two', type, content: 'Two:', children })
const around = (two: unknown) => [
  { id: 'one', type: 'paragraph', content: 'One' },
  two,
  { id: 'three', type: 'paragraph', content: 'Three' },
]
const ONE_THREE = { one: 'One', three: 'Three' }
const turn = (from: string, to: string): Shape => ({
  blocks: around(line(from)),
  act: (_, ben) => ben.editor.updateBlock('two', { type: to } as never),
  others: ONE_THREE,
})
const by =
  (action: (editor: TwigpageEditor) => void, at = 'two') =>
  (_: Page, ben: Person) => {
    ben.editor.setTextCursorPosition(at)
    action(ben.editor)
  }

const SHAPES: Record<string, Shape> = {
  'paragraph to heading': turn('paragraph', 'heading'),
  'heading to paragraph': turn('heading', 'paragraph'),
  'paragraph to bullet': turn('paragraph', 'bulletListItem'),
  'bullet to numbered': turn('bulletListItem', 'numberedListItem'),
  'paragraph to to-do': turn('paragraph', 'checkListItem'),
  'to-do to quote': turn('checkListItem', 'quote'),
  'quote to code': turn('quote', 'codeBlock'),
  nest: { blocks: around(line()), act: by((editor) => editor.nestBlock()), others: ONE_THREE },
  unnest: {
    blocks: [
      { id: 'one', type: 'bulletListItem', content: 'One', children: [line('bulletListItem')] },
      { id: 'three', type: 'paragraph', content: 'Three' },
    ],
    act: by((editor) => editor.unnestBlock()),
    others: ONE_THREE,
  },
  'move up': {
    blocks: [
      { id: 'one', type: 'paragraph', content: LONG },
      line(),
      { id: 'three', type: 'paragraph', content: LONG },
    ],
    act: by((editor) => editor.moveBlocksUp()),
    others: { one: LONG, three: LONG },
  },
  'nest the parent': {
    blocks: [
      { id: 'zero', type: 'paragraph', content: LONG },
      { id: 'one', type: 'paragraph', content: 'One', children: [line()] },
      { id: 'three', type: 'paragraph', content: 'Three' },
    ],
    act: by((editor) => editor.nestBlock(), 'one'),
    others: { zero: LONG, ...ONE_THREE },
  },
  'agent moves it to the top': {
    blocks: around(line()),
    act: (page) => page.operate([{ op: 'move', blockId: 'two', after: null }]),
    others: ONE_THREE,
  },
  'agent replaces it with a heading': {
    blocks: around(line()),
    act: (page) =>
      page.operate([{ op: 'replace', blockId: 'two', checksum: page.checksum('two'), markdown: '## Two:' }]),
    others: ONE_THREE,
    replaces: true,
  },
}

/**
 * Ada types a sentence letter by letter with one caret, as a person does; Ben (or an agent) changes her line before
 * letter `at`. Every update takes `lag` letters to reach the server and as long again to come back. Returns the letters
 * Ada typed after the change had reached her.
 */
function typeThrough(shape: Shape, lag: number, at: number): { page: Page; ada: Person; typedAfter: string } {
  const page = new Page(2, shape.blocks)
  const [ada, ben] = page.people as [Person, Person]
  const stamps = new Map<Uint8Array, number>()
  const stamp = (tick: number) => {
    for (const one of page.people)
      for (const update of [...one.outbox, ...one.inbox]) if (!stamps.has(update)) stamps.set(update, tick)
  }
  const isDue = (update: Uint8Array | undefined, tick: number) =>
    update !== undefined && stamps.get(update)! <= tick - lag
  ada.editor.setTextCursorPosition('two', 'end')
  let typedAfter = ''
  let hasArrived = false
  for (let tick = 0; tick < SENTENCE.length + 4 * lag + 2; tick++) {
    if (tick < SENTENCE.length) {
      ada.editor.prosemirrorView.dispatch(ada.editor.prosemirrorState.tr.insertText(SENTENCE[tick]!))
      if (hasArrived) typedAfter += SENTENCE[tick]
    }
    if (tick === at) shape.act(page, ben)
    stamp(tick)
    for (const one of page.people) while (isDue(one.outbox[0], tick)) page.send(one)
    stamp(tick)
    for (const one of page.people)
      while (isDue(one.inbox[0], tick)) {
        page.receive(one)
        // Only for a line that becomes a heading, as in the shapes that need it.
        hasArrived ||= one === ada && tick >= at && ada.editor.getBlock('two')?.type === 'heading'
      }
  }
  page.settle()
  return { page, ada, typedAfter }
}

describe('a person types on while somebody else changes the type or the nesting of the line', () => {
  for (const [name, shape] of Object.entries(SHAPES))
    it(name, () => {
      for (const lag of [0, 1, 2, 3])
        for (const at of [3, 10, 20]) {
          const { page, ada, typedAfter } = typeThrough(shape, lag, at)
          expectSound(page)
          const where = `${name}, lag ${lag}, change before letter ${at}`
          for (const [id, text] of Object.entries(shape.others))
            expect(contentOf(ada, id), `${where}: ${id}`).toBe(text)
          if (shape.replaces) {
            // The agent saw what it replaced; what Ada typed afterwards is in the line, in order.
            expect(ada.editor.getBlock('two')!.type, where).toBe('heading')
            expect(contentOf(ada, 'two'), where).toMatch(/^Two:/)
            expect(contentOf(ada, 'two').endsWith(typedAfter), where).toBe(true)
          } else {
            expect(contentOf(ada, 'two'), where).toBe(`Two:${SENTENCE}`)
            expect(page.told, where).toBe('')
          }
          for (const one of open.splice(0)) {
            one.editor.unmount()
            one.doc.destroy()
          }
        }
    })
})

const canHoldCaret = (one: Person, id: string): boolean => TEXTUAL.has(one.editor.getBlock(id)?.type ?? '')

/**
 * Whether the editor shows the content of a block. If a change made at the same moment left it in a shape that the
 * schema does not allow, an empty stand-in can be in its place until the repair arrives (`fitNodes.ts`), and the caret
 * cannot stay there.
 */
function isShown(one: Person, id: string): boolean {
  let shown = false
  one.editor.prosemirrorState.doc.descendants((node) => {
    if (node.type.name === 'blockContainer' && node.attrs['id'] === id) shown = !standIns.has(node.firstChild!)
    return !shown
  })
  return shown
}

/** The text of a block. */
function contentOf(one: Person, id: string): string {
  const block = one.editor.getBlock(id) as { content?: unknown } | undefined
  if (!Array.isArray(block?.content)) return ''
  return (block.content as { text?: string }[]).map((part) => part.text ?? '').join('')
}

/** A small random number generator, so that a seed gives the same run again. */
function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const TYPES = ['paragraph', 'heading', 'bulletListItem', 'numberedListItem', 'codeBlock', 'checkListItem', 'quote']
const TEXTUAL = new Set(TYPES)
const WORD = /q\d+_\d+q/g

/** Words that are on the page twice at the end of a run: not wrong, but the fewer the better. */
let doubled = 0

/** One random run. Returns the words that are missing. `withKeys`: people also split and join lines. */
function run(seed: number, withKeys = false): string[] {
  try {
    return runOnce(seed, withKeys)
  } finally {
    // Thousands of runs in one test: nothing of one may stay.
    for (const one of open.splice(0)) {
      one.editor.unmount()
      one.awareness.destroy()
      one.doc.destroy()
    }
    document.body.replaceChildren()
  }
}

function press({ editor }: Person, key: string): void {
  const view = editor.prosemirrorView
  view.someProp('handleKeyDown', (handle) => handle(view, new KeyboardEvent('keydown', { key })))
}

/** Puts the caret into a line, or selects from there to another place. */
function select({ editor }: Person, from: number, to = from): void {
  const { state } = editor.prosemirrorView
  const { selection } = state
  // The caret is in a text, so this is the class for texts.
  const kind = selection.constructor as unknown as { create(doc: unknown, a: number, b: number): typeof selection }
  editor.prosemirrorView.dispatch(state.tr.setSelection(kind.create(state.doc, from, to)))
}

/** Enter in the middle of a line, Backspace at its start, Delete at its end, or deleting from it into the next one. */
function pressKeys(one: Person, id: string, next: () => number): void {
  const { editor } = one
  editor.setTextCursorPosition(id, 'start')
  const { $from } = editor.prosemirrorState.selection
  if (!$from.parent.isTextblock) return
  const choice = next()
  if (choice < 0.45) {
    // In the first word that the page had, not between two words that somebody typed.
    const at = /one|two|nested|three|four|left|middle|right/.exec($from.parent.textContent)?.index
    if (at === undefined) return
    select(one, $from.pos + at + 1 + Math.floor(next() * 2))
    press(one, 'Enter')
  } else if (choice < 0.75) press(one, 'Backspace')
  else {
    editor.setTextCursorPosition(id, 'end')
    const { from } = editor.prosemirrorState.selection
    if (choice < 0.9) {
      press(one, 'Delete')
      return
    }
    let start = 0
    editor.prosemirrorState.doc.nodesBetween(from, editor.prosemirrorState.doc.content.size, (node, position) => {
      if (start === 0 && node.isTextblock && position > from) start = position + 1
    })
    if (start === 0) return
    select(one, from - Math.min(1, $from.parent.content.size), start + 1)
    press(one, 'Backspace')
  }
}

function runOnce(seed: number, withKeys: boolean): string[] {
  const next = random(seed)
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!
  const column = (id: string, text: string) => ({
    id,
    type: 'column',
    children: [{ id: `${id}p`, type: 'paragraph', content: text }],
  })
  const blocks: unknown[] = [
    { id: 'b1', type: 'paragraph', content: 'one' },
    { id: 'b2', type: 'paragraph', content: 'two', children: [{ id: 'b2a', type: 'paragraph', content: 'nested' }] },
    { id: 'b3', type: 'paragraph', content: 'three' },
    { id: 'b4', type: 'paragraph', content: 'four' },
  ]
  if (next() < 0.4)
    blocks.splice(2, 0, {
      id: 'cols',
      type: 'columnList',
      children: [column('c1', 'left'), column('c2', 'middle'), column('c3', 'right')],
    })
  const isClose = withKeys && next() < 0.5
  const page = new Page(2 + Math.floor(next() * 2), blocks)
  const typed: string[] = []
  const writers = new Map<string, Person>()
  /** Words typed at a caret that stayed there from earlier, and the block it was in. */
  const atCaret: { word: string; block: string }[] = []
  /**
   * Words the server had to write again, and those in a text it changed because two people changed one line at the same
   * moment. Noted at once: somebody can move the line afterwards.
   */
  const writtenAgain = new Set<string>()
  page.server.on('afterTransaction', ({ local, changed, beforeState }: Y.Transaction) => {
    if (!local) return
    const texts = [...changed.keys()].filter((type) => type instanceof Y.XmlText).map(String)
    for (const [client, structs] of page.server.store.clients)
      for (const struct of isServerClientId(client) ? structs : [])
        if (struct.id.clock + struct.length > (beforeState.get(client) ?? 0) && struct instanceof Y.Item)
          if (struct.content instanceof Y.ContentString) texts.push(struct.content.str)
    for (const word of texts.flatMap((text) => [...wordsOf(text)])) writtenAgain.add(word)
  })
  /** The last word of each person, if the caret was not put elsewhere since, and pairs of words typed like that. */
  const lastWords = new Map<Person, string>()
  const pairs: [string, string][] = []
  /** The block in which each person left the caret with their last own action. */
  const caretBlocks = new Map<Person, string>()
  /** Words in the wrong place. */
  const missing: string[] = []
  /** Words that somebody deleted who had them on the screen. */
  const seen = new Set<string>()
  const wordsOf = (text: string) => new Set(text.match(WORD) ?? [])
  /** The words that somebody typed and that are still where they typed them. */
  const ownWords = (one: Person) => {
    const own = new Set<string>()
    for (const item of one.doc.store.clients.get(one.doc.clientID) ?? [])
      if (item instanceof Y.Item && !item.deleted && item.content instanceof Y.ContentString)
        for (const word of wordsOf(item.content.str)) own.add(word)
    return own
  }
  /** Notes the words that an action of somebody took away from what they saw. */
  const deleting = (one: Person, action: () => void) => {
    const before = wordsOf(textOf(one))
    action()
    const after = wordsOf(textOf(one))
    for (const word of before) if (!after.has(word)) seen.add(word)
  }
  const all = (one: Person) => {
    const found: { id: string; type: string }[] = []
    one.editor.forEachBlock((block) => found.push({ id: block.id, type: block.type }) > 0)
    return found
  }
  /** The blocks of the page at the start. */
  const firstIds = new Set(all(page.people[0]!).map((block) => block.id))
  /** With `BLOCKS_TRACE=1`, what happened, printed for a run that misses words. */
  const trace: string[] = []
  const serverText = () =>
    page.server
      .getXmlFragment(DOC_FRAGMENT)
      .toString()
      .replace(/<blockcontainer[^>]* id="([^"]*)"[^>]*>/g, (_, id: string) => `[${id.slice(0, 4)} `)
      .replaceAll('</blockcontainer>', ']')
      .replace(/<\/?blockgroup>/g, '')
      .replace(
        /<(\w+)([^>]*)>/g,
        (_, kind: string, rest: string) => `<${kind}${/ name="[^"]*"/.exec(rest)?.[0] ?? ''}>`,
      )
      .replace(/<\/[^>]*>/g, '')
  const shownBy = (one: Person) => textOf(one).replaceAll('\n', ' / ')
  for (let step = 0; step < 40; step++) {
    if (process.env['BLOCKS_TRACE'] && step > 0)
      trace.push(
        `  server: ${serverText()}`,
        ...page.people.map(
          (other, index) =>
            `  p${index} (caret in ${other.editor.getTextCursorPosition().block.id} at ${other.editor.prosemirrorState.selection.from}): ${shownBy(other)}`,
        ),
      )
    const one = pick(page.people)
    // Close together: people only type where they are, split and join lines, send and receive.
    const choice = isClose ? (next() < 0.35 ? 0.5 : 0.55 + next() * 0.45) : next()
    const labels = [
      [0.03, 'image'],
      [0.12, 'type'],
      [0.18, 'nest'],
      [0.21, 'unnest'],
      [0.24, 'move'],
      [0.28, 'delete'],
      [0.31, 'undo'],
      [0.34, 'agent'],
      [0.55, 'write'],
      [0.8, 'send'],
      [1, 'receive'],
    ] as const
    trace.push(`${step} p${page.people.indexOf(one)} ${labels.find(([limit]) => choice < limit)![1]}`)
    const blocksNow = all(one)
    const textual = blocksNow.filter((block) => TEXTUAL.has(block.type))
    const target = pick(textual.length > 0 ? textual : blocksNow)
    const { id } = target
    const isTextual = TEXTUAL.has(target.type)
    if (withKeys && next() < 0.15) {
      // Often in the line in which somebody else is typing just now.
      const typist = page.people.find((other) => other !== one && lastWords.has(other))
      const theirs = typist && textual.find((block) => block.id === caretBlocks.get(typist))
      const line = theirs && next() < 0.7 ? theirs.id : id
      trace.push(`  (keys instead, in ${line})`)
      deleting(one, () => pressKeys(one, line, next))
      caretBlocks.set(one, one.editor.getTextCursorPosition().block.id)
      lastWords.delete(one)
      continue
    }
    if (choice < 0.31) lastWords.delete(one)
    if (choice < 0.03) {
      // A line becomes an image: what it holds is in attributes then, not in a text.
      const word = `q${seed}_${step}q`
      if (isTextual) {
        const props = { url: `https://files.example/${word}`, name: word }
        deleting(one, () => one.editor.updateBlock(id, { type: 'image', props } as never))
        typed.push(word)
        writers.set(word, one)
      }
    } else if (choice < 0.12) {
      // Of two blocks with one id the first is meant, which can be an image.
      if (isTextual) deleting(one, () => one.editor.updateBlock(id, { type: pick(TYPES) } as never))
    } else if (choice < 0.18) {
      one.editor.setTextCursorPosition(id)
      if (one.editor.canNestBlock()) one.editor.nestBlock()
    } else if (choice < 0.21) {
      one.editor.setTextCursorPosition(id)
      if (one.editor.canUnnestBlock()) one.editor.unnestBlock()
    } else if (choice < 0.24) {
      one.editor.setTextCursorPosition(id)
      if (next() < 0.5) one.editor.moveBlocksUp()
      else one.editor.moveBlocksDown()
    } else if (choice < 0.28) {
      // A block, or a whole column.
      const columns = blocksNow.filter((block) => block.type === 'column')
      const removed = columns.length > 0 && next() < 0.4 ? pick(columns).id : id
      if (blocksNow.length > 2) deleting(one, () => one.editor.removeBlocks([removed]))
    } else if (choice < 0.31) {
      // Also takes back own words that are not on the screen just now, because the server is bringing them back into a
      // block that somebody else has written again, or that are there only as somebody else's copy.
      const before = ownWords(one)
      deleting(one, () => one.editor.undo())
      const after = ownWords(one)
      for (const word of before) if (!after.has(word)) seen.add(word)
    } else if (choice < 0.34) {
      // An agent sets the type of a block or replaces its text, on the server.
      const word = `q${seed}_${step}q`
      const isText = next() < 0.5
      page.agent((copy) => {
        const containers = [
          ...copy.getXmlFragment(DOC_FRAGMENT).createTreeWalker((type) => {
            return type instanceof Y.XmlElement && type.nodeName === 'blockContainer'
          }),
        ] as Y.XmlElement[]
        const container = containers.find((one) => one.getAttribute('id') === id) ?? pick(containers)
        const content = container.get(0)
        if (!(content instanceof Y.XmlElement) || !TEXTUAL.has(content.nodeName)) return
        const text = content.get(0)
        if (isText) {
          // The agent read the page: what it replaces, it saw.
          for (const gone of wordsOf(content.toString())) seen.add(gone)
          content.delete(0, content.length)
          content.insert(0, [new Y.XmlText(`by agent ${word}`)])
          typed.push(word)
        } else {
          const replacement = new Y.XmlElement(pick(TYPES))
          if (text instanceof Y.XmlText) replacement.insert(0, [new Y.XmlText(text.toString().replace(/<[^>]*>/g, ''))])
          container.delete(0, 1)
          container.insert(0, [replacement])
        }
      })
    } else if (choice < 0.55) {
      const word = `q${seed}_${step}q`
      const here = one.editor.getTextCursorPosition().block
      const { selection } = one.editor.prosemirrorState
      const goesOn = withKeys && lastWords.has(one) ? 0.9 : 0.5
      if (next() < goesOn && selection.empty && TEXTUAL.has(here.type)) {
        // Types on where the caret is, as people do, also after others changed the block since the last burst. The
        // caret is still in the block in which the person left it, if that is there.
        const left = caretBlocks.get(one)
        const block = left && isShown(one, left) && canHoldCaret(one, left) ? left : here.id
        // The text with the caret can be in another line after a split or a join.
        if (block !== here.id && !withKeys) missing.push(`${word} (the caret went from ${block} to ${here.id})`)
        one.editor.prosemirrorView.dispatch(one.editor.prosemirrorState.tr.insertText(` ${word}`))
        typed.push(word)
        writers.set(word, one)
        atCaret.push({ word, block })
        const before = lastWords.get(one)
        const { $from } = selection
        // The person sees the last word right before the caret: the server may be about to bring it back.
        if (before && $from.parent.textBetween(0, $from.parentOffset).endsWith(before)) pairs.push([before, word])
        lastWords.set(one, word)
      } else if (isTextual) {
        // Of two blocks with one id the first is meant, which can be an image: writing replaces that.
        deleting(one, () => {
          one.editor.setTextCursorPosition(id, 'end')
          one.editor.insertInlineContent(` ${word}`)
        })
        typed.push(word)
        writers.set(word, one)
        lastWords.set(one, word)
      }
    } else if (choice < 0.8) page.send(one)
    else page.receive(one)
    // The person's own actions put the caret somewhere; what arrives from others must leave it in that block, unless
    // they delete it or make an image of it (then it goes to a place nearby, and stays there if the line comes back).
    if (choice < 0.31 || (choice >= 0.34 && choice < 0.55))
      caretBlocks.set(one, one.editor.getTextCursorPosition().block.id)
    else {
      const left = caretBlocks.get(one) ?? ''
      if (!one.editor.getBlock(left) || (isShown(one, left) && !canHoldCaret(one, left))) caretBlocks.delete(one)
    }
  }
  page.settle()
  expectSound(page)
  const text = textOf(page.people[0]!)
  for (const [index, other] of page.people.entries()) expect(textOf(other), `person ${index}`).toBe(text)
  doubled += typed.filter((word) => count(text, word) > 1).length
  // When a deletion joins two lines, y-prosemirror keeps an equal last letter of the old text instead of writing it
  // again. If the old text is gone, the notice has the word without that letter.
  const isTold = (word: string) => page.told.includes(withKeys ? word.slice(0, -1) : word)
  missing.push(...typed.filter((word) => !text.includes(word) && !isTold(word) && !seen.has(word)))
  // A word typed at the caret is not in another block of the page: before the caret followed its block, the rest of
  // a sentence went into the next one. (A repair can give one of two contents of a block a block of its own.)
  const holders = new Map<string, string[]>()
  for (const element of page.server
    .getXmlFragment(DOC_FRAGMENT)
    .createTreeWalker((type) => type instanceof Y.XmlElement && type.nodeName === 'blockContainer')) {
    const container = element as Y.XmlElement
    const content = container.get(0)
    const own = content instanceof Y.XmlElement && content.nodeName !== 'blockGroup' ? content.toString() : ''
    for (const word of own.match(WORD) ?? [])
      holders.set(word, [...(holders.get(word) ?? []), String(container.getAttribute('id'))])
  }
  for (const { word, block } of withKeys ? [] : atCaret) {
    const found = holders.get(word) ?? []
    if (!found.includes(block) && found.some((id) => firstIds.has(id)))
      missing.push(`${word} (in ${found}, not ${block})`)
  }
  // What somebody typed without a break is in one line, also if others split or joined lines meanwhile. Not if the
  // server had to write a word again, or to change its line, for another change at the same moment: the browser of its
  // author cannot tell then that the line was split.
  // Known limit, about one in 2,000 runs: one types, and two others split and join the same line, all at one moment.
  // Then the words are on the page, but one line too high.
  for (const pair of withKeys ? pairs : []) {
    const [here, there] = pair.map((word) => holders.get(word) ?? []) as [string[], string[]]
    const isApart = here.length > 0 && there.length > 0 && !here.some((id) => there.includes(id))
    if (isApart && !pair.some((word) => writtenAgain.has(word)))
      missing.push(`${pair[1]} (in ${there}, but ${pair[0]} in ${here})`)
  }
  if (missing.length > 0 && process.env['BLOCKS_TRACE'])
    console.log([...trace, `end: ${serverText()}`, `told: ${page.told}`].join('\n'))
  return missing
}

describe('people change, move and delete blocks, undo and type at random, while an agent changes the page', () => {
  // One seed, or several separated by commas.
  const seeds = process.env['FC_SEED'] ? process.env['FC_SEED'].split(',').map(Number) : [98041, 3149, 7, 2024]
  const runs = Number(process.env['FC_RUNS'] ?? 12)
  /** Runs per test, so that a long run reports as it goes. */
  const CHUNK = 100
  for (const [seed, withKeys] of seeds.flatMap((seed) => [[seed, false] as const, [seed, true] as const]))
    for (let from = 0; from < runs; from += CHUNK) {
      const to = Math.min(runs, from + CHUNK)
      const how = withKeys ? 'with split and joined lines' : 'with whole lines'
      it(`keeps every word ${how}, seeds ${seed + from} to ${seed + to - 1}`, {
        timeout: 60_000 + (to - from) * 3_000,
      }, () => {
        console.log(`blocks seeds ${seed + from} to ${seed + to - 1} ${how} (again: FC_SEED=<seed> FC_RUNS=1)`)
        const failures: string[] = []
        for (let at = from; at < to; at++) {
          try {
            const missing = run(seed + at, withKeys)
            if (missing.length > 0) failures.push(`seed ${seed + at}: missing ${missing.join(' ')}`)
          } catch (error) {
            failures.push(`seed ${seed + at}: ${String((error as Error).stack ?? error).slice(0, 2_000)}`)
          }
        }
        console.log(`blocks seeds ${seed + from} to ${seed + to - 1}: ${doubled} words are there twice`)
        doubled = 0
        expect(failures).toEqual([])
      })
    }
})
