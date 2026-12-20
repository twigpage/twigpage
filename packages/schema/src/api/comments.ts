import { z } from 'zod'
import { Author, Id, Timestamp, UserRef } from './common.ts'
import { BlockId } from './content.ts'

/** Markdown subset: bold, italic, code, links, lists. Mentions are written as `@[Name](user:<id>)`. */
export const CommentBody = z.string().trim().min(1).max(20_000)
export const Comment = z.object({
  id: Id,
  threadId: Id,
  author: Author,
  /** Null after deletion. */
  body: z.string().nullable(),
  createdAt: Timestamp,
  editedAt: Timestamp.nullable(),
  reactions: z.array(z.object({ emoji: z.string(), userIds: z.array(Id) })),
})
export type Comment = z.infer<typeof Comment>
export const CommentThread = z.object({
  id: Id,
  pageId: Id,
  /** Null: the thread belongs to the whole page. */
  blockId: BlockId.nullable(),
  /** The commented passage at the time of writing. Null: the whole block. */
  quote: z.string().nullable(),
  resolvedAt: Timestamp.nullable(),
  resolvedBy: UserRef.nullable(),
  createdAt: Timestamp,
  comments: z.array(Comment),
})
export type CommentThread = z.infer<typeof CommentThread>
export const CreateThread = z.object({
  blockId: BlockId.nullable().default(null),
  /**
   * The commented passage: text and which occurrence of it inside the block (0 = first). The server puts the marker
   * into the document, because people with the role `comment` cannot change it themselves.
   *
   * If the text is not in the block, the thread belongs to the whole block and its `quote` is null, so that nobody loses
   * a comment because the text changed while they wrote it. With `required` the request is refused instead.
   */
  passage: z
    .object({
      text: z.string().min(1).max(5000),
      occurrence: z.number().int().min(0).default(0),
      required: z.boolean().default(false),
    })
    .nullable()
    .default(null),
  body: CommentBody,
})
export type CreateThread = z.input<typeof CreateThread>
export const SaveComment = z.object({ body: CommentBody })
export const Reaction = z.object({ emoji: z.string().min(1).max(40) })
