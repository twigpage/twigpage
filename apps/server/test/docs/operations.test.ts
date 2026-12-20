import type { BlockOperation } from '@twigpage/schema/api'
import type { TwigpageBlock } from '@twigpage/schema/editor'
import { blocksToMarkdown, blocksToText, markdownToBlocks } from '@twigpage/schema/markdown'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { editAnswer, editedText } from '../../src/docs/answer.ts'
import { type EditRefusal, noNames, runTask } from '../../src/docs/tasks.ts'
import { applyOperations, blocksToState, checksum, markCommentUpdate, stateToBlocks } from '../../src/docs/ydoc.ts'

/** Edit operations on a document, together with a person who has the same document open and types in it. */

const seed = Number(process.env['FC_SEED'] ?? Date.now() % 2 ** 31)
console.log(`docs operations seed: ${seed} (repeat with FC_SEED=${seed})`)

const all = (blocks: readonly TwigpageBlock[]): TwigpageBlock[] =>
  blocks.flatMap((block) => [block, ...all(block.children)])
const ownText = (block: TwigpageBlock) => blocksToText([{ ...block, children: [] }]).trim()
const idsOf = (blocks: readonly TwigpageBlock[]): string[] => all(blocks).map(({ id }) => id)

const COLUMNS = '::::columns\n:::column\nleft\n:::\n:::column\nright\n:::\n::::'

function open(markdown: string) {
  const server = new Y.Doc()
  Y.applyUpdate(server, blocksToState(markdownToBlocks(markdown)))
  const person = new Y.Doc()
  Y.applyUpdate(person, Y.encodeStateAsUpdate(server))
  const state = () => Y.encodeStateAsUpdate(server)
  const blocks = () => stateToBlocks(state())
  const find = (text: string) => {
    const block = all(blocks()).find((candidate) => ownText(candidate) === text)
    if (!block) throw new Error(`No block "${text}" in:\n${blocksToMarkdown(blocks())}`)
    return block
  }
  const containers = (node: Y.XmlFragment | Y.XmlElement): Y.XmlElement[] =>
    node
      .toArray()
      .flatMap((child) =>
        child instanceof Y.XmlElement ? [...(child.getAttribute('id') ? [child] : []), ...containers(child)] : [],
      )
  return {
    state,
    blocks,
    find,
    id: (text: string) => find(text).id,
    ref: (text: string) => ({ blockId: find(text).id, checksum: checksum(find(text)) }),
    markdown: () => blocksToMarkdown(blocks()).trim(),
    /** The edit is computed first; the person types before it arrives. */
    edit(operations: BlockOperation[], options: { open?: boolean; meanwhile?: () => void } = {}) {
      const result = applyOperations(state(), { operations, markdownToBlocks, open: options.open ?? false })
      options.meanwhile?.()
      if (result.update) Y.applyUpdate(server, result.update)
      Y.applyUpdate(server, Y.encodeStateAsUpdate(person, Y.encodeStateVector(server)))
      Y.applyUpdate(person, Y.encodeStateAsUpdate(server, Y.encodeStateVector(person)))
      expect(person.getXmlFragment('document').toJSON()).toBe(server.getXmlFragment('document').toJSON())
      return result
    },
    type(blockId: string, text: string) {
      const container = containers(person.getXmlFragment('document')).find(
        (node) => node.getAttribute('id') === blockId,
      )
      const content = container!.get(0) as Y.XmlElement
      if (content.length === 0) content.insert(0, [new Y.XmlText()])
      const node = content.get(0) as Y.XmlText
      node.insert(node.length, text)
    },
    comment(blockId: string, text: string, threadId: string) {
      const marked = markCommentUpdate(state(), threadId, blockId, { text, occurrence: 0 })
      for (const doc of [server, person]) Y.applyUpdate(doc, marked!.update!)
    },
    /** The message an agent gets for operations that are refused. */
    refusal(...operations: BlockOperation[]): string {
      const { refusal } = runTask({ kind: 'edit', state: state(), operations, open: false }) as { refusal: EditRefusal }
      return (runTask({ kind: 'refusal', refusal, names: noNames() }) as { message: string }).message
    },
    /** Changes the document behind the back of the operations, the way a broken client could. */
    tamper(change: (blocks: Y.XmlElement[]) => void) {
      change(containers(server.getXmlFragment('document')))
      Y.applyUpdate(person, Y.encodeStateAsUpdate(server, Y.encodeStateVector(person)))
    },
    json: () => server.getXmlFragment('document').toJSON(),
  }
}

const LIST = '- fruit\n  - apple\n    - red apple\n  - pear\n- other'

