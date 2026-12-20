import { createHash } from 'node:crypto'
import { normaliseLanguage } from '@twigpage/schema'
import type { BlockProps, ImportBlock, InlineContent, TableCell, TableContent } from '../common/blocks.ts'
import { text } from '../common/blocks.ts'
import { type ApiClient, ApiError } from './client.ts'
import { sourceUrl } from './ids.ts'
import { type ConvertContext, colorProps, convertHref, convertRichText, plainText } from './rich-text.ts'
import type { Block, FileObject, Icon, RichText } from './types.ts'

export interface LoadedBlock extends Block {
  children?: LoadedBlock[]
  /** Set on duplicates of synced blocks: the original could not be read, or it contains itself. */
  syncProblem?: 'unavailable' | 'loop'
}

/** Children of pages and blocks of these types belong to other pages. */
const OWN_PAGE = new Set(['child_page', 'child_database'])

/**
 * Reads the whole block tree of a page. Duplicates of synced blocks get the children of their original, so they become
 * copies; an original that contains itself (also through other synced blocks) is cut at the repetition.
 */
export class TreeLoader {
  readonly #originals = new Map<string, LoadedBlock[] | 'unavailable'>()
  readonly client: ApiClient
  constructor(client: ApiClient) {
    this.client = client
  }

  async load(pageId: string): Promise<LoadedBlock[]> {
    return this.#children(pageId, [])
  }

  async #children(parentId: string, stack: readonly string[]): Promise<LoadedBlock[]> {
    const out: LoadedBlock[] = []
    for await (const block of this.client.children(parentId)) {
      if (block.in_trash) continue
      out.push(await this.#expand(block, stack))
    }
    return out
  }

