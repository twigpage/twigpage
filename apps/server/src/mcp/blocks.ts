import type { PageContent } from '@twigpage/schema/api'
import type { TwigpageBlock } from '@twigpage/schema/editor'
import type { Session } from './api.ts'

/** The plain text of blocks, which is what a comment quotes: without Markdown signs, mentions and formulas. */

export async function readBlocks(session: Session, pageId: string): Promise<TwigpageBlock[]> {
  const content = await session.call<PageContent>('GET', `/pages/${pageId}/content`, { query: { format: 'json' } })
  return (content.json ?? []) as TwigpageBlock[]
}

export function findBlock(blocks: readonly TwigpageBlock[], id: string): TwigpageBlock | null {
  for (const block of blocks) {
    const found = block.id === id ? block : findBlock(block.children, id)
    if (found) return found
  }
  return null
}

interface Inline {
  text?: string
  content?: unknown
}
const inlineText = (content: unknown): string =>
  Array.isArray(content) ? content.map((item: Inline) => item.text ?? inlineText(item.content)).join('') : ''

/** The text of the block itself, without the blocks below it. Cells of a table are separated by ` | `. */
export function blockText(block: TwigpageBlock): string {
  const content = block.content as unknown
  if (Array.isArray(content)) return inlineText(content)
  const rows = (content as { rows?: { cells: unknown[] }[] } | undefined)?.rows ?? []
  return rows
    .map(({ cells }) => cells.map((cell) => inlineText(Array.isArray(cell) ? cell : (cell as Inline).content)))
    .map((cells) => cells.join(' | '))
    .join('\n')
}

export const isTable = (block: TwigpageBlock): boolean => block.type === 'table'

const squash = (text: string) => text.replaceAll(/\s+/g, '')
/** Line breaks and spaces do not count: a quote has none for a line break. */
export const hasText = (block: TwigpageBlock, quote: string): boolean =>
  squash(blockText(block)).includes(squash(quote))

/**
 * Lines for the answer of a tool that stored Markdown: what of `texts` a page cannot hold, and links in them and in
 * `inline` texts that lead nowhere. Whether a page is missing or hidden from the caller must not show.
 */
export async function notTakenOver(
  { ctx, actor }: Session,
  texts: readonly string[],
  inline: readonly string[] = [],
): Promise<string[]> {
  const { notes, deadLinks } = await ctx.docs.markdownNotes(actor, texts, inline)
  return [
    ...(notes.length
      ? ['', 'Not everything in your Markdown could be taken over:', ...notes.map((note) => `- ${note}`)]
      : []),
    ...(deadLinks.length
      ? [
          '',
          `These page links lead nowhere, because the page does not exist or you cannot open it: ${deadLinks.map((id) => `page:${id}`).join(', ')}. They were stored as written; correct the ids if they are wrong.`,
        ]
      : []),
  ]
}

export const shorten = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text)