describe('replace and the blocks nested in a block', () => {
  it('keeps them with ids, comments and what people type in them at that moment', () => {
    const page = open(LIST)
    const ids = ['apple', 'red apple', 'pear'].map(page.id)
    page.comment(page.id('pear'), 'pear', 'thread-1')
    const { replaced } = page.edit([{ op: 'replace', ...page.ref('fruit'), markdown: '- Fruit and nuts' }], {
      meanwhile: () => page.type(ids[1]!, ' typed'),
    })
    expect(page.markdown()).toBe('- Fruit and nuts\n  - apple\n    - red apple typed\n  - pear\n- other')
    expect(['apple', 'red apple typed', 'pear'].map(page.id)).toEqual(ids)
    expect(page.json()).toContain('thread-1')
    expect([...replaced]).toEqual([page.id('Fruit and nuts')])
  })

  it('keeps them below the first block when several take its place, and whatever type that has', () => {
    const page = open(LIST)
    const pear = page.id('pear')
    page.edit([{ op: 'replace', ...page.ref('fruit'), markdown: 'Fruit\n\nAfterwards' }])
    expect(page.blocks().map(ownText)).toEqual(['Fruit', 'Afterwards', 'other'])
    expect(page.blocks()[0]!.children.map(ownText)).toEqual(['apple', 'pear'])
    expect(page.id('pear')).toBe(pear)
    // A divider has no text, but can hold blocks like any other block.
    page.edit([{ op: 'replace', ...page.ref('Fruit'), markdown: '---' }])
    expect(page.blocks()[0]!.type).toBe('divider')
    expect(page.blocks()[0]!.children.map(ownText)).toEqual(['apple', 'pear'])
  })

  it('takes nested blocks of the new content as the complete ones, and keeps those that are repeated', () => {
    const page = open(LIST)
    const [apple, red, pear] = ['apple', 'red apple', 'pear'].map(page.id)
    page.comment(red!, 'red', 'thread-1')
    page.edit(
      [{ op: 'replace', ...page.ref('fruit'), markdown: '- fruit!\n  - plum\n  - apple\n    - red apple\n  - Pear' }],
      { meanwhile: () => page.type(red!, ' typed') },
    )
    expect(page.markdown()).toBe('- fruit!\n  - plum\n  - apple\n    - red apple typed\n  - Pear\n- other')
    expect(page.id('apple')).toBe(apple)
    expect(page.id('red apple typed')).toBe(red)
    expect(all(page.blocks()).map(({ id }) => id)).not.toContain(pear)
    expect(page.json()).toContain('thread-1')
  })

  it('removes them only on request', () => {
    const page = open(LIST)
    page.edit([{ op: 'replace', ...page.ref('fruit'), markdown: '- fruit', removeNested: true }])
    expect(page.markdown()).toBe('- fruit\n- other')
  })

  it('is refused when somebody changed a nested block after it was read', () => {
    const page = open(LIST)
    const read = page.ref('fruit')
    page.edit([], { meanwhile: () => page.type(page.id('red apple'), ' typed') })
    expect(() => page.edit([{ op: 'replace', ...read, markdown: '- fruit!\n  - apple' }])).toThrow(/have changed/)
  })

  it('does not guess for columns, which only consist of other blocks', () => {
    const page = open(COLUMNS)
    const columns = page.blocks()[0]!
    const op = { op: 'replace', blockId: columns.id, checksum: checksum(columns), markdown: 'instead' } as const
    expect(columns.type).toBe('columnList')
    expect(() => page.edit([op])).toThrow(/blocks inside.*removeNested/)
    page.edit([{ ...op, removeNested: true }])
    expect(page.markdown()).toBe('instead')
  })
})

describe('ids', () => {
  it('are unique: the new content cannot give the id of the replaced block to another block', () => {
    const page = open('one\n\ntwo')
    const ref = page.ref('one')
    const paragraph = (content: string, more = {}) => ({ type: 'paragraph', content, ...more })
    for (const blocks of [
      [paragraph('first'), paragraph('second', { id: ref.blockId })],
      [paragraph('first', { children: [paragraph('second', { id: ref.blockId })] })],
    ])
      expect(() => page.edit([{ op: 'replace', ...ref, blocks }])).toThrow(/^operations\[0\]: .*id/)
    page.edit([{ op: 'replace', ...ref, blocks: [paragraph('first', { id: ref.blockId }), paragraph('second')] }])
    expect(page.id('first')).toBe(ref.blockId)
  })

  it('become unique with the next edit, which names what it removes', () => {
    const page = open('first\n\nsecond\n\nthird')
    const id = page.id('first')
    page.tamper((blocks) => blocks[1]!.setAttribute('id', id))
    const result = page.edit([{ op: 'delete', ...page.ref('first') }])
    expect(editAnswer(result).removed.map(({ text }) => text)).toEqual(['first'])
    expect(editedText(result.before, result.after).lost).toHaveLength(1)
    expect(page.blocks().map(ownText)).toEqual(['second', 'third'])
    expect(new Set(idsOf(page.blocks())).size).toBe(2)
  })

  it('stay the same from one read to the next, also for the line that is left when everything is deleted', () => {
    const page = open('only')
    const { checksums } = editAnswer(page.edit([{ op: 'delete', ...page.ref('only') }]))
    expect(page.blocks().map((block) => [block.id, checksum(block)])).toEqual(Object.entries(checksums))
    expect(idsOf(page.blocks())).toEqual(idsOf(page.blocks()))
  })
})

