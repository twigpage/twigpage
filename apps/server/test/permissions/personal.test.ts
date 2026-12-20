import type { NotificationList, RecentPage, TreeNode } from '@twigpage/schema/api'
import { newId } from '../../src/core/ids.ts'
import { describePermissionCases, PAGES, type PermissionAdapter, type Subject, type World } from './cases.ts'
import { allowed, perSubject, sharedWorld } from './shared.ts'

/**
 * Lists that belong to a person: backlinks, favourites, recently opened pages and notifications. Favourites, visits
 * and notifications are stored for every person and every page directly, as if each had seen the page once; the lists
 * must then leave out exactly what the person may not see now.
 */
const setup = sharedWorld({}, async (world) => {
  const { db } = world.app.ctx
  const users = [...new Set(Object.values(world.subjects).map((subject) => subject.user.id))]
  for (const userId of users)
    for (const [i, key] of PAGES.entries()) {
      const pageId = world.pages[key]
      await db
        .insertInto('favorites')
        .values({ user_id: userId, page_id: pageId, position: `a${String(i).padStart(3, '0')}` })
        .execute()
      await db
        .insertInto('page_visits')
        .values({ user_id: userId, page_id: pageId, visited_at: new Date(Date.now() - i * 1000) })
        .execute()
      await db
        .insertInto('notifications')
        .values({ id: newId(), user_id: userId, kind: 'mention', page_id: pageId, excerpt: `Page ${key}` })
        .execute()
    }
})

/** An adapter that answers every case from one list per person. */
function fromList(load: (subject: Subject, world: World) => Promise<string[]>): PermissionAdapter {
  const list = perSubject(load)
  return {
    canRead: async (subject, pageId, world) => (await list(subject, world)).includes(pageId),
    listVisible: list,
  }
}

const backlinks: PermissionAdapter = {
  async canRead(subject, pageId) {
    return allowed((await subject.request('GET', `/pages/${pageId}/backlinks`)).status)
  },
  async listVisible(subject, world) {
    const reply = await subject.request<{ page: { id: string } }[]>('GET', `/pages/${world.hub}/backlinks`)
    return allowed(reply.status) ? reply.body.map((link) => link.page.id) : []
  },
}
describePermissionCases('backlinks', backlinks, setup)

describePermissionCases(
  'favourites',
  fromList(async (subject) => {
    const reply = await subject.request<TreeNode[]>('GET', '/me/favorites')
    return allowed(reply.status) ? reply.body.map((node) => node.id) : []
  }),
  setup,
)

describePermissionCases(
  'recent pages',
  fromList(async (subject) => {
    const reply = await subject.request<RecentPage[]>('GET', '/me/recent')
    return allowed(reply.status) ? reply.body.map((page) => page.id) : []
  }),
  setup,
)

describePermissionCases(
  'notifications',
  fromList(async (subject) => {
    const reply = await subject.request<NotificationList>('GET', '/notifications?limit=100')
    if (!allowed(reply.status)) return []
    // The unread count must not count what the list leaves out; all stored notifications are unread.
    if (reply.body.unread !== reply.body.items.length)
      throw new Error(`Unread count ${reply.body.unread} for ${reply.body.items.length} notifications`)
    return reply.body.items.flatMap((item) => (item.page ? [item.page.id] : []))
  }),
  setup,
)
