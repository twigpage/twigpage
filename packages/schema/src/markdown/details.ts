import type { Paragraph, PhrasingContent, RootContent } from 'mdast'
import type { ContainerDirective } from './ast.ts'
import { parseInline, parseMarkdown, type TableBudget } from './parse.ts'

/*
 * `<details>` with a `<summary>` is HTML for what a toggle is here, and language models write it often. Blank lines
 * split it into several pieces of HTML with ordinary blocks between them; this puts them together as `:::toggle`.
 */

const TAG = /<(\/?)(details|summary)\b[^<>]*>/gi
const STARTS_WITH_TAG = /^\s*<\/?(?:details|summary)\b/i
const END_TAG = /<\/details\s*>/i
const COMMENTS = /<!--[\s\S]*?(-->|$)/g
/** Deeper ones are flattened into the last level, like other blocks below the reader's limit. */
const MAX_OPEN = 50

interface Open {
  node: ContainerDirective
  /** What stands between `<summary>` and `</summary>` while that is open. */
  summary: RootContent[] | undefined
}

const usesDetails = (node: RootContent): boolean => node.type === 'html' && STARTS_WITH_TAG.test(node.value)
/** What browsers show without a summary. */
const DEFAULT_TITLE = 'Details'

/** The siblings with every `<details>` among them replaced by a toggle that holds what follows it up to its end. */
export function groupDetails(nodes: readonly RootContent[], tableBudget: TableBudget): readonly RootContent[] {
  if (!nodes.some(usesDetails)) return nodes
  const reader = new DetailsReader(tableBudget)
  for (const node of nodes) reader.add(node)
  return reader.finish()
}

class DetailsReader {
  private readonly out: RootContent[] = []
  private readonly toggles: ContainerDirective[] = []
  private readonly open: Open[] = []
  /** Elements beyond `MAX_OPEN` whose end tags are still to come. */
  private flattened = 0
  private readonly tableBudget: TableBudget

  constructor(tableBudget: TableBudget) {
    this.tableBudget = tableBudget
  }

  add(node: RootContent) {
    if (node.type === 'html' && usesDetails(node)) this.html(node.value.replace(COMMENTS, ''))
    else if (node.type === 'html' && this.open.length && END_TAG.test(node.value)) {
      // `</details>` right below other HTML, without a blank line between them, belongs to the same block.
      const end = node.value.search(END_TAG)
      this.push({ ...node, value: node.value.slice(0, end) })
      this.html(node.value.slice(end))
    } else if (node.type === 'paragraph' && this.open.length) this.paragraph(node)
    else this.push(node)
  }

  /** A paragraph; `</details>` at the end of its last line is a part of it. */
  private paragraph(node: Paragraph) {
    let from = 0
    node.children.forEach((child, index) => {
      if (child.type !== 'html' || !END_TAG.test(child.value)) return
      this.push({ ...node, children: node.children.slice(from, index) })
      this.close()
      from = index + 1
    })
    this.push(from ? { type: 'paragraph', children: node.children.slice(from) } : node)
  }

  /** Everything read so far. An element without an end tag holds all that came after it, as in a browser. */
  finish(): RootContent[] {
    while (this.open.length) {
      this.closeSummary()
      this.open.pop()
    }
    for (const toggle of this.toggles) if (!hasTitle(toggle)) addTitle(toggle, [{ type: 'text', value: DEFAULT_TITLE }])
    return this.out
  }

  private push(node: RootContent) {
    if (node.type === 'paragraph' && node.children.every((child) => child.type === 'text' && !child.value.trim()))
      return
    const top = this.open.at(-1)
    if (!top) this.out.push(node)
    else if (top.summary) top.summary.push(node)
    else (top.node.children as RootContent[]).push(node)
  }

  private html(value: string) {
    let from = 0
    let title: number | undefined
    for (const match of value.matchAll(TAG)) {
      const before = value.slice(from, match.index)
      from = match.index + match[0].length
      const closing = match[1] === '/'
      if (match[2]!.toLowerCase() === 'details') {
        this.text(before)
        title = undefined
        if (closing) this.close()
        else this.start()
      } else if (!closing) {
        this.text(before)
        title = from
        const top = this.open.at(-1)
        if (top) top.summary = []
      } else if (title !== undefined) {
        this.title(value.slice(title, match.index))
        title = undefined
      } else {
        this.text(before)
        this.closeSummary()
      }
    }
    this.text(value.slice(from))
  }

  /** Content on the lines of the tags. Its indentation belongs to the HTML and would make it a code block. */
  private text(value: string) {
    if (!value.trim()) return
    for (const node of parseMarkdown(withoutIndent(value), { tableBudget: this.tableBudget }).children) this.push(node)
  }

  private start() {
    if (this.open.length >= MAX_OPEN) {
      this.flattened++
      return
    }
    const node: ContainerDirective = { type: 'containerDirective', name: 'toggle', attributes: {}, children: [] }
    this.push(node)
    this.toggles.push(node)
    this.open.push({ node, summary: undefined })
  }

  private close() {
    if (this.flattened) this.flattened--
    else {
      this.closeSummary()
      this.open.pop()
    }
  }

  private title(source: string) {
    const top = this.open.at(-1)
    const level = /^\s*<h([1-6])\b/i.exec(source)?.[1]
    const children = parseInline(source.trim())
    if (!top || this.flattened) return this.push({ type: 'paragraph', children })
    top.summary = undefined
    this.setTitle(top.node, children, level)
  }

  /** A summary with blank lines in it, usually around a heading. */
  private closeSummary() {
    const top = this.open.at(-1)
    if (!top?.summary) return
    const nodes = top.summary
    top.summary = undefined
    const first = nodes[0]
    if (nodes.length === 1 && (first?.type === 'heading' || first?.type === 'paragraph'))
      this.setTitle(top.node, first.children, first.type === 'heading' ? String(first.depth) : undefined)
    else for (const node of nodes) this.push(node)
  }

  private setTitle(node: ContainerDirective, children: PhrasingContent[], level: string | undefined) {
    if (hasTitle(node)) return this.push({ type: 'paragraph', children })
    addTitle(node, children)
    if (level) node.attributes = { level }
  }
}

const hasTitle = (node: ContainerDirective): boolean => {
  const first = node.children[0]
  return first?.type === 'paragraph' && first.data?.directiveLabel === true
}

const addTitle = (node: ContainerDirective, children: PhrasingContent[]) =>
  node.children.unshift({ type: 'paragraph', children, data: { directiveLabel: true } })

/** Takes away the indentation that all lines share. */
function withoutIndent(text: string): string {
  const lines = text.split('\n')
  const indents = lines.filter((line) => line.trim()).map((line) => line.length - line.trimStart().length)
  const indent = indents.reduce((least, next) => Math.min(least, next), Number.POSITIVE_INFINITY)
  return lines.map((line) => (line.trim() ? line.slice(indent) : '')).join('\n')
}