describe('columns', () => {
  it('take other blocks only inside a column, and the refusal says how', () => {
    const page = open(`before\n\n${COLUMNS}`)
    const columns = page.blocks()[1]!
    const left = columns.children[0]!.id
    const before = page.markdown()
    const ids = idsOf(page.blocks())
    const column = { type: 'column', children: [{ type: 'paragraph', content: 'x' }] }
    const wrong: BlockOperation[] = [
      { op: 'insert', after: left, markdown: 'x' },
      { op: 'append', parentId: columns.id, markdown: 'x' },
      { op: 'move', blockId: page.id('before'), after: left },
      { op: 'move', blockId: page.id('before'), after: null, parentId: columns.id },
    ]
    for (const op of wrong) expect(() => page.edit([op])).toThrow(/^operations\[0\]: .*`parentId`.*`after`/)
    const alone: BlockOperation[] = [
      { op: 'insert', after: page.id('before'), blocks: [column] },
      { op: 'append', blocks: [column] },
      { op: 'append', parentId: page.id('before'), blocks: [column] },
      { op: 'move', blockId: left, after: page.id('before') },
    ]
    for (const op of alone) expect(() => page.edit([op])).toThrow(/^operations\[0\]: .*column list/)
    expect([page.markdown(), idsOf(page.blocks())]).toEqual([before, ids])

    page.edit([
      { op: 'append', parentId: left, markdown: 'below left' },
      { op: 'insert', after: page.id('right'), markdown: 'below right' },
      { op: 'insert', after: columns.id, markdown: 'below all' },
      { op: 'insert', after: left, blocks: [column] },
    ])
    expect(page.blocks().map(ownText)).toEqual(['before', '', 'below all'])
    expect(page.blocks()[1]!.children.map((child) => child.children.map(ownText))).toEqual([
      ['left', 'below left'],
      ['x'],
      ['right', 'below right'],
    ])
  })

  it('change places, and dissolve when only one of them has content left', () => {
    const page = open(COLUMNS)
    const [list] = page.blocks()
    const [first, second] = list!.children
    page.edit([{ op: 'move', blockId: first!.id, after: second!.id }])
    expect(page.blocks()[0]!.children).toEqual([second, first])
    const left = page.find('left')
    page.edit([{ op: 'move', blockId: left.id, after: list!.id }])
    expect(page.blocks().map(ownText)).toEqual(['right', 'left'])
    expect(page.id('left')).toBe(left.id)
  })

  it('leave every block its own text when people type while another one moves', () => {
    const page = open(`a\n\nb\n\nc\n\nd\n\n${COLUMNS}`)
    const [a, b, d, right] = ['a', 'b', 'd', 'right'].map(page.id)
    page.edit([{ op: 'move', blockId: a!, after: d! }], { meanwhile: () => page.type(b!, ' typed') })
    expect(page.blocks().slice(0, 4).map(ownText)).toEqual(['b typed', 'c', 'd', 'a'])
    const columns = page.blocks()[4]!
    page.edit(
      [
        { op: 'insert', after: null, markdown: 'top' },
        { op: 'append', parentId: columns.id, blocks: [{ type: 'column', children: [{ content: 'new' }] }] },
        { op: 'move', blockId: page.id('left'), after: right! },
      ],
      {
        meanwhile: () => page.type(right!, ' typed'),
      },
    )
    expect(page.find('right typed').id).toBe(right)
  })
})

describe('code in bold text or in a link', () => {
  const MARKDOWN = 'Run **`npm install`** as [`here`](https://example.com) and **[`there`](https://example.org)**'
  // Code has no other style beside it. An address counts more than the look of its text.
  const SHOWN = 'Run `npm install` as [here](https://example.com) and [**there**](https://example.org)'
  it('is accepted by every operation and in a new page', () => {
    expect(open(MARKDOWN).markdown()).toBe(SHOWN)
    const page = open('a\n\nb foo\n\nc\n\n| x |\n| --- |\n|  |')
    page.edit([
      { op: 'append', markdown: MARKDOWN },
      { op: 'insert', after: page.id('a'), markdown: MARKDOWN },
      { op: 'replace', ...page.ref('c'), markdown: MARKDOWN },
      { op: 'replace_text', blockId: page.id('b foo'), find: 'foo', replace: MARKDOWN },
      { op: 'set_cell', blockId: page.blocks()[3]!.id, row: 2, column: 1, markdown: MARKDOWN },
    ])
    expect(page.markdown().split(SHOWN)).toHaveLength(6)
  })

  it('keeps the address when the text of a link becomes code', () => {
    const page = open('See [the plan](https://example.com).')
    page.edit([{ op: 'replace_text', blockId: page.id('See the plan.'), find: 'the plan', replace: '`plan.md`' }])
    expect(page.markdown()).toBe('See [plan.md](https://example.com).')
  })

  it('is the only case: what a block cannot hold is refused with the number of the operation', () => {
    const page = open('a')
    const wrong = { type: 'paragraph', children: [{ type: 'column', children: [{ type: 'paragraph' }] }] }
    const operations: BlockOperation[] = [
      { op: 'append', markdown: 'b' },
      { op: 'append', blocks: [wrong] },
    ]
    expect(() => page.edit(operations)).toThrow(/^operations\[1\]: /)
    expect(() => blocksToState([wrong] as never)).toThrow(expect.objectContaining({ code: 'bad_request' }))
  })
})

