import { type InlineItem, inlineOf, type MdBlock, plainOf, stringProp, tableOf } from './model.ts'

export interface TextOptions {
  /** Text for a link to a page, which has no text of its own: its title may change, and not everybody may see it. */
  pageLink?: (pageId: string) => string
}

function inlineText(items: InlineItem[], options: TextOptions): string {
  let text = ''
  for (const item of items) {
    if (item.type === 'text') text += item.text
    else if (item.type === 'pageMention') text += options.pageLink?.(item.props['pageId'] ?? '') ?? ''
    else if (item.type === 'link') text += item.content.map((part) => part.text).join('')
    else if (item.type === 'dateMention')
      text += item.props['end'] ? `${item.props['date']} – ${item.props['end']}` : (item.props['date'] ?? '')
    else if (item.type === 'inlineMath') text += item.props['source'] ?? ''
  }
  return text
}

function blockText(block: MdBlock, out: string[], options: TextOptions): void {
  switch (block.type) {
    case 'codeBlock':
    case 'mermaid':
    case 'math':
      out.push(plainOf(block.content))
      break
    case 'table':
      for (const row of tableOf(block.content).rows)
        out.push(row.cells.map((cell) => inlineText(cell.content, options)).join('\t'))
      break
    case 'image':
    case 'video':
    case 'audio':
    case 'file':
      out.push(stringProp(block, 'caption'), stringProp(block, 'name'))
      break
    case 'bookmark':
      out.push(stringProp(block, 'title'), stringProp(block, 'description'), stringProp(block, 'url'))
      break
    case 'unknown':
      out.push(stringProp(block, 'text'))
      break
    default:
      if (Array.isArray(block.content)) out.push(inlineText(inlineOf(block.content), options))
  }
}

/** Walks the tree with its own stack: block JSON may be nested deeper than the call stack allows. */
export function textOf(blocks: readonly MdBlock[], options: TextOptions = {}): string {
  const out: string[] = []
  const stack = [...blocks].reverse()
  while (stack.length) {
    const block = stack.pop()!
    blockText(block, out, options)
    const children = Array.isArray(block.children) ? block.children : []
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!)
  }
  return out.filter((line) => line.trim() !== '').join('\n')
}
