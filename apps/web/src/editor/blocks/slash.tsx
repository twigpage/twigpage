import { insertOrUpdateBlockForSlashMenu, type PartialBlock } from '@blocknote/core'
import { SourceBlockWithPreviewExtension } from '@blocknote/core/extensions'
import type { DefaultReactSuggestionItem } from '@blocknote/react'
import type { TFunction } from 'i18next'
import {
  Bookmark,
  Columns2,
  Columns3,
  Database,
  FolderTree,
  ListTree,
  Radical,
  Sigma,
  Sparkles,
  Workflow,
} from 'lucide-react'
import type { JSX } from 'react'
import type { BrowserEditor } from '../schema.ts'

type Block = PartialBlock<
  BrowserEditor['schema']['blockSchema'],
  BrowserEditor['schema']['inlineContentSchema'],
  BrowserEditor['schema']['styleSchema']
>

interface ItemSpec {
  key: string
  icon: JSX.Element
  /** Search words in both languages, so either finds the item whatever the interface language is. */
  aliases: string[]
  group: 'basic' | 'advanced' | 'layout'
  run: (editor: BrowserEditor) => void
}

const insert = (block: Block) => (editor: BrowserEditor) => {
  insertOrUpdateBlockForSlashMenu(editor, block)
}

/** A block edited in a source popup (diagram, formula): the popup opens at once, so typing goes into the source. */
const insertWithSource = (block: Block) => (editor: BrowserEditor) => {
  const inserted = insertOrUpdateBlockForSlashMenu(editor, block)
  editor
    .getExtension(SourceBlockWithPreviewExtension)
    ?.store.setState((state) => ({ ...state, popupOpen: inserted.id }))
  editor.setTextCursorPosition(inserted.id, 'end')
  editor.focus()
}

/** A row of empty columns; the cursor goes into the first, so typing can start at once. */
const columns = (count: number) => (editor: BrowserEditor) => {
  const row = insertOrUpdateBlockForSlashMenu(editor, {
    type: 'columnList',
    children: Array.from({ length: count }, () => ({
      type: 'column',
      props: { width: 1 },
      children: [{ type: 'paragraph' }],
    })),
  } as Block)
  const first = row.children[0]?.children[0]
  if (first) editor.setTextCursorPosition(first.id, 'start')
}

const ITEMS: ItemSpec[] = [
  {
    key: 'callout',
    icon: <Sparkles size={18} />,
    aliases: ['callout', 'hinweis', 'info', 'note', 'notiz', 'tip', 'tipp', 'warning', 'warnung', 'box', 'kasten'],
    group: 'basic',
    run: insert({ type: 'callout' }),
  },
  {
    key: 'columns2',
    icon: <Columns2 size={18} />,
    aliases: ['columns', 'spalten', 'two', 'zwei', 'layout', 'side by side', 'nebeneinander'],
    group: 'layout',
    run: columns(2),
  },
  {
    key: 'columns3',
    icon: <Columns3 size={18} />,
    aliases: ['columns', 'spalten', 'three', 'drei', 'layout', 'side by side', 'nebeneinander'],
    group: 'layout',
    run: columns(3),
  },
  {
    key: 'toc',
    icon: <ListTree size={18} />,
    aliases: ['toc', 'table of contents', 'contents', 'inhaltsverzeichnis', 'inhalt', 'outline', 'gliederung'],
    group: 'layout',
    run: insert({ type: 'tableOfContents' }),
  },
  {
    key: 'childPages',
    icon: <FolderTree size={18} />,
    aliases: ['child pages', 'subpages', 'unterseiten', 'children', 'kinder', 'pages', 'seiten', 'list', 'liste'],
    group: 'layout',
    run: insert({ type: 'childPages' }),
  },
  {
    key: 'mermaid',
    icon: <Workflow size={18} />,
    aliases: ['mermaid', 'diagram', 'diagramm', 'chart', 'flowchart', 'flussdiagramm', 'sequence', 'sequenz', 'graph'],
    group: 'advanced',
    run: insertWithSource({ type: 'mermaid' }),
  },
  {
    key: 'math',
    icon: <Sigma size={18} />,
    aliases: ['math', 'mathe', 'formula', 'formel', 'equation', 'gleichung', 'latex', 'katex', 'tex'],
    group: 'advanced',
    run: insertWithSource({ type: 'math' }),
  },
  {
    key: 'inlineMath',
    icon: <Radical size={18} />,
    aliases: ['inline math', 'formula', 'formel', 'latex', 'katex', 'tex', 'math', 'mathe', 'im text'],
    group: 'advanced',
    run: (editor) => editor.insertInlineContent([{ type: 'inlineMath', props: { source: '' } }]),
  },
  {
    key: 'bookmark',
    icon: <Bookmark size={18} />,
    aliases: ['bookmark', 'lesezeichen', 'link', 'url', 'web', 'card', 'karte', 'embed'],
    group: 'advanced',
    run: insert({ type: 'bookmark' }),
  },
  {
    key: 'database',
    icon: <Database size={18} />,
    aliases: ['database', 'datenbank', 'table', 'tabelle', 'view', 'ansicht', 'board', 'liste', 'list'],
    group: 'advanced',
    run: insert({ type: 'databaseView' }),
  },
]

/** BlockNote's own group names, so our items join its groups instead of forming look-alike ones. */
function groupName(editor: BrowserEditor, t: TFunction, group: ItemSpec['group']): string {
  const menu = editor.dictionary.slash_menu
  if (group === 'basic') return menu.quote.group
  if (group === 'advanced') return menu.code_block.group
  return t('editor.blocks.slash.groupLayout')
}

export function slashItemsFor(editor: BrowserEditor, t: TFunction): DefaultReactSuggestionItem[] {
  return ITEMS.map((item) => ({
    title: t(`editor.blocks.slash.${item.key}.title`),
    subtext: t(`editor.blocks.slash.${item.key}.hint`),
    aliases: item.aliases,
    group: groupName(editor, t, item.group),
    icon: item.icon,
    onItemClick: () => item.run(editor),
  }))
}
