import {
  BLOCK_DEFAULTS,
  type InlineItem,
  inlineOf,
  type MdBlock,
  plainOf,
  type Styles,
  tableOf,
} from '../../src/markdown/model.ts'

/**
 * The comparable form of a document: no ids, every default filled in, neighbouring text with equal styles merged,
 * numbering that only stores real restarts. Round trips must keep this form.
 */
export function normalise(blocks: readonly unknown[]): unknown[] {
  const result: unknown[] = []
  let previousNumber = 0
  let previousNumbered = false
  for (const raw of blocks as MdBlock[]) {
    const block = normaliseBlock(raw)
    if (raw.type === 'numberedListItem') {
      const expected = previousNumbered ? previousNumber + 1 : 1
      const start = typeof raw.props?.['start'] === 'number' ? (raw.props['start'] as number) : undefined
      const number = start ?? expected
      const props = block['props'] as Record<string, unknown>
      if (number === expected) delete props['start']
      else props['start'] = number
      previousNumber = number
      previousNumbered = true
    } else previousNumbered = false
    result.push(block)
  }
  return result
}

const KNOWN_STYLES = ['bold', 'italic', 'strike', 'underline', 'code']

function normaliseStyles(styles: Styles | undefined): Styles {
  const out: Styles = {}
  for (const key of KNOWN_STYLES) if (styles?.[key] === true) out[key] = true
  for (const key of ['textColor', 'backgroundColor'])
    if (typeof styles?.[key] === 'string' && styles[key] !== 'default') out[key] = styles[key] as string
  return out
}

const same = (a: Styles, b: Styles) =>
  Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => a[k] === b[k])

export function normaliseInline(content: unknown): unknown[] {
  const out: InlineItem[] = []
  for (const item of inlineOf(content)) {
    if (item.type === 'text') {
      const text = item.text.replace(/\r\n?/g, '\n')
      if (!text) continue
      const styles = normaliseStyles(item.styles)
      const last = out.at(-1)
      if (last?.type === 'text' && same(last.styles, styles)) last.text += text
      else out.push({ type: 'text', text, styles })
    } else if (item.type === 'link') {
      const parts = normaliseInline(item.content) as InlineItem[]
      if (!parts.length) continue
      const last = out.at(-1)
      if (last?.type === 'link' && last.href === item.href) {
        for (const part of parts as { type: 'text'; text: string; styles: Styles }[]) {
          const tail = last.content.at(-1)
          if (tail && same(tail.styles, part.styles)) tail.text += part.text
          else last.content.push(part)
        }
      } else out.push({ type: 'link', href: item.href, content: parts as never })
    } else {
      const defaults: Record<string, Record<string, string>> = {
        pageMention: { pageId: '', blockId: '' },
        userMention: { userId: '' },
        dateMention: { date: '', end: '' },
        inlineMath: { source: '' },
      }
      out.push({ type: item.type, props: { ...defaults[item.type], ...item.props } })
    }
  }
  return out
}

function normaliseBlock(block: MdBlock): Record<string, unknown> {
  const props: Record<string, unknown> = { ...BLOCK_DEFAULTS[block.type] }
  for (const [key, value] of Object.entries(block.props ?? {})) if (value !== undefined) props[key] = value
  if (block.type === 'heading' && props['isToggleable'] === undefined) props['isToggleable'] = false
  const out: Record<string, unknown> = { type: block.type, props }
  const children = block.children ?? []
  if (block.type === 'columnList') out['children'] = children.map((c) => normaliseBlock(c))
  else out['children'] = normalise(children)
  switch (block.type) {
    case 'codeBlock':
    case 'mermaid':
    case 'math':
      out['content'] = plainOf(block.content).replace(/\r\n?/g, '\n')
      break
    case 'table': {
      const table = tableOf(block.content)
      const width = table.rows[0]?.cells.reduce((sum, cell) => sum + cell.props.colspan, 0) ?? 0
      out['content'] = {
        headerRows: table.headerRows || 0,
        headerCols: table.headerCols || 0,
        columnWidths: Array.from({ length: width }, (_, i) =>
          table.columnWidths.length === width ? table.columnWidths[i] : undefined,
        ),
        rows: table.rows.map((row) =>
          row.cells.map((cell) => ({ props: cell.props, content: normaliseInline(cell.content) })),
        ),
      }
      break
    }
    default:
      if (block.content !== undefined && Array.isArray(block.content) ? true : typeof block.content === 'string')
        out['content'] = normaliseInline(block.content)
      else if (
        [
          'paragraph',
          'heading',
          'bulletListItem',
          'numberedListItem',
          'checkListItem',
          'toggleListItem',
          'quote',
          'callout',
        ].includes(block.type)
      )
        out['content'] = []
  }
  return out
}
