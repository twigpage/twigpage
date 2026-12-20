import type { TwigpageBlock, TwigpagePartialBlock } from '../editor/specs.ts'
import { readDocument } from './block-in.ts'
import { createContext, writeBlock, writeBlocks } from './block-out.ts'
import { type MdBlock, makeBlock, plainContent } from './model.ts'
import { type TextOptions, textOf } from './text.ts'

export type { TextOptions } from './text.ts'

/** Names for things a document only refers to by id. Missing entries are written as the id. */
export interface MarkdownNames {
  page?: (pageId: string) => { title: string; url: string } | undefined
  user?: (userId: string) => string | undefined
  file?: (fileId: string) => { name: string; url: string } | undefined
  database?: (databaseId: string) => { title: string; url: string } | undefined
}
export interface MarkdownOptions {
  names?: MarkdownNames
  /** Writes `<!-- block <id> <checksum> -->` before every block. */
  annotate?: (block: TwigpageBlock) => string
}

/*
 * The block types are a wide generated union; inside the converter blocks are plain objects (`MdBlock`). These casts
 * are the only place where the two meet.
 */
const loose = (blocks: readonly TwigpageBlock[]): readonly MdBlock[] => blocks as unknown as readonly MdBlock[]

export function blocksToMarkdown(blocks: readonly TwigpageBlock[], options?: MarkdownOptions): string {
  const lines = writeBlocks(loose(blocks), createContext(options))
  return lines.length ? `${lines.join('\n')}\n` : ''
}
/** One block without its children, for agents that read block by block. */
export function blockToMarkdown(block: TwigpageBlock, options?: MarkdownOptions): string {
  const ctx = createContext(options)
  const md = block as unknown as MdBlock
  const start = md.props?.['start']
  const lines = writeBlock(md, typeof start === 'number' ? start : 1, ctx, false)
  return `${[...(options?.annotate ? [options.annotate(block)] : []), ...lines].join('\n')}\n`
}
export interface ReadOptions {
  /**
   * Called when the reader failed and the text was kept without markup (see `markdownToBlocks`). That should never
   * happen; callers log it, because the result looks like a page whose formatting was lost.
   */
  onError?: (error: unknown) => void
  /**
   * Called with a sentence for everything that could not be taken over, such as an unknown attribute, for the person
   * or agent who wrote the Markdown. The same sentence comes once, and after a number of them the rest is left out.
   */
  onWarning?: (message: string) => void
}

/** Never throws: Markdown has no invalid input, and anything the parser cannot handle stays as text. */
export function markdownToBlocks(markdown: string, options?: ReadOptions): TwigpagePartialBlock[] {
  let blocks: MdBlock[]
  try {
    blocks = readDocument(markdown, options?.onWarning)
  } catch (error) {
    options?.onError?.(error)
    // Last resort for inputs that exhaust the parser: keep the text, lose the markup.
    blocks = markdown
      .split(/\n\s*\n/)
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => makeBlock('paragraph', {}, plainContent(part)))
  }
  return blocks as unknown as TwigpagePartialBlock[]
}
/** Text for search: everything a person can read, without markup. */
export function blocksToText(blocks: readonly TwigpageBlock[], options?: TextOptions): string {
  return textOf(loose(blocks), options)
}
