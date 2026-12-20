import { createExtension } from '@blocknote/core'
import { CommentMark } from '@blocknote/core/comments'
import { createTwigpageSchema } from '@twigpage/schema/editor'
import { blockOverrides, codeBlockOptions } from './blocks/index.ts'
import { inlineOverrides } from './inline/index.ts'

/**
 * The browser's schema: the shared one from `@twigpage/schema/editor`, with React rendering for our own types. Only
 * rendering differs; `schema.test.ts` checks that the ProseMirror structure is the same as the server's.
 */
export const browserSchema = createTwigpageSchema({
  blocks: blockOverrides,
  inline: inlineOverrides,
  codeBlock: codeBlockOptions,
})

export type BrowserSchema = typeof browserSchema
export type BrowserEditor = import('@twigpage/schema/editor').TwigpageEditor

/**
 * The mark that anchors comment threads to passages. The server sets it (people with the role `comment` may not change
 * the document), so the editor must know it to keep and show it.
 */
export const commentMarkExtension = createExtension({ key: 'twigpageCommentMark', tiptapExtensions: [CommentMark] })
