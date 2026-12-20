import { pageRef } from '@twigpage/schema'
import type { InlineContent, StyledText, TextStyles } from '../common/blocks.ts'
import { parseAddress, sourceUrl } from './ids.ts'
import type { Annotations, RichText, UserRef } from './types.ts'

/** What converting content needs from the run. Bound to the page that is being converted. */
export interface ConvertContext {
  /** Local page of a source page or database id, null if it is not (yet) imported. */
  page(sourceId: string): string | null
  /** Local database for an inline view of a source database. */
  database(sourceDatabaseId: string): { databaseId: string; inline: boolean } | null
  user(user: UserRef): Promise<{ id: string | null; name: string }>
  /** Stores a file of the source and returns the local file id, or null after reporting why not. */
  file(sourceId: string, name: string, url: string, refresh: () => Promise<string | null>): Promise<string | null>
  problem(kind: string, text: string): void
  /** The page holds links to source pages that are not imported yet; the last pass looks at it again. */
  unresolved(): void
}

const COLORS = new Set(['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'])

/** Source colours (`red`, `red_background`) as text and background colour of the editor. */
export function colorProps(color: string | undefined): { textColor?: string; backgroundColor?: string } {
  if (!color || color === 'default') return {}
  if (color.endsWith('_background')) {
    const base = color.slice(0, -'_background'.length)
    return COLORS.has(base) ? { backgroundColor: base } : {}
  }
  return COLORS.has(color) ? { textColor: color } : {}
}

function styles(annotations: Annotations | undefined): TextStyles {
  if (!annotations) return {}
  const out: TextStyles = {}
  if (annotations.bold) out.bold = true
  if (annotations.italic) out.italic = true
  if (annotations.underline) out.underline = true
  if (annotations.strikethrough) out.strike = true
  if (annotations.code) out.code = true
  Object.assign(out, colorProps(annotations.color))
  return out
}

/** A link target: pages of the import become `tp-page:` links, everything else stays as it is. */
export function convertHref(href: string, context: ConvertContext): string {
  const address = parseAddress(href)
  if (!address) return href
  const local = context.page(address.id)
  if (local) return pageRef(local, address.blockId)
  context.unresolved()
  return href
}

export async function convertRichText(items: readonly RichText[], context: ConvertContext): Promise<InlineContent[]> {
  const out: InlineContent[] = []
  for (const item of items) out.push(...(await convertOne(item, context)))
  return merge(out)
}

async function convertOne(item: RichText, context: ConvertContext): Promise<InlineContent[]> {
  const style = styles(item.annotations)
  const plain = (value: string): StyledText => ({ type: 'text', text: value, styles: style })
  const linked = (href: string, value: string): InlineContent[] => [
    { type: 'link', href: convertHref(href, context), content: [plain(value)] },
  ]
  if (item.type === 'text' && item.text) {
    const link = item.text.link?.url
    return link ? linked(link, item.text.content) : [plain(item.text.content)]
  }
  if (item.type === 'equation' && item.equation)
    return [{ type: 'inlineMath', props: { source: item.equation.expression } }]
  if (item.type === 'mention' && item.mention) return convertMention(item, context, plain, linked)
  context.problem('unsupported_text', `Text of type "${item.type}" was kept as plain text.`)
  return item.plain_text ? [plain(item.plain_text)] : []
}

async function convertMention(
  item: RichText,
  context: ConvertContext,
  plain: (value: string) => StyledText,
  linked: (href: string, value: string) => InlineContent[],
): Promise<InlineContent[]> {
  const mention = item.mention!
  switch (mention.type) {
    case 'user': {
      if (!mention.user) break
      const user = await context.user(mention.user)
      if (user.id) return [{ type: 'userMention', props: { userId: user.id } }]
      return [plain(`@${user.name}`)]
    }
    case 'page':
    case 'database':
    case 'data_source': {
      const id = (mention.page ?? mention.database ?? mention.data_source)?.id
      if (!id) break
      const local = context.page(id)
      if (local) return [{ type: 'pageMention', props: { pageId: local, blockId: '' } }]
      context.unresolved()
      return linked(item.href ?? sourceUrl(id), item.plain_text || 'Untitled')
    }
    case 'date':
      if (!mention.date) break
      return [{ type: 'dateMention', props: { date: mention.date.start, end: mention.date.end ?? '' } }]
    case 'link_preview':
      if (mention.link_preview) return linked(mention.link_preview.url, item.plain_text || mention.link_preview.url)
      break
    case 'link_mention':
      if (mention.link_mention)
        return linked(
          mention.link_mention.href,
          mention.link_mention.title || item.plain_text || mention.link_mention.href,
        )
      break
    case 'template_mention':
      context.problem('template_mention', `Template placeholder "${item.plain_text}" was kept as text.`)
      return [plain(item.plain_text)]
    case 'custom_emoji':
      return [plain(item.plain_text || `:${mention.custom_emoji?.name ?? 'emoji'}:`)]
  }
  context.problem('unsupported_mention', `Mention of type "${mention.type}" was kept as text.`)
  return item.plain_text ? [plain(item.plain_text)] : []
}

const sameStyles = (a: TextStyles, b: TextStyles): boolean => JSON.stringify(a) === JSON.stringify(b)

/** Joins neighbours with equal styles, as the editor would. */
function merge(items: InlineContent[]): InlineContent[] {
  const out: InlineContent[] = []
  for (const item of items) {
    const last = out.at(-1)
    if (item.type === 'text' && item.text === '') continue
    if (last?.type === 'text' && item.type === 'text' && sameStyles(last.styles, item.styles)) {
      last.text += item.text
    } else if (last?.type === 'link' && item.type === 'link' && last.href === item.href) {
      last.content.push(...item.content)
    } else {
      out.push(item)
    }
  }
  return out
}

export const plainText = (items: readonly RichText[] | undefined): string =>
  (items ?? []).map((item) => item.plain_text).join('')