describe('replace_text and set_cell', () => {
  const TABLE = '| Name | State |\n| --- | --- |\n| Anna | open |\n| Ben |  |'

  it('reads the replacement as inline Markdown, and as plain text in code', () => {
    const page = open('Read the guide first.\n\n```js\nconst a = 1\n```')
    page.edit([
      {
        op: 'replace_text',
        blockId: page.id('Read the guide first.'),
        find: 'guide',
        replace: '**new** [guide](https://example.com)',
      },
      { op: 'replace_text', blockId: page.id('const a = 1'), find: '1', replace: '**2**' },
    ])
    expect(page.markdown()).toContain('Read the **new** [guide](https://example.com) first.')
    expect(page.markdown()).toContain('const a = **2**')
    const [first] = page.blocks()
    const list = { op: 'replace_text', blockId: first!.id, find: 'first.', replace: 'a\n\n- b' } as const
    expect(() => page.edit([list])).toThrow(/within one block/)
  })

  it('keeps the style and the comments of the passage, and what people type next to it', () => {
    const page = open('Some **bold words** here')
    const id = page.id('Some bold words here')
    page.comment(id, 'words', 'thread-1')
    page.edit([{ op: 'replace_text', blockId: id, find: 'words', replace: 'text' }], {
      meanwhile: () => page.type(id, ' typed'),
    })
    expect(page.markdown()).toBe('Some **bold text** here typed')
    expect(page.json()).toContain('thread-1')
  })

  it('finds text the way it was read, also across styles and with a link', () => {
    const page = open('See **the** guide and [the plan](https://example.com).')
    const id = page.id('See the guide and the plan.')
    page.edit([{ op: 'replace_text', blockId: id, find: '**the** guide', replace: 'a manual' }])
    page.edit([{ op: 'replace_text', blockId: id, find: '[the plan](https://example.com)', replace: 'no plan' }])
    expect(page.markdown()).toBe('See a manual and no plan.')
  })

  it('does not take a link with another address for the one that was read', () => {
    const page = open('[plan](https://new.example.com) and **foo** and foo')
    const [{ id }] = page.blocks() as [TwigpageBlock]
    const replace = { op: 'replace_text', blockId: id, replace: 'x' } as const
    for (const find of ['[plan](https://old.example.com)', '**plan**'])
      expect(page.refusal({ ...replace, find })).toMatch(/was not found/)
    expect(page.refusal({ ...replace, find: 'foo, plan' })).toMatch(/was not found/)
    // Of two equal words, the one that looks like the text given.
    page.edit([{ ...replace, find: '**foo**', replace: 'bar' }])
    expect(page.markdown()).toBe('[plan](https://new.example.com) and bar and foo')
    page.edit([{ ...replace, find: '[plan](https://new.example.com)', replace: '[a\\*b](https://example.com)' }])
    // An escaped character is no style, so the link stays.
    page.edit([{ ...replace, find: 'a\\*b', replace: 'list' }])
    expect(page.markdown()).toBe('[list](https://example.com) and bar and foo')

    const table = open('| Name | Plan |\n| --- | --- |\n| Anna | [plan](https://new.example.com) |')
    const cell = { op: 'set_cell', blockId: table.blocks()[0]!.id, row: 'Anna', column: 2, markdown: 'x' } as const
    expect(table.refusal({ ...cell, old: '[plan](https://old.example.com)' })).toMatch(/does not hold/)
    table.edit([{ ...cell, old: '[plan](https://new.example.com)' }])
  })

  it('says so when an earlier operation of the same call has changed the text', () => {
    const page = open(`foo and more\n\n${TABLE}`)
    const blockId = page.id('foo and more')
    const table = page.blocks()[1]!.id
    const text = page.refusal(
      { op: 'replace_text', blockId, find: 'foo', replace: 'bar' },
      { op: 'replace_text', blockId, find: 'foo and', replace: 'x' },
    )
    expect(text).toMatch(/^operations\[1\]: .*not found.*earlier operation/)
    expect(text).not.toContain('title of a page link')
    const cell = { op: 'set_cell', blockId: table, row: 'Ben', column: 'State', markdown: 'done' } as const
    expect(page.refusal(cell, cell)).toMatch(/is not empty.*earlier operation/)
    const gone = { op: 'insert', after: blockId, markdown: 'x' } as const
    expect(() => page.edit([{ op: 'delete', ...page.ref('foo and more') }, gone])).toThrow(/earlier operation/)
    expect(() => page.edit([{ ...gone, after: 'nowhere' }])).not.toThrow(/earlier operation/)
  })

  it('works in the cells of a table, at exactly one place', () => {
    const page = open(TABLE)
    const { id } = page.blocks()[0]!
    page.edit([{ op: 'replace_text', blockId: id, find: 'open', replace: '`closed`' }])
    expect(page.markdown()).toMatch(/\| Anna +\| `closed` +\|/)
    expect(() => page.edit([{ op: 'replace_text', blockId: id, find: 'a', replace: 'x' }])).toThrow(/occurs \d times/)
  })

  it('fills an empty cell, and changes another one only with its present text', () => {
    const page = open(TABLE)
    const { id } = page.blocks()[0]!
    const cell = { op: 'set_cell', blockId: id, column: 'State' } as const
    page.edit([{ ...cell, row: 'Ben', markdown: '**done**' }])
    expect(page.markdown()).toMatch(/\| Ben +\| \*\*done\*\* +\|/)
    expect(() => page.edit([{ ...cell, row: 2, markdown: 'x' }])).toThrow(/is not empty/)
    expect(() => page.edit([{ ...cell, row: 2, markdown: 'x', old: 'closed' }])).toThrow(/does not hold/)
    page.edit([{ ...cell, row: 2, column: 2, markdown: '', old: 'open' }])
    expect(page.markdown()).toMatch(/\| Anna +\| +\|/)
    expect(() => page.edit([{ ...cell, row: 'Carl', markdown: 'x' }])).toThrow(/Anna.*Ben/)
    expect(() => page.edit([{ ...cell, row: 9, markdown: 'x' }])).toThrow(/row/)
  })

  it('takes the text of a cell as the page shows it, with its colour and with `|` in a formula', () => {
    const page = open(
      '| Name | State |\n| --- | --- |\n| {text=red} Anna | {background=yellow} open |\n| $a\\|b$ | `c\\|d` |',
    )
    const { id } = page.blocks()[0]!
    const set = { op: 'set_cell', blockId: id, column: 2 } as const
    const shown = (row: number) => page.markdown().split('\n')[row]!
    expect(shown(3)).toContain('$a\\|b$')
    page.edit([{ ...set, row: '{text=red} Anna', old: '{background=yellow} open', markdown: 'done' }])
    expect(shown(2)).toBe('| {text=red} Anna | {background=yellow} done |')
    page.edit([{ ...set, row: 'Anna', old: 'done', markdown: '{background=green text=blue} **ok**' }])
    expect(shown(2)).toBe('| {text=red} Anna | {text=blue background=green} **ok** |')
    page.edit([
      { ...set, row: 'Anna', old: '{text=blue background=green} **ok**', markdown: '{background=default} a|b' },
    ])
    expect(shown(2)).toBe('| {text=red} Anna | {text=blue} a\\|b |')

    page.edit([{ ...set, row: '$a\\|b$', old: '`c\\|d`', markdown: '$x\\|y$ `e|f`' }])
    expect(shown(3)).toBe('| $a\\|b$ | $x\\|y$ <code>e\\|f</code> |')
    const replace = { op: 'replace_text', blockId: id } as const
    page.edit([{ ...replace, find: '$x\\|y$', replace: '$y\\|z$' }])
    expect(shown(3)).toBe('| $a\\|b$ | $y\\|z$ <code>e\\|f</code> |')
    page.edit([{ ...replace, find: '{text=red} Anna', replace: '{text=green} Anna B.' }])
    expect(shown(2)).toContain('| {text=green} Anna B. |')
    expect(page.refusal({ ...replace, find: '{text=red} Anna', replace: 'x' })).toMatch(/was not found/)
    expect(() => page.edit([{ ...set, row: 'Anna B.', old: 'a|b', markdown: '{weird} {a}' }])).not.toThrow()
    expect(shown(2)).toContain('{weird} {a}')
  })

  it('counts a cell with nothing but a space as empty, and reads line breaks and merged cells right', () => {
    const page = open('text')
    const cell = (text: string, props = {}) => ({ type: 'tableCell', content: text, props })
    const rows = [
      { cells: [cell('a', { colspan: 2 }), cell('b')] },
      { cells: [cell('c', { rowspan: 2 }), cell(' '), cell('one\ntwo')] },
      { cells: [cell('d'), cell('e')] },
    ]
    page.edit([{ op: 'append', blocks: [{ id: 't', type: 'table', content: { type: 'tableContent', rows } }] }])
    const set = { op: 'set_cell', blockId: 't' } as const
    page.edit([{ ...set, row: 2, column: 2, markdown: 'x' }])
    page.edit([{ ...set, row: 2, column: 3, markdown: 'y', old: 'one\\\ntwo' }])
    page.edit([{ ...set, row: 3, column: 'b', markdown: 'z', old: 'e' }])
    const texts = (page.blocks()[1]!.content as { rows: { cells: { content: { text: string }[] }[] }[] }).rows
    expect(texts.map((row) => row.cells.map(({ content }) => content[0]?.text))).toEqual([
      ['a', 'b'],
      ['c', 'x', 'y'],
      ['d', 'z'],
    ])
  })

  it('adds and removes rows only where no cell spans several rows, as wide as the table is', () => {
    const page = open('text')
    const cell = (text: string, props = {}) => ({ type: 'tableCell', content: text, props })
    const wide = [{ cells: [cell('a', { colspan: 2 }), cell('b')] }, { cells: [cell('c'), cell('d'), cell('e')] }]
    const tall = [{ cells: [cell('f', { rowspan: 2 }), cell('g')] }, { cells: [cell('h')] }]
    page.edit([
      {
        op: 'append',
        blocks: [
          { id: 'w', type: 'table', content: { type: 'tableContent', rows: wide } },
          { id: 't', type: 'table', content: { type: 'tableContent', rows: tall } },
        ],
      },
    ])
    page.edit([{ op: 'add_row', blockId: 'w', after: 'a', cells: ['x', '', 'z'] }])
    page.edit([{ op: 'delete_row', blockId: 'w', row: 'c', old: ['c', 'd', 'e'] }])
    const rows = (page.blocks()[1]!.content as { rows: { cells: { content: { text: string }[] }[] }[] }).rows
    expect(rows.map((row) => row.cells.map(({ content }) => content[0]?.text))).toEqual([
      ['a', 'b'],
      ['x', undefined, 'z'],
    ])
    const refused: BlockOperation[] = [
      { op: 'add_row', blockId: 't', cells: [] },
      { op: 'delete_row', blockId: 't', row: 2, old: ['h'] },
    ]
    for (const op of refused) expect(() => page.edit([op])).toThrow(/cells that span several rows/)
  })

  it('merges changes of different cells, and refuses the same cell twice', () => {
    const page = open(TABLE)
    const { id } = page.blocks()[0]!
    const fill = (column: string, row: string, markdown: string, old?: string) =>
      ({ op: 'set_cell', blockId: id, row, column, markdown, ...(old ? { old } : {}) }) as const
    const before = page.state()
    const updates = [fill('State', 'Ben', 'one'), fill('State', 'Anna', 'two', 'open')].map(
      (op) => applyOperations(before, { operations: [op], markdownToBlocks }).update!,
    )
    const merged = stateToBlocks(Y.mergeUpdates([before, ...updates]))
    expect(blocksToMarkdown(merged)).toMatch(/Anna +\| two.*Ben +\| one/s)
    page.edit([fill('State', 'Ben', 'one')])
    expect(() => page.edit([fill('State', 'Ben', 'other')])).toThrow(/is not empty/)
  })

  it('colours a cell with the prefix also without a space after it, as in the Markdown of a table', () => {
    const page = open('| Week | Value |\n| --- | --- |\n| {background=red}1 | a |')
    const { id } = page.blocks()[0]!
    page.edit([{ op: 'set_cell', blockId: id, row: 2, column: 2, old: 'a', markdown: '{background=yellow}2 [x]' }])
    expect(page.markdown().split('\n')[2]).toBe('| {background=red} 1 | {background=yellow} 2 [x] |')
  })

  it('blames an earlier operation only if it changed the cell in question', () => {
    const page = open(TABLE)
    const { id } = page.blocks()[0]!
    const anna = { op: 'set_cell', blockId: id, row: 'Anna', column: 'State' } as const
    const ben = { op: 'set_cell', blockId: id, row: 'Ben', column: 'State', markdown: 'x' } as const
    const text = page.refusal(ben, { ...anna, old: 'closed', markdown: 'y' })
    expect(text).toMatch(/^operations\[1\]: .*does not hold the text given as `old`\. The cell holds now: "open"\.$/)
    expect(page.refusal(ben, { ...anna, row: 'Ben', old: 'other', markdown: 'y' })).toMatch(/earlier operation/)
  })

  it('names a row or column by the whole text of its first cell, and says so', () => {
    const page = open('| Week [A2-008] | Value |\n| --- | --- |\n| 3 | a |')
    const cell = { op: 'set_cell', blockId: page.blocks()[0]!.id, row: '3', markdown: 'b', old: 'a' } as const
    expect(() => page.edit([{ ...cell, column: 'Week' }])).toThrow(
      /No column has "Week" as its whole header\. Give the whole text or the number; the columns are 1 "Week \[A2-008\]", 2 "Value"\./,
    )
    page.edit([{ ...cell, column: 'Value' }])
    expect(page.markdown()).toContain('| 3 | b |')
  })
})

