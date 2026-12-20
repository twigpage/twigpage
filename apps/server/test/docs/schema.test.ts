import { describeSchema } from '@twigpage/schema/editor'
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { blocksToState, checksum, markCommentUpdate, pmSchema, stateToBlocks } from '../../src/docs/ydoc.ts'

/** The server's schema keeps every block type and the comment mark through a round trip via Yjs. */
describe('docs schema', () => {
  it('describes a stable schema with the comment mark', () => {
    const description = JSON.parse(describeSchema(pmSchema()))
    expect(description.marks.comment).toMatchObject({ attrs: { orphan: false, threadId: '' }, excludes: '' })
    expect(describeSchema(pmSchema())).toBe(describeSchema(pmSchema()))
  })

  it('keeps every block type through Yjs unchanged', () => {
    const blocks = [
      { id: 'h', type: 'heading', props: { level: 2 }, content: 'Head' },
      {
        id: 'c',
        type: 'callout',
        props: { icon: '!' },
        content: [{ type: 'text', text: 'call', styles: { bold: true } }],
      },
      { id: 'm', type: 'mermaid', content: 'graph TD; A-->B' },
      { id: 'x', type: 'math', content: 'e=mc^2' },
      { id: 'k', type: 'codeBlock', props: { language: 'typescript' }, content: 'const a = 1' },
      { id: 'd', type: 'databaseView', props: { databaseId: 'db', viewId: 'v' } },
      { id: 'b', type: 'bookmark', props: { url: 'https://example.com', title: 'Example' } },
      { id: 't', type: 'tableOfContents' },
      { id: 'cp', type: 'childPages' },
      { id: 'u', type: 'unknown', props: { source: 's', kind: 'k', text: 't', data: '{}' } },
      {
        id: 'cl',
        type: 'checkListItem',
        props: { checked: true },
        content: 'done',
        children: [{ id: 'n', type: 'paragraph', content: 'nested' }],
      },
      {
        id: 'i',
        type: 'paragraph',
        content: [
          { type: 'pageMention', props: { pageId: 'p', blockId: '' } },
          { type: 'userMention', props: { userId: 'u' } },
          { type: 'dateMention', props: { date: '2030-01-31', end: '' } },
          { type: 'inlineMath', props: { source: 'x' } },
          { type: 'link', href: 'https://example.com', content: 'link' },
        ],
      },
      {
        id: 'cols',
        type: 'columnList',
        children: [
          { id: 'c1', type: 'column', children: [{ id: 'l', type: 'paragraph', content: 'left' }] },
          { id: 'c2', type: 'column', children: [{ id: 'r', type: 'paragraph', content: 'right' }] },
        ],
      },
    ]
    const first = stateToBlocks(blocksToState(blocks as never))
    expect(first.map((b) => b.id)).toEqual(blocks.map((b) => b.id))
    const again = stateToBlocks(blocksToState(first as never))
    expect(again).toEqual(first)
    expect(again.map(checksum)).toEqual(first.map(checksum))
  })

  it('stores comment marks in Yjs without changing checksums', () => {
    const state = blocksToState([{ id: 'a', type: 'paragraph', content: 'some words here' }] as never)
    const marked = markCommentUpdate(state, 'thread-1', 'a', { text: 'words', occurrence: 0 })!
    const doc = new Y.Doc()
    Y.applyUpdate(doc, state)
    Y.applyUpdate(doc, marked.update!)
    expect(doc.getXmlFragment('document').toString()).toContain('thread-1')
    const after = Y.encodeStateAsUpdate(doc)
    expect(checksum(stateToBlocks(after)[0]!)).toBe(checksum(stateToBlocks(state)[0]!))
  })

  it('refuses stored content the schema does not know instead of dropping it', () => {
    const doc = new Y.Doc()
    const fragment = doc.getXmlFragment('document')
    const group = new Y.XmlElement('blockGroup')
    const container = new Y.XmlElement('blockContainer')
    container.setAttribute('id', 'z')
    container.insert(0, [new Y.XmlElement('futureBlock')])
    group.insert(0, [container])
    fragment.insert(0, [group])
    expect(() => stateToBlocks(Y.encodeStateAsUpdate(doc))).toThrow(/does not know/)
  })
})
