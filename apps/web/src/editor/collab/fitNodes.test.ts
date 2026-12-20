import { BlockNoteEditor } from '@blocknote/core'
import { withCollaboration } from '@blocknote/core/yjs'
import { DOC_FRAGMENT, EDITOR_SCHEMA_OPTIONS } from '@twigpage/schema/editor'
import { TextSelection } from 'prosemirror-state'
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { fastSyncExtension } from '../performance/fastSync.ts'
import { type BrowserEditor, browserSchema } from '../schema.ts'
import { fit } from './fitNodes.ts'

/**
 * Blocks in a shape the schema does not allow, as changes made at the same moment leave them until the server repairs
 * them, and types or marks that an older tab does not know. The browser shows them as well as it can and deletes
 * nothing.
 */

interface Person {
  doc: Y.Doc
  editor: BrowserEditor
  outbox: Uint8Array[]
}

const NET = 'net'
const open: Person[] = []

afterEach(() => {
  for (const { doc, editor } of open.splice(0)) {
    editor.unmount()
    doc.destroy()
  }
  document.body.replaceChildren()
})

function person(clientId: number): Person {
  const doc = new Y.Doc()
  doc.clientID = clientId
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
  const created: Person = { doc, editor, outbox: [] }
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== NET) created.outbox.push(update)
  })
  open.push(created)
  return created
}

function people(blocks: unknown[]): [Person, Person] {
  const a = person(1)
  const b = person(2)
  a.editor.replaceBlocks(a.editor.document, blocks as never)
  Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc), NET)
  a.outbox.length = 0
  b.outbox.length = 0
  return [a, b]
}

/** Everything each sent so far reaches the other one; no server repairs anything here. */
function exchange(a: Person, b: Person): void {
  const [fromA, fromB] = [a.outbox.splice(0), b.outbox.splice(0)]
  for (const update of fromA) Y.applyUpdate(b.doc, update, NET)
  for (const update of fromB) Y.applyUpdate(a.doc, update, NET)
}

/** The Yjs text of the whole page, whatever the editor shows. */
const stored = (one: Person) => one.doc.getXmlFragment(DOC_FRAGMENT).toString()
const shown = (one: Person) => {
  const { doc } = one.editor.prosemirrorState
  return doc.textBetween(0, doc.content.size, '\n', '\u0001')
}

/** Two people change the type of block b1 at the same moment: b1 has a heading and a list item in Yjs. */
function twoContents(): [Person, Person] {
  const [a, b] = people([
    { id: 'b1', type: 'paragraph', content: 'hello', children: [{ id: 'n1', type: 'paragraph', content: 'nested' }] },
    { id: 'b2', type: 'paragraph', content: 'after' },
  ])
  a.editor.updateBlock('b1', { type: 'heading' } as never)
  b.editor.updateBlock('b1', { type: 'bulletListItem' } as never)
  b.editor.setTextCursorPosition('b1', 'end')
  b.editor.insertInlineContent(' from b')
  exchange(a, b)
  return [a, b]
}

describe('the nearest valid node', () => {
  const schema = () => person(9).editor.pmSchema

  it('keeps the children that fit, in order, and leaves out the others', () => {
    const s = schema()
    const content = (name: string, text: string) => s.node(name, null, [s.text(text)])
    const group = (id: string) =>
      s.node('blockGroup', null, [s.node('blockContainer', { id }, [content('paragraph', id)])])
    const node = fit(s, 'blockContainer', { id: 'x' }, [
      content('heading', 'H'),
      content('bulletListItem', 'L'),
      group('g1'),
      group('g2'),
    ])
    expect(node).not.toHaveProperty('hidden')
    const json = (node as ReturnType<typeof s.node>).toJSON()
    expect(json.content.map((child: { type: string }) => child.type)).toEqual(['heading', 'blockGroup'])
    expect(JSON.stringify(json)).toContain('g1')
    expect(JSON.stringify(json)).not.toContain('g2')
  })

  it('puts an empty paragraph where a block has no content', () => {
    const s = schema()
    const group = s.node('blockGroup', null, [s.node('blockContainer', { id: 'n' }, [s.node('paragraph')])])
    const node = fit(s, 'blockContainer', { id: 'x' }, [group]) as ReturnType<typeof s.node>
    node.check()
    expect(node.toJSON().content.map((child: { type: string }) => child.type)).toEqual(['paragraph', 'blockGroup'])
  })

  it('fills a column list with one column, and hides a type it does not know', () => {
    const s = schema()
    const column = s.node('column', { id: 'c' }, [s.node('blockContainer', { id: 'n' }, [s.node('paragraph')])])
    const node = fit(s, 'columnList', { id: 'l' }, [column]) as ReturnType<typeof s.node>
    node.check()
    expect(node.childCount).toBe(2)
    expect(fit(s, 'newKindOfBlock', null, [])).toEqual({ hidden: true, nodeSize: 0 })
  })
})