describe('move', () => {
  const SECTIONS = '# One\n\na\n\n## One A\n\nb\n\n# Two\n\n- item\n  - nested\n\n# Three'

  it('takes a section along: everything up to the next heading of the same or a higher level', () => {
    const page = open(SECTIONS)
    const { moved } = page.edit([{ op: 'move', blockId: page.id('One'), after: page.id('item'), section: true }])
    expect(page.blocks().map(ownText)).toEqual(['Two', 'item', 'One', 'a', 'One A', 'b', 'Three'])
    expect(moved[0]).toHaveLength(4)
    page.edit([{ op: 'move', blockId: page.id('One A'), after: null, section: true }])
    expect(page.blocks().map(ownText)).toEqual(['One A', 'b', 'Two', 'item', 'One', 'a', 'Three'])
    const section = { op: 'move', section: true } as const
    expect(() => page.edit([{ ...section, blockId: page.id('a'), after: null }])).toThrow(/not a heading/)
    expect(() => page.edit([{ ...section, blockId: page.id('One'), after: page.id('a') }])).toThrow(/into itself/)
  })

  it('moves a whole page that is one section to its own start without a change', () => {
    const page = open('# Only\n\ntext')
    expect(page.edit([{ op: 'move', blockId: page.id('Only'), after: null, section: true }]).update).toBeNull()
  })

  it('puts a heading into a list item only if that is said', () => {
    const page = open(SECTIONS)
    const move = { op: 'move', blockId: page.id('Three'), after: page.id('nested') } as const
    expect(() => page.edit([move])).toThrow(/would become part of that item/)
    expect(() => page.edit([{ ...move, parentId: page.id('One') }])).toThrow(/not directly inside/)
    page.edit([{ ...move, parentId: page.id('item') }])
    expect(page.find('item').children.map(ownText)).toEqual(['nested', 'Three'])
  })
})

