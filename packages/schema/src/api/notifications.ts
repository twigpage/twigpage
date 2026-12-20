import { z } from 'zod'
import { NotificationKind } from './auth.ts'
import { Author, Id, Timestamp } from './common.ts'
import { RelatedPage } from './properties.ts'

export const Notification = z.object({
  id: Id,
  kind: NotificationKind,
  page: RelatedPage.nullable(),
  threadId: Id.nullable(),
  blockId: z.string().nullable(),
  author: Author,
  /** Short text, for example the start of the comment. */
  excerpt: z.string(),
  createdAt: Timestamp,
  readAt: Timestamp.nullable(),
})
export type Notification = z.infer<typeof Notification>
export const NotificationList = z.object({
  items: z.array(Notification),
  unread: z.number().int(),
  nextCursor: z.string().nullable(),
})
export type NotificationList = z.infer<typeof NotificationList>
export const MarkRead = z.object({ ids: z.array(Id).max(1000).optional(), all: z.boolean().optional() })
/** `marked`: how many were unread until now. Ids of others and of notifications read before do not count. */
export const MarkedRead = z.object({ ok: z.literal(true), marked: z.number().int() })
export type MarkedRead = z.infer<typeof MarkedRead>
