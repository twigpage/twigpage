import {
  type BlockNoteEditor,
  BlockNoteSchema,
  createBlockSpec,
  createCodeBlockSpec,
  createInlineContentSpec,
  defaultBlockSpecs,
  defaultInlineContentSpecs,
  defaultStyleSpecs,
  plainContentToString,
} from '@blocknote/core'
import { isSafeUrl } from '../api/safety.ts'
import * as configs from './configs.ts'
import { CODE_LANGUAGES } from './constants.ts'

/**
 * Plain DOM rendering for every own type. The server uses it as it is (HTML, Markdown). The browser replaces the
 * rendering of interactive types with React components, see `createTwigpageSchema`.
 */

const el = (tag: string, attrs: Record<string, string> = {}, text?: string): HTMLElement => {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) if (value !== '') node.setAttribute(key, value)
  if (text !== undefined) node.textContent = text
  return node
}

const sourceOf = (block: { content?: unknown }): string => plainContentToString((block.content ?? '') as never)

const fence = (language: string, source: string) => {
  const pre = el('pre')
  pre.append(el('code', { class: `language-${language}`, 'data-language': language }, source))
  return { dom: pre }
}

export const calloutSpec = createBlockSpec(configs.calloutConfig, {
  parse: (node) => (node.dataset['tpBlock'] === 'callout' ? { icon: node.dataset['icon'] ?? '💡' } : undefined),
  render: (block) => {
    const dom = el('div', { class: 'tp-callout', 'data-tp-block': 'callout', 'data-icon': block.props.icon })
    const icon = el('span', { class: 'tp-callout-icon', contenteditable: 'false' }, block.props.icon)
    const contentDOM = el('div', { class: 'tp-callout-text' })
    dom.append(icon, contentDOM)
    return { dom, contentDOM }
  },
})()

export const mermaidSpec = createBlockSpec(configs.mermaidConfig, {
  meta: { code: true, defining: true, hasPreview: true },
  parse: (node) =>
    node.tagName === 'PRE' && node.querySelector('code.language-mermaid, code[data-language="mermaid"]')
      ? {}
      : undefined,
  runsBefore: ['codeBlock'],
  render: () => {
    const dom = el('pre', { class: 'tp-mermaid', 'data-tp-block': 'mermaid' })
    const contentDOM = el('code', { class: 'language-mermaid' })
    dom.append(contentDOM)
    return { dom, contentDOM }
  },
  toExternalHTML: (block) => fence('mermaid', sourceOf(block)),
})()

export const mathSpec = createBlockSpec(configs.mathConfig, {
  meta: { code: true, defining: true, hasPreview: true },
  parse: (node) =>
    node.tagName === 'PRE' && node.querySelector('code.language-math, code[data-language="math"]') ? {} : undefined,
  runsBefore: ['codeBlock'],
  render: () => {
    const dom = el('pre', { class: 'tp-math', 'data-tp-block': 'math' })
    const contentDOM = el('code', { class: 'language-math' })
    dom.append(contentDOM)
    return { dom, contentDOM }
  },
  toExternalHTML: (block) => fence('math', sourceOf(block)),
})()

export const columnListSpec = createBlockSpec(configs.columnListConfig, {
  renderFrame: () => {
    const dom = el('div', { class: 'tp-columns', 'data-tp-block': 'columnList' })
    return { dom, slot: dom }
  },
} as never)()

export const columnSpec = createBlockSpec(configs.columnConfig, {
  renderFrame: (block: { props: { width: number } }) => {
    const dom = el('div', { class: 'tp-column', 'data-tp-block': 'column', style: `flex-grow:${block.props.width}` })
    return { dom, slot: dom }
  },
} as never)()

const leaf = <T extends Record<string, string>>(
  type: string,
  text: (props: T) => string,
  href?: (props: T) => string,
) => ({
  parse: (node: HTMLElement) => (node.dataset['tpBlock'] === type ? ({ ...readProps(node) } as T) : undefined),
  render: (block: { props: T }) => {
    const dom = el('div', { class: `tp-${type}`, 'data-tp-block': type, ...writeProps(block.props) })
    const target = href?.(block.props)
    dom.append(target ? el('a', { href: target }, text(block.props)) : el('span', {}, text(block.props)))
    return { dom }
  },
})

const writeProps = (props: Record<string, string>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(props).map(([key, value]) => [
      `data-prop-${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`,
      value,
    ]),
  )

const readProps = (node: HTMLElement): Record<string, string> =>
  Object.fromEntries(
    Object.entries(node.dataset)
      .filter(([key]) => key.startsWith('prop'))
      .map(([key, value]) => [key.charAt(4).toLowerCase() + key.slice(5), value ?? '']),
  )