describe('set_props', () => {
  it('takes the names that Markdown has too, and names the valid ones when one is wrong', () => {
    const page = open('text\n\n- [ ] task')
    page.edit([{ op: 'set_props', blockId: page.id('text'), props: { background: 'yellow' } }])
    expect(page.find('text').props).toMatchObject({ backgroundColor: 'yellow' })
    const wrong = { op: 'set_props', blockId: page.id('task'), props: { done: true } } as const
    expect(() => page.edit([wrong])).toThrow(/"done".*checked/)
    expect(() => page.edit([wrong])).toThrow(/background or backgroundColor, text or textColor/)
    expect(() => page.edit([{ ...wrong, props: { checked: 'yes' } }])).toThrow(/checked/)
  })

  it('takes only known colours, and names them', () => {
    const page = open('text')
    const set = (props: Record<string, string>) => ({ op: 'set_props', blockId: page.id('text'), props }) as const
    for (const props of [{ background: 'none' }, { textColor: '' }] as Record<string, string>[])
      expect(() => page.edit([set(props)])).toThrow(/invalid value\. Valid values: default, gray, .*, red\./)
    page.edit([set({ text: 'red', backgroundColor: 'default' })])
    expect(page.find('text').props).toMatchObject({ textColor: 'red', backgroundColor: 'default' })
  })
})

