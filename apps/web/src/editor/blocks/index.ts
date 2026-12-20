import './shared/shared.css'
import { createCodeBlockSpec, defaultBlockSpecs } from '@blocknote/core'
import type { DefaultReactSuggestionItem } from '@blocknote/react'
import { notifications } from '@mantine/notifications'
import {
  CODE_LANGUAGES,
  DOC_FRAGMENT,
  ownBlockSpecs,
  ownInlineSpecs,
  type SchemaOverrides,
} from '@twigpage/schema/editor'
import type { TFunction } from 'i18next'
import { depthLimitExtension } from '../collab/depthLimit.ts'
import { isLeft } from '../collab/pool.ts'
import { withShellRendering } from '../performance/shellSpec.ts'
import type { BrowserEditor } from '../schema.ts'
import type { EditorPart } from '../setup.ts'
import { Bookmark } from './bookmark/Bookmark.tsx'
import { calloutShell } from './callout/calloutShell.tsx'
import { checkListItem } from './check/checkbox.ts'
import { ChildPages } from './childPages/ChildPages.tsx'
import { codeShell } from './code/codeShell.tsx'
import { codeColoursExtension } from './code/highlightPlugin.ts'
import { ColumnFrame, ColumnListFrame } from './columns/Columns.tsx'
import { dropBesideExtension, dropCursorOptions } from './columns/dropBeside.ts'
import { DatabaseView } from './databaseView/DatabaseView.tsx'
import { addressOf } from './files/address.ts'
import { AudioWithUpload, FileWithUpload, ImageWithUpload, VideoWithUpload } from './files/FileBlocks.tsx'
import { createUploader } from './files/uploads.ts'
import { InlineMath } from './math/InlineMath.tsx'
import { MathBlock } from './math/Math.tsx'
import { MermaidBlock } from './mermaid/Mermaid.tsx'
import { withReactInlineRendering, withReactRendering } from './react-spec.ts'
import { slashItemsFor } from './slash.tsx'
import { table } from './table/table.ts'
import { TableOfContents } from './toc/TableOfContents.tsx'
import { Unknown } from './unknown/Unknown.tsx'

/** The code block as the shared schema builds it, so the React version has the same structure and keyboard rules. */
const sharedCodeBlock = createCodeBlockSpec({ defaultLanguage: 'text', supportedLanguages: CODE_LANGUAGES })

/**
 * BlockNote's own code and file blocks also get our rendering (language picker, upload progress, PDF preview).
 * `createTwigpageSchema` spreads these after its defaults; the schema test checks the structure stays the same.
 */
const builtInOverrides = {
  checkListItem,
  table,
  codeBlock: withShellRendering(sharedCodeBlock, codeShell),
  image: withReactRendering(defaultBlockSpecs.image, { render: ImageWithUpload }),
  video: withReactRendering(defaultBlockSpecs.video, { render: VideoWithUpload }),
  audio: withReactRendering(defaultBlockSpecs.audio, { render: AudioWithUpload }),
  file: withReactRendering(defaultBlockSpecs.file, { render: FileWithUpload }),
}

/** Rendering of our own block types: React, and plain DOM with small React parts for text in a box. */
export const blockOverrides: NonNullable<SchemaOverrides['blocks']> = {
  callout: withShellRendering(ownBlockSpecs.callout, calloutShell),
  mermaid: withReactRendering(ownBlockSpecs.mermaid, { render: MermaidBlock }),
  math: withReactRendering(ownBlockSpecs.math, { render: MathBlock }),
  columnList: withReactRendering(ownBlockSpecs.columnList, { renderFrame: ColumnListFrame }),
  column: withReactRendering(ownBlockSpecs.column, { renderFrame: ColumnFrame }),
  databaseView: withReactRendering(ownBlockSpecs.databaseView, { render: DatabaseView }),
  bookmark: withReactRendering(ownBlockSpecs.bookmark, { render: Bookmark }),
  tableOfContents: withReactRendering(ownBlockSpecs.tableOfContents, { render: TableOfContents }),
  childPages: withReactRendering(ownBlockSpecs.childPages, { render: ChildPages }),
  unknown: withReactRendering(ownBlockSpecs.unknown, { render: Unknown }),
  ...(builtInOverrides as Record<string, unknown>),
}

/** React rendering of inline types that belong to blocks (inline math). */
export const inlineBlockOverrides: NonNullable<SchemaOverrides['inline']> = {
  inlineMath: withReactInlineRendering(ownInlineSpecs.inlineMath, InlineMath),
}

/** Colours are added as an editor extension in `blocksPart`, so the code block needs no extra options. */
export const codeBlockOptions: SchemaOverrides['codeBlock'] = undefined

export const resolveFileUrl = (url: string): Promise<string> => Promise.resolve(addressOf(url))

/** Upload, file URLs and block extensions. */
export const blocksPart: EditorPart = {
  name: 'blocks',
  extensions: () => [codeColoursExtension, dropBesideExtension(), depthLimitExtension],
  options: (setup) => ({
    uploadFile: createUploader(setup.pageId, setup.maxUploadBytes, {
      fragment: setup.doc.getXmlFragment(DOC_FRAGMENT),
      onFailed: (name) => {
        if (isLeft(setup.pageId))
          notifications.show({ color: 'red', message: setup.t('editor.blocks.files.failedElsewhere', { name }) })
      },
    }),
    resolveFileUrl,
    dropCursor: dropCursorOptions(),
  }),
}

/**
 * Slash menu items for our own block types, with titles in the current language and search aliases in English and
 * German. The menus put them into the slash menu next to BlockNote's own items.
 */
export function blockSlashItems(editor: BrowserEditor, t: TFunction): DefaultReactSuggestionItem[] {
  return slashItemsFor(editor, t)
}
