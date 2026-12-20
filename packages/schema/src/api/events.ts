import { z } from 'zod'
import { Id } from './common.ts'

/**
 * Messages on `GET /api/v1/events` (server-sent events). They only say what changed; clients load the data again
 * through the API. A client receives an event only if it may see the page it concerns.
 */
export const ClientEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('page.created'), pageId: Id, spaceId: Id, parentId: Id.nullable() }),
  z.object({ type: z.literal('page.updated'), pageId: Id, spaceId: Id, parentId: Id.nullable() }),
  z.object({
    type: z.literal('page.moved'),
    pageId: Id,
    spaceId: Id,
    parentId: Id.nullable(),
    oldSpaceId: Id,
    oldParentId: Id.nullable(),
  }),
  z.object({ type: z.literal('page.deleted'), pageId: Id, spaceId: Id, parentId: Id.nullable() }),
  z.object({ type: z.literal('page.restored'), pageId: Id, spaceId: Id, parentId: Id.nullable() }),
  z.object({ type: z.literal('properties.changed'), pageId: Id, databaseId: Id }),
  z.object({ type: z.literal('database.changed'), databaseId: Id }),
  z.object({ type: z.literal('comments.changed'), pageId: Id }),
  z.object({ type: z.literal('versions.changed'), pageId: Id }),
  z.object({ type: z.literal('space.changed'), spaceId: Id }),
  /** Permissions changed somewhere: reload the tree and the open page. */
  z.object({ type: z.literal('access.changed') }),
  z.object({ type: z.literal('notifications.changed') }),
  z.object({ type: z.literal('publishing.changed'), siteId: Id }),
  /** The server no longer knows everything that happened while the client was loading: load everything again. */
  z.object({ type: z.literal('events.missed') }),
])
export type ClientEvent = z.infer<typeof ClientEvent>
