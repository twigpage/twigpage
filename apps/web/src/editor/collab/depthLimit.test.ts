import { BlockNoteEditor } from '@blocknote/core'
import { withCollaboration } from '@blocknote/core/yjs'
import { DOC_FRAGMENT, EDITOR_SCHEMA_OPTIONS, MAX_DOC_DEPTH, MAX_EDITOR_DEPTH } from '@twigpage/schema/editor'
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { type BrowserEditor, browserSchema } from '../schema.ts'
import { deepestIn, depthLimitExtension } from './depthLimit.ts'

/** Nesting with Tab stops at the depth the server takes, and the block stays where it is. */

const open: { doc: Y.Doc; editor: BrowserEditor }[] = []
afterEach(() => {
  for (const { doc, editor } of open.splice(0)) {
    editor.unmount()
    doc.destroy()
  }
  document.body.replaceChildren()
})

function editorWith(doc: Y.Doc): BrowserEditor {
  const editor = BlockNoteEditor.create(
    withCollaboration({
      ...EDITOR_SCHEMA_OPTIONS,
      schema: browserSchema,
      extensions: [depthLimitExtension],
      collaboration: { fragment: doc.getXmlFragment(DOC_FRAGMENT), provider: {}, user: { name: 'A', color: '#111' } },
    }),
  ) as unknown as BrowserEditor
  const element = document.createElement('div')
  document.body.append(element)
  editor.mount(element)
  open.push({ doc, editor })
  return editor
}

/** Blocks nested `levels` deep; the deepest level holds `p` and `q`. */
function chain(levels: number): unknown[] {
  let blocks: unknown[] = [
    { id: 'p', type: 'paragraph', content: 'p' },
    { id: 'q', type: 'paragraph', content: 'q' },
  ]
  for (let level = levels - 1; level >= 1; level--)
    blocks = [{ id: `l${level}`, type: 'paragraph', content: `l${level}`, children: blocks }]
  return blocks
}

/** Level of a block: top-level blocks are level 1. */
function levelOf(editor: BrowserEditor, id: string): number {
  let level = 0
  for (let block = editor.getBlock(id); block; block = editor.getParentBlock(block.id)) level++
  return level
}

/** Deepest Yjs element, counted like the server (`depth.ts`): the page's own group is level 1. */
function yDepth(doc: Y.Doc): number {
  let deepest = 0
  const stack: [Y.XmlElement | Y.XmlFragment, number][] = [[doc.getXmlFragment(DOC_FRAGMENT), 0]]
  for (let next = stack.pop(); next; next = stack.pop()) {
    const [type, depth] = next
    for (const child of type.toArray()) {
      deepest = Math.max(deepest, depth + 1)
      if (child instanceof Y.XmlElement) stack.push([child, depth + 1])
    }
  }
  return deepest
}

describe('nesting limit in the editor', () => {
  it('nests with Tab until the limit, then leaves the block where it is', () => {
    const doc = new Y.Doc()
    const editor = editorWith(doc)
    // Deepest level the editor allows: container 2L, paragraph 2L + 1, text 2L + 2.
    const deepest = Math.floor((MAX_EDITOR_DEPTH - 2) / 2)
    editor.replaceBlocks(editor.document, chain(deepest - 1) as never)
    expect(levelOf(editor, 'q')).toBe(deepest - 1)
    editor.setTextCursorPosition('q')
    editor.nestBlock()
    expect(levelOf(editor, 'q')).toBe(deepest)
    expect(yDepth(doc)).toBe(MAX_EDITOR_DEPTH)
    // One more level would be too deep: nothing happens.
    editor.replaceBlocks(editor.document, chain(deepest) as never)
    editor.setTextCursorPosition('q')
    editor.nestBlock()
    expect(levelOf(editor, 'q')).toBe(deepest)
    expect(editor.getBlock('q')?.content).toEqual([{ type: 'text', text: 'q', styles: {} }])
    expect(yDepth(doc)).toBeLessThanOrEqual(MAX_EDITOR_DEPTH)
    expect(MAX_EDITOR_DEPTH * 2).toBeLessThan(MAX_DOC_DEPTH)
  })

  it('counts the whole range of a change, also of a deep paste', () => {
    const editor = editorWith(new Y.Doc())
    editor.replaceBlocks(editor.document, chain(3) as never)
    const { doc } = editor.prosemirrorState
    // l1 > l2 > p: container of level 3 at 6, paragraph 7, its text 8.
    expect(deepestIn(doc, 0, doc.content.size)).toBe(8)
    const tooDeep = chain(Math.ceil(MAX_EDITOR_DEPTH / 2))
    editor.replaceBlocks(editor.document, tooDeep as never)
    expect(levelOf(editor, 'q')).toBe(3)
  })
})
