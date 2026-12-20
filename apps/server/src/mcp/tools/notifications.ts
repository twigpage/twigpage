import type { MarkedRead, Notification, NotificationList } from '@twigpage/schema/api'
import { z } from 'zod'
import { anyId, type Tool, tool } from '../define.ts'
import { pageLine } from '../format.ts'

const WHAT: Record<Notification['kind'], string> = {
  mention: 'mentioned you',
  comment: 'commented',
  reply: 'replied',
  assigned: 'assigned you',
  verification_due: 'verification is due',
  page_changed: 'changed the page',
  publish_failed: 'publishing failed',
  publish_emptied: 'a published site was taken offline',
}

function line(item: Notification): string {
  const who = item.author.user ? `${item.author.user.name}${item.author.agent ? ' (agent)' : ''} ` : ''
  const place = [
    item.page ? ` on ${pageLine(item.page)}` : '',
    item.threadId ? `, thread ${item.threadId}` : '',
    item.blockId ? `, block ${item.blockId}` : '',
  ].join('')
  const excerpt = item.excerpt ? `: "${item.excerpt.replaceAll(/\s+/g, ' ').trim()}"` : ''
  return `- ${item.id} ${item.createdAt}${item.readAt ? '' : ' [unread]'} ${who}${WHAT[item.kind]}${place}${excerpt}`
}

export const listNotifications = tool({
  name: 'list_notifications',
  title: 'What is new for me',
  description:
    'Lists the notifications of the person (or service account) behind your token, newest first: mentions, replies, comments on watched pages, assignments, changes. Reading them here does not mark them as read.',
  readOnly: true,
  input: z.strictObject({
    includeRead: z.boolean().default(false).describe('Also those that were read already.'),
    limit: z.number().int().min(1).max(100).default(25),
    cursor: z.string().max(200).optional(),
  }),
  async run(session, input) {
    const result = await session.call<NotificationList>('GET', '/notifications', {
      query: { unread: input.includeRead ? undefined : true, limit: input.limit, cursor: input.cursor },
    })
    if (result.items.length === 0) return input.includeRead ? 'No notifications.' : 'No unread notifications.'
    const more = result.nextCursor ? `\nOlder ones: call again with cursor "${result.nextCursor}".` : ''
    return `${result.unread} unread:\n${result.items.map(line).join('\n')}${more}`
  },
})

export const markNotificationsRead = tool({
  name: 'mark_notifications_read',
  title: 'Mark notifications as read',
  description:
    'Marks notifications of the person behind your token as read. The person then no longer sees them as new, so do this only when asked to.',
  readOnly: false,
  idempotent: true,
  input: z.strictObject({
    ids: z.array(anyId('The notification')).min(1).max(100).describe('Ids from list_notifications.'),
  }),
  async run(session, input) {
    const ids = [...new Set(input.ids)]
    const { marked } = await session.call<MarkedRead>('POST', '/notifications/read', { body: { ids } })
    const others = ids.length - marked
    return `Marked ${marked} as read.${others ? ` ${others} of the ids ${others === 1 ? 'is' : 'are'} no unread notification of yours.` : ''}`
  },
})

export const NOTIFICATION_TOOLS: Tool[] = [listNotifications, markNotificationsRead]