  async #expand(block: LoadedBlock, stack: readonly string[]): Promise<LoadedBlock> {
    if (block.type === 'synced_block') {
      const from = (block['synced_block'] as { synced_from: { block_id: string } | null }).synced_from
      const original = from?.block_id ?? block.id
      if (stack.includes(original)) return { ...block, syncProblem: 'loop' }
      if (!from)
        return { ...block, children: block.has_children ? await this.#children(block.id, [...stack, original]) : [] }
      const cached = this.#originals.get(original)
      if (cached === 'unavailable') return { ...block, syncProblem: 'unavailable' }
      if (cached) return { ...block, children: cached }
      try {
        const children = await this.#children(original, [...stack, original])
        this.#originals.set(original, children)
        return { ...block, children }
      } catch (error) {
        if (!(error instanceof ApiError) || ![400, 403, 404].includes(error.status)) throw error
        this.#originals.set(original, 'unavailable')
        return { ...block, syncProblem: 'unavailable' }
      }
    }
    if (block.type === 'meeting_notes' || block.type === 'transcription') {
      const value = block[block.type] as { children?: Record<string, string | undefined> }
      const children: LoadedBlock[] = []
      for (const key of ['summary_block_id', 'notes_block_id']) {
        const id = value.children?.[key]
        if (!id) continue
        try {
          children.push(...(await this.#children(id, stack)))
        } catch (error) {
          if (!(error instanceof ApiError) || ![400, 403, 404].includes(error.status)) throw error
        }
      }
      return { ...block, children }
    }
    if (block.has_children && !OWN_PAGE.has(block.type))
      return { ...block, children: await this.#children(block.id, stack) }
    return block
  }
}

const MAX_UNKNOWN_DATA = 20_000

/** Our block id for a source block. Copies of synced blocks get derived ids, so that ids stay unique and stable. */
const blockId = (id: string, copy: string | null): string =>
  copy ? createHash('sha256').update(`${copy}:${id}`).digest('hex').slice(0, 32) : id

interface Scope {
  context: ConvertContext
  /** Id of the synced duplicate this block is copied for, or null. */
  copy: string | null
  /** Inside a column: no further column lists. */
  inColumn: boolean
  refetch: (blockId: string) => Promise<Block>
}

export async function convertBlocks(
  blocks: readonly LoadedBlock[],
  context: ConvertContext,
  refetch: (blockId: string) => Promise<Block>,
): Promise<ImportBlock[]> {
  return convertList(blocks, { context, copy: null, inColumn: false, refetch })
}

async function convertList(blocks: readonly LoadedBlock[], scope: Scope): Promise<ImportBlock[]> {
  const out: ImportBlock[] = []
  for (const block of blocks) out.push(...(await convertBlock(block, scope)))
  return out
}

const value = <T>(block: Block): T => (block[block.type] ?? {}) as T

interface TextValue {
  rich_text?: RichText[]
  color?: string
  is_toggleable?: boolean
  checked?: boolean
  language?: string
  caption?: RichText[]
  icon?: Icon | null
  list_start_index?: number
  list_format?: string
}

async function convertBlock(block: LoadedBlock, scope: Scope): Promise<ImportBlock[]> {
  const { context } = scope
  const id = blockId(block.id, scope.copy)
  const v = value<TextValue>(block)
  const inline = async () => convertRichText(v.rich_text ?? [], context)
  const children = async (inner: Scope = scope) => convertList(block.children ?? [], inner)
  const withChildren = async (result: ImportBlock): Promise<ImportBlock[]> => {
    const kids = await children()
    return [kids.length ? { ...result, children: kids } : result]
  }
  const colors = colorProps(v.color)

  switch (block.type) {
    case 'paragraph':
      return withChildren({ id, type: 'paragraph', props: { ...colors }, content: await inline() })
    case 'heading_1':
    case 'heading_2':
    case 'heading_3':
    case 'heading_4': {
      const level = Number(block.type.slice(-1))
      const heading: ImportBlock = {
        id,
        type: 'heading',
        props: { ...colors, level, ...(v.is_toggleable ? { isToggleable: true } : {}) },
        content: await inline(),
      }
      if (v.is_toggleable) return withChildren(heading)
      return [heading, ...(await children())]
    }
    case 'bulleted_list_item':
      return withChildren({ id, type: 'bulletListItem', props: { ...colors }, content: await inline() })
    case 'numbered_list_item': {
      const props: BlockProps = { ...colors }
      if (typeof v.list_start_index === 'number' && v.list_start_index !== 1) props['start'] = v.list_start_index
      if (v.list_format && v.list_format !== 'numbers')
        context.problem('list_format', `A list numbered with ${v.list_format} uses plain numbers.`)
      return withChildren({ id, type: 'numberedListItem', props, content: await inline() })
    }
    case 'to_do':
      return withChildren({
        id,
        type: 'checkListItem',
        props: { ...colors, checked: v.checked === true },
        content: await inline(),
      })
    case 'toggle':
      return withChildren({ id, type: 'toggleListItem', props: { ...colors }, content: await inline() })
    case 'quote':
      return withChildren({ id, type: 'quote', props: { ...colors }, content: await inline() })
    case 'callout':
      return withChildren({
        id,
        type: 'callout',
        props: {
          icon: calloutIcon(v.icon ?? null, context),
          textColor: colors.textColor ?? 'default',
          backgroundColor: colors.backgroundColor ?? (colors.textColor ? 'default' : 'gray'),
        },
        content: await inline(),
      })
    case 'code':
      return [...(await code(id, v, context)), ...(await caption(v.caption, id, context))]
    case 'equation':
      return [{ id, type: 'math', content: value<{ expression: string }>(block).expression ?? '' }]
    case 'divider':
      return [{ id, type: 'divider' }]
    case 'table_of_contents':
      return [{ id, type: 'tableOfContents' }]
    case 'breadcrumb':
      context.problem('breadcrumb', 'A breadcrumb block was left out: every page shows its path above the title.')
      return []
    case 'table':
      return [{ id, type: 'table', content: await table(block, context) }]
    case 'column_list':
      return columns(block, id, scope)
    case 'column':
      // Only reached for a column outside a column list, which the source does not allow: keep the content.
      return children()
    case 'image':
    case 'video':
    case 'audio':
    case 'file':
    case 'pdf':
      return media(block, id, scope)
    case 'bookmark':
    case 'link_preview':
    case 'embed': {
      const bookmark = value<{ url?: string; caption?: RichText[] }>(block)
      if (block.type === 'embed')
        context.problem('embed', `An embedded page was turned into a link card: ${bookmark.url ?? ''}`)
      if (!bookmark.url) return unknown(block, id, context, 'The link of this block is not available.')
      return [
        {
          id,
          type: 'bookmark',
          props: { url: convertHref(bookmark.url, context), title: '', description: plainText(bookmark.caption) },
        },
      ]
    }
    case 'child_page':
    case 'child_database':
      return childPage(block, id, context)
    case 'link_to_page':
      return linkToPage(block, id, context)
    case 'synced_block':
      return synced(block, scope)
    case 'template': {
      context.problem('template_button', 'A template button became a toggle with its content.')
      return withChildren({ id, type: 'toggleListItem', content: await inline() })
    }
    case 'tab':
      return tabs(block, scope)
    case 'meeting_notes':
    case 'transcription': {
      const notes = value<{ title?: RichText[] }>(block)
      context.problem('meeting_notes', 'Meeting notes were imported with summary and notes, without the transcript.')
      const title = await convertRichText(notes.title ?? [], context)
      return [
        { id, type: 'heading', props: { level: 3 }, content: title.length ? title : [text('Meeting notes')] },
        ...(await children()),
      ]
    }
    default:
      // The placeholder keeps the block itself; its children are still content and follow it.
      return [...unknown(block, id, context), ...(await children())]
  }
}

function calloutIcon(icon: Icon | null, context: ConvertContext): string {
  if (!icon) return '💡'
  if (icon.type === 'emoji') return icon.emoji
  context.problem('callout_icon', `A callout icon of type "${icon.type}" was replaced by 💡.`)
  return '💡'
}

async function code(id: string, v: TextValue, context: ConvertContext): Promise<ImportBlock[]> {
  const source = plainText(v.rich_text)
  const language = (v.language ?? 'plain text').toLowerCase()
  if (language === 'mermaid') return [{ id, type: 'mermaid', content: source }]
  const normalised = normaliseLanguage(language === 'plain text' ? 'text' : language.replace(/^java\/c.*$/, 'java'))
  if (normalised === 'text' && !['plain text', 'text'].includes(language))
    context.problem('code_language', `Code in "${language}" has no highlighting here and is shown as plain text.`)
  return [{ id, type: 'codeBlock', props: { language: normalised }, content: source }]
}

/** Captions of blocks without a caption field are kept as a small paragraph below. */
async function caption(items: RichText[] | undefined, id: string, context: ConvertContext): Promise<ImportBlock[]> {
  if (!items?.length) return []
  const content = (await convertRichText(items, context)).map((item) =>
    item.type === 'text' ? { ...item, styles: { ...item.styles, italic: true as const } } : item,
  )
  return [{ id: `${id}-caption`.slice(0, 100), type: 'paragraph', content }]
}

async function table(block: LoadedBlock, context: ConvertContext): Promise<TableContent> {
  const t = value<{
    table_width: number
    has_column_header?: boolean
    has_row_header?: boolean
    merged_cells?: Merge[]
  }>(block)
  const rows: { cells: TableCell[] }[] = []
  for (const row of block.children ?? []) {
    if (row.type !== 'table_row') continue
    const cells = value<{ cells: RichText[][] }>(row).cells ?? []
    const converted: TableCell[] = []
    for (let i = 0; i < t.table_width; i++)
      converted.push({ type: 'tableCell', props: {}, content: await convertRichText(cells[i] ?? [], context) })
    rows.push({ cells: converted })
  }
  applyMerges(rows, t.merged_cells ?? [])
  return {
    type: 'tableContent',
    ...(t.has_column_header ? { headerRows: 1 } : {}),
    ...(t.has_row_header ? { headerCols: 1 } : {}),
    rows,
  }
}

interface Merge {
  row_index: number
  column_index: number
  row_span: number
  column_span: number
}

/** Merged cells span on their first cell; the cells they cover are removed, as in the editor's table model. */
function applyMerges(rows: { cells: TableCell[] }[], merges: readonly Merge[]): void {
  const covered = new Set<string>()
  for (const merge of merges) {
    const cell = rows[merge.row_index]?.cells[merge.column_index]
    if (!cell) continue
    if (merge.column_span > 1) cell.props.colspan = merge.column_span
    if (merge.row_span > 1) cell.props.rowspan = merge.row_span
    for (let r = merge.row_index; r < merge.row_index + merge.row_span; r++)
      for (let c = merge.column_index; c < merge.column_index + merge.column_span; c++)
        if (r !== merge.row_index || c !== merge.column_index) covered.add(`${r}:${c}`)
  }
  if (!covered.size) return
  rows.forEach((row, r) => {
    row.cells = row.cells.filter((_, c) => !covered.has(`${r}:${c}`))
  })
}

async function columns(block: LoadedBlock, id: string, scope: Scope): Promise<ImportBlock[]> {
  const inner: Scope = { ...scope, inColumn: true }
  const cols = (block.children ?? []).filter((child) => child.type === 'column')
  const converted: ImportBlock[] = []
  for (const col of cols) {
    const content = await convertList(col.children ?? [], inner)
    const ratio = value<{ width_ratio?: number }>(col).width_ratio
    converted.push({
      id: blockId(col.id, scope.copy),
      type: 'column',
      props: { width: typeof ratio === 'number' && ratio > 0 ? Math.round(ratio * 1000) / 1000 : 1 },
      children: content.length ? content : [{ type: 'paragraph', content: [] }],
    })
  }
  if (scope.inColumn || converted.length < 2) {
    if (scope.inColumn)
      scope.context.problem('nested_columns', 'Columns inside a column were placed one below the other.')
    return converted.flatMap((col) => col.children ?? [])
  }
  return [{ id, type: 'columnList', children: converted }]
}

const DIRECT_MEDIA = /\.(mp4|webm|mov|m4v|ogv|ogg|mp3|wav|oga|m4a|flac|aac)(\?|#|$)/i

const MEDIA = new Set(['image', 'video', 'audio', 'file', 'pdf'])

const mediaKind = (block: Block) => (block.type === 'pdf' ? 'file' : block.type)
const mediaName = (file: FileObject, kind: string, url: string) =>
  file.name || decodeURIComponent(new URL(url).pathname.split('/').pop() || kind)

/** A file stored in the source, as `ConvertContext.file` takes it. */
export interface HostedFile {
  blockId: string
  name: string
  url: string
  refresh: () => Promise<string | null>
}

function hostedFile(block: LoadedBlock, refetch: (blockId: string) => Promise<Block>): HostedFile | null {
  const file = value<FileObject>(block)
  if (!MEDIA.has(block.type) || file.type !== 'file') return null
  return {
    blockId: block.id,
    name: mediaName(file, mediaKind(block), file.file.url),
    url: file.file.url,
    refresh: async () => {
      const fresh = value<FileObject>(await refetch(block.id))
      return fresh.type === 'file' ? fresh.file.url : null
    },
  }
}

/**
 * Every file stored in the source among the loaded blocks, children included, so that they can be copied side by
 * side before the conversion, which then finds them done.
 */
export function hostedFiles(
  blocks: readonly LoadedBlock[],
  refetch: (blockId: string) => Promise<Block>,
): HostedFile[] {
  const found: HostedFile[] = []
  const walk = (list: readonly LoadedBlock[]) => {
    for (const block of list) {
      const file = hostedFile(block, refetch)
      if (file) found.push(file)
      if (block.children) walk(block.children)
    }
  }
  walk(blocks)
  return found
}

async function media(block: LoadedBlock, id: string, scope: Scope): Promise<ImportBlock[]> {
  const { context } = scope
  const file = value<FileObject>(block)
  const captionText = plainText(file.caption)
  const kind = mediaKind(block)
  const nameFrom = (url: string) => mediaName(file, kind, url)
  const hosted = hostedFile(block, scope.refetch)
  if (hosted) {
    const { name } = hosted
    const fileId = await context.file(block.id, name, hosted.url, hosted.refresh)
    if (!fileId) return unknown(block, id, context, `File "${name}" could not be copied.`, false)
    const props: BlockProps = { url: `tp-file:${fileId}`, name, caption: captionText }
    return [{ id, type: kind, props }]
  }
  if (file.type === 'external') {
    const url = file.external.url
    if ((kind === 'video' || kind === 'audio') && !DIRECT_MEDIA.test(url)) {
      context.problem('video_as_link', `A ${kind} from another site became a link card: ${url}`)
      return [{ id, type: 'bookmark', props: { url, title: '', description: captionText } }]
    }
    context.problem('external_file', `A ${kind} stays a link to another site: ${url}`)
    let name = ''
    try {
      name = nameFrom(url)
    } catch {
      name = url
    }
    return [{ id, type: kind, props: { url, name, caption: captionText } }]
  }
  return unknown(block, id, context, `A ${kind} of type "${(file as { type: string }).type}" is not available.`)
}

async function childPage(block: LoadedBlock, id: string, context: ConvertContext): Promise<ImportBlock[]> {
  const title = value<{ title?: string }>(block).title || 'Untitled'
  if (block.type === 'child_database') {
    const database = context.database(block.id)
    if (database?.inline) return [{ id, type: 'databaseView', props: { databaseId: database.databaseId, viewId: '' } }]
    if (!database && !context.page(block.id)) {
      context.problem(
        'linked_database',
        `"${title}": a linked view of a database, or a database that is not shared with the import. The API does not provide such views.`,
      )
      return unknown(block, id, context, `Database view "${title}" (not available through the API)`, false)
    }
  }
  return mentionParagraph(block.id, title, id, context)
}

function mentionParagraph(sourceId: string, title: string, id: string, context: ConvertContext): ImportBlock[] {
  const local = context.page(sourceId)
  const content: InlineContent[] = local
    ? [{ type: 'pageMention', props: { pageId: local, blockId: '' } }]
    : [{ type: 'link', href: convertHref(sourceUrl(sourceId), context), content: [text(title)] }]
  return [{ id, type: 'paragraph', content }]
}

function linkToPage(block: LoadedBlock, id: string, context: ConvertContext): ImportBlock[] {
  const link = value<{ type: string; page_id?: string; database_id?: string; data_source_id?: string }>(block)
  const target = link.page_id ?? link.database_id ?? link.data_source_id
  if (!target) return unknown(block, id, context)
  return mentionParagraph(target, 'Linked page', id, context)
}

async function synced(block: LoadedBlock, scope: Scope): Promise<ImportBlock[]> {
  const from = value<{ synced_from: { block_id: string } | null }>(block).synced_from
  const { context } = scope
  if (block.syncProblem === 'loop') {
    context.problem('synced_block_loop', 'A synced block contains itself; the repetition was cut.')
    return unknown(block, blockId(block.id, scope.copy), context, 'Synced block that contains itself', false)
  }
  if (block.syncProblem === 'unavailable') {
    context.problem('synced_block_unavailable', 'The original of a synced block is not shared with the import.')
    return unknown(block, blockId(block.id, scope.copy), context, 'Synced block whose original is not available', false)
  }
  if (!from) return convertList(block.children ?? [], scope)
  // A copy: every block gets an id derived from this duplicate, so that ids stay unique on the page.
  context.problem('synced_block_copy', `A synced block became a copy of its original (${from.block_id}).`)
  return convertList(block.children ?? [], { ...scope, copy: blockId(block.id, scope.copy) })
}

async function tabs(block: LoadedBlock, scope: Scope): Promise<ImportBlock[]> {
  scope.context.problem('tabs', 'Tabs were placed one below the other, each with its label as a heading.')
  const out: ImportBlock[] = []
  for (const tab of block.children ?? []) {
    const label = await convertRichText(value<TextValue>(tab).rich_text ?? [], scope.context)
    out.push({ id: blockId(tab.id, scope.copy), type: 'heading', props: { level: 3 }, content: label })
    out.push(...(await convertList(tab.children ?? [], scope)))
  }
  return out
}

function unknown(
  block: LoadedBlock,
  id: string,
  context: ConvertContext,
  description?: string,
  report = true,
): ImportBlock[] {
  const kind =
    block.type === 'unsupported'
      ? String((block['unsupported'] as { block_type?: string } | undefined)?.block_type ?? 'unsupported')
      : block.type
  if (report) context.problem('unsupported_block', `Block of type "${kind}" was kept as a placeholder.`)
  const { children: _children, syncProblem: _sync, ...rest } = block
  let data = JSON.stringify(rest)
  if (data.length > MAX_UNKNOWN_DATA)
    data = JSON.stringify({
      id: block.id,
      type: block.type,
      truncated: true,
      excerpt: data.slice(0, MAX_UNKNOWN_DATA / 2),
    })
  return [
    {
      id,
      type: 'unknown',
      props: { source: 'notion', kind, text: description ?? `Unsupported content: ${kind}`, data },
    },
  ]
}
