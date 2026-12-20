import { BlockNoteEditor, docToBlocks } from '@blocknote/core'
import type { QueryClient } from '@tanstack/react-query'
import { DOC_FRAGMENT, EDITOR_SCHEMA_OPTIONS, type TwigpageBlock } from '@twigpage/schema/editor'
import { yXmlFragmentToProseMirrorRootNode } from 'y-prosemirror'
import type * as Y from 'yjs'
import { pageMarkdown } from './menus/actions/copyMarkdown.ts'
import { browserSchema, commentMarkExtension } from './schema.ts'

/** The text of a document that no editor shows any more, like "Copy as Markdown" of an open page. */
export function documentMarkdown(doc: Y.Doc, client: QueryClient): string {
  // Only for its schema; it is never shown.
  const { pmSchema } = BlockNoteEditor.create({
    ...EDITOR_SCHEMA_OPTIONS,
    schema: browserSchema,
    extensions: [commentMarkExtension],
  })
  const root = yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment(DOC_FRAGMENT), pmSchema)
  return pageMarkdown(docToBlocks(root) as TwigpageBlock[], client)
}