describe('a block with two contents before the server repairs it', () => {
  it('shows the first content and keeps the other one in Yjs', () => {
    const [a, b] = twoContents()
    for (const one of [a, b]) {
      one.editor.prosemirrorState.doc.check()
      expect(stored(one)).toContain('hello from b')
      expect(shown(one)).toContain('nested')
      expect(shown(one)).toContain('after')
    }
    expect(a.editor.getBlock('b1')!.type).toBe('heading')
  })

  it('keeps the hidden content when the person types into the same block', () => {
    const [a] = twoContents()
    a.editor.setTextCursorPosition('b1', 'end')
    a.editor.insertInlineContent('!')
    expect(stored(a)).toContain('hello from b')
    expect(stored(a)).toContain('hello!')
    expect(a.outbox.length).toBeGreaterThan(0)
    a.editor.updateBlock('b1', { props: { level: 2 } } as never)
    expect(stored(a)).toContain('hello from b')
  })

  it('shows the hidden content once the block fits again', () => {
    const [a] = twoContents()
    expect(shown(a)).not.toContain('from b')
    // What the server's repair does when the first content has to go.
    const container = (a.doc.getXmlFragment(DOC_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlElement
    Y.transact(a.doc, () => container.delete(0, 1), NET)
    expect(shown(a)).toContain('hello from b')
    expect(a.editor.getBlock('b1')!.type).toBe('bulletListItem')
  })

  it('keeps it when the person nests or deletes a block next to it', () => {
    const [a] = twoContents()
    a.editor.setTextCursorPosition('b2')
    a.editor.nestBlock()
    expect(stored(a)).toContain('hello from b')
    a.editor.removeBlocks(['n1'])
    expect(stored(a)).toContain('hello from b')
    expect(stored(a)).not.toContain('nested')
  })

  it('keeps the caret in a block nested below it when others change the page', () => {
    const [a, b] = twoContents()
    const nested = a.editor.getBlock('n1')!
    a.editor.setTextCursorPosition(nested, 'end')
    a.editor.focus()
    // The caret after "nest", in the nested block.
    const { state } = a.editor._tiptapEditor.view
    const at = state.selection.from - 2
    a.editor._tiptapEditor.view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, at)))
    // Another person types at the start of the first block; the page is rendered again.
    b.editor.setTextCursorPosition('b1', 'start')
    b.editor.insertInlineContent('>> ')
    exchange(a, b)
    a.editor._tiptapEditor.view.dispatch(a.editor._tiptapEditor.view.state.tr.insertText('X'))
    exchange(a, b)
    expect(a.editor.getBlock('n1')!.content).toEqual([{ type: 'text', text: 'nestXed', styles: {} }])
    expect(stored(b)).toContain('nestXed')
  })
})

describe('content an older tab does not know', () => {
  /** A page whose second block has a type, and whose text has a mark, of a newer version. */
  function newer(): Person {
    const source = new Y.Doc()
    const fragment = source.getXmlFragment(DOC_FRAGMENT)
    const block = (id: string, content: Y.XmlElement) => {
      const container = new Y.XmlElement('blockContainer')
      container.setAttribute('id', id)
      container.insert(0, [content])
      return container
    }
    const paragraph = new Y.XmlElement('paragraph')
    const text = new Y.XmlText()
    text.insert(0, 'marked words', { sparkle: {} } as never)
    paragraph.insert(0, [text])
    const unknown = new Y.XmlElement('newKindOfBlock')
    unknown.setAttribute('source', 'kept')
    const group = new Y.XmlElement('blockGroup')
    group.insert(0, [block('b1', paragraph), block('b2', unknown), block('b3', new Y.XmlElement('paragraph'))])
    fragment.insert(0, [group])
    const one = person(5)
    Y.applyUpdate(one.doc, Y.encodeStateAsUpdate(source), NET)
    return one
  }

  it('deletes neither the block nor the text', () => {
    const one = newer()
    expect(shown(one)).toContain('marked words')
    expect(stored(one)).toContain('newkindofblock')
    expect(stored(one)).toContain('sparkle')
    one.editor.setTextCursorPosition('b3')
    one.editor.insertInlineContent('typed')
    expect(stored(one)).toContain('newkindofblock')
    expect(stored(one)).toContain('typed')
  })
})
