import { setTimeout } from 'node:timers/promises'
import { WEBHOOK_EVENTS } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, describe, expect, it } from 'vitest'
import { systemActor } from '../../src/core/actor.ts'
import type { AppContext } from '../../src/core/context.ts'
import { afterCursor } from '../../src/core/outbox.ts'
import { CONSUMER, dispatch } from '../../src/webhooks/dispatch.ts'
import { Receiver } from '../webhooks/receiver.ts'
import {
  CASES,
  describePermissionCases,
  PAGES,
  type PermissionAdapter,
  TRASHED,
  type Who,
  type World,
} from './cases.ts'
import { sharedWorld } from './shared.ts'

/**
 * Webhooks: every person owns one for every event and without a scope, then every page of the world announces a
 * change. What a receiver gets is decided by what the owner may see at that time. The receivers are real, so the cases
 * cover the whole way from the stored event to the request.
 */
const receiver = new Receiver()
/** World pages whose id appears anywhere in what the receiver of this person got, not only as the subject. */
const named = new Map<Who, Set<string>>()
/** World pages that were the subject of an event. */
const received = new Map<Who, Set<string>>()

/**
 * Dispatches until no stored event is left. Other test files share the PostgreSQL server, and events wait while an
 * older writing transaction is open anywhere on it. One run gives up after some seconds and leaves the rest to the next
 * one, which the schedule starts in production but nobody starts here.
 */
async function allDispatched(ctx: AppContext): Promise<void> {
  const deadline = Date.now() + 90_000
  for (;;) {
    await dispatch(ctx)
    const { rows } = await sql<{ open: number }>`select count(*)::int as open
      from events e join event_cursors c on c.consumer = ${CONSUMER} where ${afterCursor}`.execute(ctx.db)
    if (rows[0]!.open === 0) return
    if (Date.now() > deadline) {
      const holders = await sql<{ datname: string; seconds: number; query: string }>`
        select datname, extract(epoch from now() - xact_start)::int as seconds, left(query, 100) as query
        from pg_stat_activity where backend_xid is not null order by xact_start limit 3`.execute(ctx.db)
      throw new Error(`${rows[0]!.open} events still wait for open transactions: ${JSON.stringify(holders.rows)}`)
    }
    await setTimeout(100)
  }
}

const setup = sharedWorld({ config: { OUTBOUND_ALLOW: '127.0.0.1' } }, async (world) => {
  const { ctx } = world.app
  receiver.behave = (req, res, body) => {
    const who = new URL(req.url!, 'http://receiver').searchParams.get('who') as Who
    const pageId = (JSON.parse(body) as { page: { id: string } | null }).page?.id
    if (pageId) received.get(who)!.add(pageId)
    for (const id of Object.values(world.pages)) if (body.includes(id)) named.get(who)!.add(id)
    res.statusCode = 204
    res.end()
  }
  await receiver.start()
  const disabled = world.subjects.disabled.user.id
  // The account was active when it created its webhook, and was disabled afterwards.
  await ctx.db.updateTable('users').set({ disabled_at: null }).where('id', '=', disabled).execute()
  for (const { who, user } of Object.values(world.subjects)) {
    // A token with the scope `read` cannot create webhooks; the one of the person it belongs to stands for it.
    const reply = await user.request('POST', '/webhooks', {
      name: who,
      url: `${receiver.url}?who=${who}`,
      events: [...WEBHOOK_EVENTS],
    })
    expect(reply.status, JSON.stringify(reply.body)).toBe(201)
    named.set(who, new Set())
    received.set(who, new Set())
  }
  await ctx.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', disabled).execute()

  for (const key of PAGES) {
    const page = await ctx.db
      .selectFrom('pages')
      .select(['id', 'space_id', 'parent_id'])
      .where('id', '=', world.pages[key])
      .executeTakeFirstOrThrow()
    await ctx.transaction(systemActor(), async (tx) => {
      await tx.emit('page.updated', {
        pageId: page.id,
        spaceId: page.space_id,
        parentId: page.parent_id,
        fields: ['title'],
      })
      // Names a second page: the old parent must not show either.
      await tx.emit('page.moved', {
        pageId: page.id,
        spaceId: page.space_id,
        parentId: page.parent_id,
        oldSpaceId: page.space_id,
        oldParentId: world.pages['c.top'],
      })
    })
  }
  await allDispatched(ctx)
  await world.app.settle()
})
afterAll(() => receiver.stop())

const trashedIds = (world: World) => new Set([...TRASHED].map((key) => world.pages[key]))

// Like live events: what happens to a page in the trash is news for those with a role on it, because they see it in the
// trash. The table expects nothing for trashed pages, so they are checked on their own below.
const webhooks: PermissionAdapter = {
  canRead: async (subject, pageId) => received.get(subject.who)!.has(pageId),
  listVisible: async (subject, world) => {
    const trashed = trashedIds(world)
    return [...named.get(subject.who)!].filter((id) => !trashed.has(id))
  },
}
describePermissionCases('webhooks', webhooks, setup, { skip: (c) => c.trashed })

describe('permission cases: webhooks about pages in the trash', () => {
  for (const c of CASES.filter((x) => x.trashed))
    it(`${c.who} ${c.page}: ${c.role ?? 'no access'}`, async () => {
      const world = await setup()
      expect(named.get(c.who)!.has(world.pages[c.page])).toBe(c.role !== null)
    })
})