export const databaseViewSpec = createBlockSpec(
  configs.databaseViewConfig,
  leaf('databaseView', () => 'Database') as never,
)()
export const bookmarkSpec = createBlockSpec(
  configs.bookmarkConfig,
  leaf<{ url: string; title: string; description: string }>(
    'bookmark',
    (p) => p.title || p.url,
    // A bookmark whose address a browser could run is shown as text, not as a link.
    (p) => (isSafeUrl(p.url, 'link') ? p.url : ''),
  ) as never,
)()
export const tableOfContentsSpec = createBlockSpec(
  configs.tableOfContentsConfig,
  leaf('tableOfContents', () => '') as never,
)()
export const childPagesSpec = createBlockSpec(configs.childPagesConfig, leaf('childPages', () => '') as never)()
export const unknownSpec = createBlockSpec(
  configs.unknownConfig,
  leaf<{ source: string; kind: string; text: string; data: string }>(
    'unknown',
    (p) => p.text || `Unsupported content: ${p.kind || 'unknown'}`,
  ) as never,
)()

const mention = (type: string, text: (props: Record<string, string>) => string) => ({
  parse: (node: HTMLElement) => (node.dataset['tpInline'] === type ? readProps(node) : undefined),
  render: (inline: { props: Record<string, string> }) => ({
    dom: el('span', { class: `tp-${type}`, 'data-tp-inline': type, ...writeProps(inline.props) }, text(inline.props)),
  }),
})

export const pageMentionSpec = createInlineContentSpec(
  configs.pageMentionConfig,
  mention('pageMention', () => '↗') as never,
)
export const userMentionSpec = createInlineContentSpec(
  configs.userMentionConfig,
  mention('userMention', () => '@') as never,
)
export const dateMentionSpec = createInlineContentSpec(
  configs.dateMentionConfig,
  mention('dateMention', (p) => (p['end'] ? `${p['date']} – ${p['end']}` : (p['date'] ?? ''))) as never,
)
export const inlineMathSpec = createInlineContentSpec(
  configs.inlineMathConfig,
  mention('inlineMath', (p) => `$${p['source'] ?? ''}$`) as never,
)

export const ownBlockSpecs = {
  callout: calloutSpec,
  mermaid: mermaidSpec,
  math: mathSpec,
  columnList: columnListSpec,
  column: columnSpec,
  databaseView: databaseViewSpec,
  bookmark: bookmarkSpec,
  tableOfContents: tableOfContentsSpec,
  childPages: childPagesSpec,
  unknown: unknownSpec,
}

export const ownInlineSpecs = {
  pageMention: pageMentionSpec,
  userMention: userMentionSpec,
  dateMention: dateMentionSpec,
  inlineMath: inlineMathSpec,
}

export interface SchemaOverrides {
  blocks?: Partial<Record<keyof typeof ownBlockSpecs, unknown>>
  inline?: Partial<Record<keyof typeof ownInlineSpecs, unknown>>
  /** Highlighter options for the code block, only useful in the browser. */
  codeBlock?: Parameters<typeof createCodeBlockSpec>[0]
}

/** Builds the schema. The browser passes React versions of some types; the document structure stays the same. */
export function createTwigpageSchema(overrides: SchemaOverrides = {}) {
  return BlockNoteSchema.create({
    blockSpecs: {
      ...defaultBlockSpecs,
      codeBlock: createCodeBlockSpec({
        ...overrides.codeBlock,
        defaultLanguage: 'text',
        supportedLanguages: CODE_LANGUAGES,
      }),
      ...({ ...ownBlockSpecs, ...overrides.blocks } as typeof ownBlockSpecs),
    },
    inlineContentSpecs: {
      ...defaultInlineContentSpecs,
      ...({ ...ownInlineSpecs, ...overrides.inline } as typeof ownInlineSpecs),
    },
    styleSpecs: defaultStyleSpecs,
  })
}

const withoutText = new Set(
  Object.entries<{ config: { content: string } }>({ ...defaultBlockSpecs, ...ownBlockSpecs })
    .filter(([, { config }]) => config.content === 'none')
    .map(([name]) => name),
)
/** Whether blocks of a type hold no text: what they show is in their attributes or on other pages. */
export const isWithoutText = (type: string): boolean => withoutText.has(type)

export type TwigpageSchema = ReturnType<typeof createTwigpageSchema>
export type TwigpageEditor = BlockNoteEditor<
  TwigpageSchema['blockSchema'],
  TwigpageSchema['inlineContentSchema'],
  TwigpageSchema['styleSchema']
>
export type TwigpageBlock = TwigpageSchema['Block']
export type TwigpagePartialBlock = TwigpageSchema['PartialBlock']
