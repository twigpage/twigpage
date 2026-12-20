import { BlockNoteEditor } from '@blocknote/core'
import { describeSchema, EDITOR_SCHEMA_OPTIONS } from '@twigpage/schema/editor'
import { describe, expect, it } from 'vitest'
// The server's own schema, built exactly the way live editing builds it.
import { pmSchema as serverSchema } from '../../../server/src/docs/ydoc.ts'
import { browserSchema, commentMarkExtension } from './schema.ts'

/**
 * The browser renders our own types with React, the server with plain DOM. Both must still build exactly the same
 * ProseMirror schema: a node or attribute only one side knows would be dropped from the shared Yjs document.
 */
function browserEditor() {
  return BlockNoteEditor.create({
    ...EDITOR_SCHEMA_OPTIONS,
    schema: browserSchema,
    extensions: [commentMarkExtension],
  })
}

describe('editor schema', () => {
  it('builds the same ProseMirror structure as the server', () => {
    const server = JSON.parse(describeSchema(serverSchema()))
    const browser = JSON.parse(describeSchema(browserEditor().pmSchema))
    expect(browser).toEqual(server)
  })

  it('knows the comment mark with its thread id', () => {
    const marks = JSON.parse(describeSchema(browserEditor().pmSchema)).marks
    expect(marks.comment.attrs).toEqual({ orphan: false, threadId: '' })
  })

  it('has every own block and inline type', () => {
    const nodes = Object.keys(browserEditor().pmSchema.nodes)
    for (const type of [
      'callout',
      'mermaid',
      'math',
      'columnList',
      'column',
      'databaseView',
      'bookmark',
      'tableOfContents',
      'childPages',
      'unknown',
      'pageMention',
      'userMention',
      'dateMention',
      'inlineMath',
    ])
      expect(nodes).toContain(type)
  })
})
