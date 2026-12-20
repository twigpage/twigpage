import { randomUUID } from 'node:crypto'
import type { TwigpagePartialBlock } from '@twigpage/schema/editor'
import { markdownToBlocks } from '@twigpage/schema/markdown'

/** Markdown is read here only up to this length: it takes the time of all other requests. */
const MAX_PARSED = 100_000

/** Gives every block an id and a list of children, as the stored document has them. */
function withIds(blocks: readonly unknown[]): TwigpagePartialBlock[] {
  return blocks.map((value) => {
    // Anything that is no block is refused by the documents module, with a message that says where it is.
    if (typeof value !== 'object' || value === null) return value as TwigpagePartialBlock
    const block = value as { id?: unknown; children?: unknown }
    return {
      ...block,
      id: block.id ?? randomUUID(),
      ...(block.children === undefined || Array.isArray(block.children)
        ? { children: withIds(block.children ?? []) }
        : {}),
    } as TwigpagePartialBlock
  })
}

export const mentionsPeople = (markdown: string): boolean => markdown.includes('(user:')

/**
 * The content of a new page for `docs.create`. Content that mentions people becomes blocks with ids, so that the
 * caller can tell these mentions from later ones. Longer Markdown stays as it is.
 */
export function initialContent(input: { blocks?: unknown[] | undefined; markdown?: string | undefined }): {
  blocks?: TwigpagePartialBlock[]
  markdown?: string
} {
  const { blocks, markdown } = input
  if (blocks) return { blocks: withIds(blocks), ...(markdown !== undefined ? { markdown } : {}) }
  if (markdown === undefined) return {}
  if (markdown.length > MAX_PARSED || !mentionsPeople(markdown)) return { markdown }
  let failed = false
  const parsed = markdownToBlocks(markdown, {
    onError: () => {
      failed = true
    },
  })
  // The documents module meets the same failure and reports it.
  return failed ? { markdown } : { blocks: withIds(parsed) }
}
