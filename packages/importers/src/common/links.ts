import { pageRef } from '@twigpage/schema'
import type { ImportBlock, InlineContent } from './blocks.ts'

export type LinkResolver = (href: string) => { pageId: string; blockId: string | null } | null

/** Rewrites links (inline links and link cards) that the resolver knows. Changes the blocks in place. */
export function rewriteLinks(blocks: ImportBlock[], resolve: LinkResolver): boolean {
  let changed = false
  const inline = (items: InlineContent[]) => {
    for (const item of items) {
      if (item.type !== 'link') continue
      const target = resolve(item.href)
      if (!target) continue
      item.href = pageRef(target.pageId, target.blockId)
      changed = true
    }
  }
  const visit = (list: ImportBlock[]) => {
    for (const block of list) {
      const content = block.content
      if (Array.isArray(content)) inline(content)
      else if (content && typeof content === 'object')
        for (const row of content.rows) for (const cell of row.cells) inline(cell.content)
      if (block.type === 'bookmark' && typeof block.props?.['url'] === 'string') {
        const target = resolve(block.props['url'])
        if (target) {
          block.props['url'] = pageRef(target.pageId, target.blockId)
          changed = true
        }
      }
      if (block.children) visit(block.children)
    }
  }
  visit(blocks)
  return changed
}
