import { type BlockConfig, type CustomInlineContentConfig, defaultProps } from '@blocknote/core'

/**
 * Configurations of our own block and inline types. They decide the document structure, so server and browser must use
 * exactly these objects. Only the rendering may differ between them.
 */

export const calloutConfig = {
  type: 'callout',
  propSchema: {
    backgroundColor: { default: 'gray' },
    textColor: defaultProps.textColor,
    icon: { default: '💡' },
  },
  content: 'inline',
} as const satisfies BlockConfig

export const mermaidConfig = {
  type: 'mermaid',
  propSchema: {},
  content: 'plain',
} as const satisfies BlockConfig

export const mathConfig = {
  type: 'math',
  propSchema: {},
  content: 'plain',
} as const satisfies BlockConfig

/** Children are `column` blocks. With fewer than two columns the list dissolves into its content. */
export const columnListConfig = {
  type: 'columnList',
  propSchema: {},
  content: 'none',
  layoutOnly: true,
  children: { allow: ['column'], min: 2 },
} as const satisfies BlockConfig

export const columnConfig = {
  type: 'column',
  propSchema: { width: { default: 1 } },
  content: 'none',
  layoutOnly: true,
  placeable: 'namedOnly',
  children: { allow: 'blocks', exclude: ['columnList'] },
} as const satisfies BlockConfig

/** Shows a saved view of a database inside a page. */
export const databaseViewConfig = {
  type: 'databaseView',
  propSchema: { databaseId: { default: '' }, viewId: { default: '' } },
  content: 'none',
} as const satisfies BlockConfig

/** A link shown as a card. Title and description are stored, nothing is loaded from the address while reading. */
export const bookmarkConfig = {
  type: 'bookmark',
  propSchema: { url: { default: '' }, title: { default: '' }, description: { default: '' } },
  content: 'none',
} as const satisfies BlockConfig

export const tableOfContentsConfig = {
  type: 'tableOfContents',
  propSchema: {},
  content: 'none',
} as const satisfies BlockConfig

/** Links to all child pages, always current. */
export const childPagesConfig = {
  type: 'childPages',
  propSchema: {},
  content: 'none',
} as const satisfies BlockConfig

/** Visible placeholder for imported content we have no block type for. `data` keeps the original as JSON. */
export const unknownConfig = {
  type: 'unknown',
  propSchema: { source: { default: '' }, kind: { default: '' }, text: { default: '' }, data: { default: '' } },
  content: 'none',
} as const satisfies BlockConfig

export const pageMentionConfig = {
  type: 'pageMention',
  propSchema: { pageId: { default: '' }, blockId: { default: '' } },
  content: 'none',
} as const satisfies CustomInlineContentConfig

export const userMentionConfig = {
  type: 'userMention',
  propSchema: { userId: { default: '' } },
  content: 'none',
} as const satisfies CustomInlineContentConfig

/** `date` and `end` are ISO dates (`2030-01-31`) or date-times. */
export const dateMentionConfig = {
  type: 'dateMention',
  propSchema: { date: { default: '' }, end: { default: '' } },
  content: 'none',
} as const satisfies CustomInlineContentConfig

export const inlineMathConfig = {
  type: 'inlineMath',
  propSchema: { source: { default: '' } },
  content: 'none',
} as const satisfies CustomInlineContentConfig