describe('append to a section and inserts after one block', () => {
  const PAGE = '# One\n\na\n\n## One A\n\nb\n\n# Two\n\nc'

  it('adds at the end of a section, before the next heading of the same or a higher level', () => {
    const page = open(PAGE)
    page.edit([
      { op: 'append', section: page.id('One A'), markdown: 'end of one A' },
      { op: 'append', section: page.id('One'), markdown: 'end of one' },
      { op: 'append', section: page.id('Two'), markdown: '## Two A\n\nend of two' },
      { op: 'append', section: page.id('Two'), markdown: 'after that' },
    ])
    expect(page.blocks().map(ownText)).toEqual([
      'One',
      'a',
      'One A',
      'b',
      'end of one A',
      'end of one',
      'Two',
      'c',
      'Two A',
      'end of two',
      'after that',
    ])
    expect(page.blocks().every((block) => block.children.length === 0)).toBe(true)
    expect(() => page.edit([{ op: 'append', section: page.id('a'), markdown: 'x' }])).toThrow(/not a heading/)
    const both = { op: 'append', section: page.id('One'), parentId: page.id('One'), markdown: 'x' } as const
    expect(() => page.edit([both])).toThrow(/not both/)
  })

  it('still nests in a heading given as parentId, such as a foldable one', () => {
    const page = open('# Folded\n\nafter')
    page.edit([{ op: 'set_props', blockId: page.id('Folded'), props: { isToggleable: true } }])
    page.edit([{ op: 'append', parentId: page.id('Folded'), markdown: 'inside' }])
    expect(page.blocks()[0]!.children.map(ownText)).toEqual(['inside'])
  })

  it('keeps the order of several inserts after one block in one call', () => {
    const page = open('anchor\n\nlast')
    const after = page.id('anchor')
    page.edit([
      { op: 'insert', after, markdown: 'first' },
      { op: 'insert', after, markdown: 'second\n\nthird' },
      { op: 'insert', after: null, markdown: 'top 1' },
      { op: 'insert', after: null, markdown: 'top 2' },
      { op: 'insert', after, markdown: 'fourth' },
    ])
    expect(page.blocks().map(ownText)).toEqual([
      'top 1',
      'top 2',
      'anchor',
      'first',
      'second',
      'third',
      'fourth',
      'last',
    ])
    // Another call puts its block right after the anchor again: it cannot know what an earlier call added.
    page.edit([{ op: 'insert', after, markdown: 'later' }])
    expect(page.blocks().map(ownText).slice(2, 4)).toEqual(['anchor', 'later'])
  })
})

