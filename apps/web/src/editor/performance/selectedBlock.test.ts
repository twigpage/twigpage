import { BlockNoteEditor } from '@blocknote/core'
import { withCollaboration } from '@blocknote/core/yjs'
import { DOC_FRAGMENT, EDITOR_SCHEMA_OPTIONS, type TwigpagePartialBlock } from '@twigpage/schema/editor'
import { NodeSelection, TextSelection } from 'prosemirror-state'
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { type BrowserEditor, browserSchema } from '../schema.ts'
import { fastSyncExtension } from './fastSync.ts'

/** A block without text stays selected, and what others change is shown, whatever they do with it or around it. */

interface Person {
  doc: Y.Doc
  editor: BrowserEditor
}

const open: Person[] = []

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
})

const send = (from: Person, to: Person) =>
  Y.applyUpdate(to.doc, Y.encodeStateAsUpdate(from.doc, Y.encodeStateVector(to.doc)))

const image = (id: string): TwigpagePartialBlock => ({
  id,
  type: 'image',
  props: { url: `https://files.example/${id}`, name: id },
})
const text = (id: string): TwigpagePartialBlock => ({ id, type: 'paragraph', content: id })

/** Ada has the image "mine" selected; Ben sees the same page. */
function start(blocks: TwigpagePartialBlock[]): [Person, Person] {
  const [ada, ben] = [person(1), person(2)]
  ada.editor.replaceBlocks(ada.editor.document, blocks)
  send(ada, ben)
  ada.editor.setTextCursorPosition('mine')
  expect(ada.editor.prosemirrorState.selection).toBeInstanceOf(NodeSelection)
  return [ada, ben]
}

const ids = ({ editor }: Person) => {
  const found: string[] = []
  editor.forEachBlock((block) => found.push(block.id) > 0)
  return found
}

describe('an image is selected while somebody else', () => {
  const acts: Record<string, (ben: BrowserEditor) => void> = {
    'moves it up': (ben) => {
      ben.setTextCursorPosition('mine')
      ben.moveBlocksUp()
    },
    'moves it down': (ben) => {
      ben.setTextCursorPosition('mine')
      ben.moveBlocksDown()
    },
    'nests it': (ben) => {
      ben.setTextCursorPosition('mine')
      ben.nestBlock()
    },
    'changes its caption': (ben) => ben.updateBlock('mine', { props: { caption: 'Seen' } } as never),
    'removes what is above': (ben) => ben.removeBlocks(['above']),
    'removes what is below': (ben) => ben.removeBlocks(['below']),
    'types above': (ben) => ben.insertBlocks([text('new')], 'above', 'before'),
  }
  for (const [name, act] of Object.entries(acts))
    for (const around of [image, text])
      it(`${name}, between ${around === image ? 'images' : 'lines'}: it stays selected`, () => {
        const [ada, ben] = start([text('first'), around('above'), image('mine'), around('below'), text('last')])
        act(ben.editor)
        send(ben, ada)
        expect(ids(ada)).toEqual(ids(ben))
        expect(ada.editor.prosemirrorState.selection).toBeInstanceOf(NodeSelection)
        expect(ada.editor.getTextCursorPosition().block.id).toBe('mine')
        // The next key is for this image and no other.
        ada.editor.prosemirrorView.dispatch(ada.editor.prosemirrorState.tr.deleteSelection())
        expect(JSON.stringify(ada.editor.document)).not.toContain('files.example/mine')
        if (around === image && !name.startsWith('removes'))
          for (const other of ['above', 'below'])
            expect(JSON.stringify(ada.editor.document)).toContain(`files.example/${other}`)
      })

  it('makes a line of it: the caret is in that line', () => {
    const [ada, ben] = start([text('first'), image('mine'), image('below')])
    ben.editor.updateBlock('mine', { type: 'paragraph', content: 'words' } as never)
    send(ben, ada)
    expect(ada.editor.prosemirrorState.selection).toBeInstanceOf(TextSelection)
    expect(ada.editor.getTextCursorPosition().block.id).toBe('mine')
  })

  it('removes it: no other image is selected instead, also not the last thing on the page', () => {
    for (const blocks of [
      [text('first'), image('above'), image('mine'), image('below'), text('last')],
      [text('first'), image('mine')],
    ]) {
      const [ada, ben] = start(blocks)
      ben.editor.removeBlocks(['mine'])
      send(ben, ada)
      expect(ids(ada)).toEqual(ids(ben))
      expect(ada.editor.prosemirrorState.selection).toBeInstanceOf(TextSelection)
    }
  })
})