describe('what an edit reports', () => {
  it('names the operations that changed nothing', () => {
    const page = open('same text\n\nother')
    const { unchanged } = page.edit([
      { op: 'replace_text', blockId: page.id('same text'), find: 'same', replace: 'same' },
      { op: 'replace_text', blockId: page.id('other'), find: 'other', replace: 'changed' },
      { op: 'set_props', blockId: page.id('same text'), props: { background: 'default' } },
    ])
    expect(unchanged).toEqual([0, 2])
  })
})

describe('append to a page without content', () => {
  it('leaves no empty paragraph behind', () => {
    const page = open('')
    const [empty] = page.blocks()
    page.edit([{ op: 'append', markdown: '# Title\n\ntext' }])
    expect(page.blocks().map(ownText)).toEqual(['Title', 'text'])
    expect(page.blocks()[0]!.id).toBe(empty!.id)
    // A page that ends with an empty line, but has content, keeps it.
    const other = open('text')
    other.edit([{ op: 'append', blocks: [{ type: 'paragraph' }] }])
    other.edit([{ op: 'append', markdown: 'more' }])
    expect(other.blocks().map(ownText)).toEqual(['text', '', 'more'])
  })

  it('keeps the line of a person whose cursor is in it', () => {
    const page = open('')
    const line = page.blocks()[0]!.id
    page.edit([{ op: 'append', markdown: 'from an agent' }], {
      open: true,
      meanwhile: () => page.type(line, 'typed'),
    })
    expect(page.blocks().map(ownText)).toEqual(['from an agent', 'typed'])
    expect(page.blocks()[1]!.id).toBe(line)
  })
})

it('leaves a sound page after any operation, or refuses it with its number (random)', () => {
  const MARKDOWN = [
    'new',
    '**`bold code`**',
    '- new\n  - nested',
    '# New',
    COLUMNS.replace('left', 'new left').replace('right', 'new right'),
    '| new |\n| --- |\n| cell |',
    '---',
  ]
  const PAGE = `one\n\n# Two\n\n- three\n  - four\n    - five\n\n${COLUMNS}\n\n| six | seven |\n| --- | --- |\n| eight |  |\n\nnine`
  const operation = fc.record({
    op: fc.constantFrom('append', 'insert', 'replace', 'delete', 'move', 'set_props', 'replace_text', 'set_cell'),
    block: fc.nat(30),
    other: fc.option(fc.nat(30)),
    parent: fc.option(fc.nat(30), { freq: 2 }),
    markdown: fc.constantFrom(...MARKDOWN),
    flag: fc.boolean(),
  })
  let applied = 0
  let refused = 0
  fc.assert(
    fc.property(fc.array(operation, { minLength: 1, maxLength: 8 }), (operations) => {
      const page = open(PAGE)
      for (const { op, block, other, parent, markdown, flag } of operations) {
        const blocks = all(page.blocks())
        const pick = (index: number) => blocks[index % blocks.length]!
        const blockId = pick(block).id
        const after = other === null ? null : pick(other).id
        const inside = parent === null ? {} : { parentId: pick(parent).id }
        const sum = checksum(pick(block))
        const given = {
          append: { op: 'append', markdown, ...inside },
          insert: { op: 'insert', after, markdown },
          replace: { op: 'replace', blockId, checksum: sum, markdown, removeNested: flag },
          delete: { op: 'delete', blockId, checksum: sum },
          move: { op: 'move', blockId, after, section: flag, ...inside },
          set_props: { op: 'set_props', blockId, props: { background: 'yellow' } },
          replace_text: { op: 'replace_text', blockId, find: 'e', replace: '**`e`**' },
          set_cell: { op: 'set_cell', blockId, row: 2, column: 2, markdown },
        }[op] as BlockOperation
        let result: ReturnType<typeof page.edit>
        try {
          result = page.edit([given])
        } catch (error) {
          refused++
          expect((error as { code: string }).code).toMatch(/^(bad_request|stale_block)$/)
          expect((error as Error).message).toMatch(/^operations\[0\]: /)
          continue
        }
        applied++
        const now = all(page.blocks())
        const ids = now.map(({ id }) => id)
        expect(new Set(ids).size).toBe(ids.length)
        expect(idsOf(page.blocks())).toEqual(ids)
        // The caller learns the new state of every block that is new or changed, and the name of every one that went.
        const { checksums, removed } = editAnswer(result)
        const named = now.filter(({ id }) => id in checksums).map((one) => [one.id, checksum(one)])
        expect(checksums).toEqual(Object.fromEntries(named))
        const before = new Set(blocks.map(({ id }) => id))
        expect(ids.filter((id) => !before.has(id) && !(id in checksums))).toEqual([])
        expect(removed.map(({ id }) => id)).toEqual([...before].filter((id) => !ids.includes(id)))
        // Only what is named goes away with its text.
        if (op !== 'replace' && op !== 'delete') for (const { text } of removed) expect(text).toBe('')
      }
    }),
    { numRuns: Number(process.env['FC_RUNS'] ?? 150), seed },
  )
  expect(applied).toBeGreaterThan(refused)
})
