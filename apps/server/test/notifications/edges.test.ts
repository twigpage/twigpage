import type { CommentThread, NotificationList, Page } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { newId } from '../../src/core/ids.ts'
import type { TestUser } from '../harness.ts'
import { openWrite } from '../open-write.ts'
import { type TreeTest, treeTest } from '../pages/helpers.ts'

/** Notifications from real changes: who hears about what when several people and edits meet, and at the edges. */
describe('notifications from real changes', () => {
  let t: TreeTest
  let ann: TestUser
  let ben: TestUser
  beforeAll(async () => {
    t = await treeTest({ real: true })
    ann = await t.app.user('Ann')
    ben = await t.app.user('Ben')
    await t.app.ctx.db
      .insertInto('grants')
      .values(
        [ann, ben].map((user) => ({
          target_id: t.spaceId,
          subject_kind: 'user' as const,
          subject_id: user.id,
          role: 'edit' as const,
        })),
      )
      .execute()
  })
  afterAll(() => t.close())

  const block = (text: string, ...mentions: string[]) => ({
    type: 'paragraph',
    content: [
      { type: 'text', text, styles: {} },
      ...mentions.map((userId) => ({ type: 'userMention', props: { userId } })),
    ],
  })
  const append = (user: TestUser, pageId: string, ...blocks: unknown[]) =>
    user.ok('POST', `/pages/${pageId}/edits`, { operations: [{ op: 'append', blocks }] })
  const about = async (user: TestUser, pageId: string) =>
    (await user.ok<NotificationList>('GET', '/notifications?limit=100')).items.filter((n) => n.page?.id === pageId)

  it('loses none of several notifications from the same moment when it pages', async () => {
    const page = await t.page('Paging')
    const reader = await t.app.user('Reader')
    await t.app.ctx.db
      .insertInto('grants')
      .values({ target_id: t.spaceId, subject_kind: 'user', subject_id: reader.id, role: 'view' })
      .execute()
    await t.app.ctx.transaction(ann.actor, async (tx) => {
      for (let i = 0; i < 5; i++)
        await t.app.ctx.notifications.notify(tx, {
          kind: 'mention',
          userIds: [reader.id],
          pageId: page.id,
          excerpt: `n${i}`,
        })
    })
    const seen: string[] = []
    let cursor: string | null = ''
    while (cursor !== null) {
      const list: NotificationList = await reader.ok(
        'GET',
        `/notifications?limit=2${cursor ? `&cursor=${cursor}` : ''}`,
      )
      seen.push(...list.items.map((n) => n.excerpt))
      cursor = list.nextCursor
    }
    expect(seen.sort()).toEqual(['n0', 'n1', 'n2', 'n3', 'n4'])
  })

  it('tells somebody who is mentioned by another person right after editing the page', async () => {
    const page = await t.page('Shared')
    await t.app.settle()
    await append(ann, page.id, block('Ann writes'))
    await append(ben, page.id, block('Please look, ', ann.id))
    await t.app.settle()
    expect((await about(ann, page.id)).map((n) => n.kind)).toEqual(['mention'])
  })

  it('tells somebody who is mentioned when the page is created and right after', async () => {
    const page = await ann.ok<Page>('POST', '/pages', {
      spaceId: t.spaceId,
      title: 'Fresh',
      blocks: [block('From the start: ', ben.id)],
    })
    await append(ann, page.id, block('New: ', ben.id))
    await t.app.settle()
    expect((await about(ben, page.id)).map((n) => n.excerpt).sort()).toEqual(['From the start: @Ben', 'New: @Ben'])
  })

  it('tells as soon as an older transaction has ended', async () => {
    const page = await t.page('Meanwhile')
    await t.app.settle()
    const end = await openWrite(t.app)
    await append(ann, page.id, block('Hello ', ben.id))
    const settled = t.app.settle()
    await new Promise((resolve) => setTimeout(resolve, 5000))
    await end()
    await settled
    expect((await about(ben, page.id)).map((n) => n.kind)).toEqual(['mention'])
  })

  it('does not wait for a transaction in another database of the server', async () => {
    const page = await t.page('Neighbours')
    await t.app.settle()
    const end = await openWrite(t.app, 'postgres')
    try {
      await append(ann, page.id, block('Hello ', ben.id))
      await t.app.settle()
      expect((await about(ben, page.id)).map((n) => n.kind)).toEqual(['mention'])
    } finally {
      await end()
    }
  })

  it('does not announce the mentions of a copy, also when it is edited at once', async () => {
    const page = await t.page('Original', null, { markdown: 'Ask somebody' })
    await append(t.owner, page.id, block('Owner: ', ben.id))
    await t.app.settle()
    const copy = await ann.ok<Page>('POST', `/pages/${page.id}/duplicate`, {})
    await append(ann, copy.id, block('More text'))
    await t.app.settle()
    expect(await about(ben, copy.id)).toEqual([])
  })

  it('goes on after a mention with an id that is none', async () => {
    const page = await t.page('Odd')
    await t.app.settle()
    await append(ann, page.id, block('Odd: ', 'nobody'), block('Dashes: ', '-'.repeat(36)))
    await t.app.settle()
    const next = await t.page('Next')
    await t.app.settle()
    await append(ann, next.id, block('Hello ', ben.id))
    await t.app.settle()
    expect((await about(ben, next.id)).map((n) => n.kind)).toEqual(['mention'])
  })

  it('accepts a comment that mentions an id that is none', async () => {
    const page = await t.page('Comments')
    const reply = await ann.request('POST', `/pages/${page.id}/threads`, {
      body: `Hello @[Nobody](user:${'-'.repeat(36)})`,
    })
    expect(reply.status).toBe(201)
  })

  it('tells assigned people also when the clock of the database is ahead', async () => {
    // The log entry gets the time of the database, the event the time of the application.
    await sql`create function late() returns trigger language plpgsql as $$
      begin new.at := new.at + interval '3 seconds'; return new; end $$`.execute(t.app.ctx.db)
    await sql`create trigger late before insert on property_log for each row execute function late()`.execute(
      t.app.ctx.db,
    )
    try {
      const database = await ann.ok<{ id: string; properties: { id: string; name: string }[] }>('POST', '/databases', {
        spaceId: t.spaceId,
        parentId: null,
        title: 'Tasks',
        properties: [{ name: 'Who', type: 'person', config: {} }],
      })
      const who = database.properties.find((p) => p.name === 'Who')!.id
      const row = await ann.ok<Page>('POST', '/pages', { spaceId: t.spaceId, parentId: database.id, title: 'Task' })
      await ann.ok('PATCH', `/pages/${row.id}/properties`, { add: { [who]: [ben.id] } })
      await t.app.settle()
      expect((await about(ben, row.id)).map((n) => n.kind)).toEqual(['assigned'])
    } finally {
      await sql`drop trigger late on property_log`.execute(t.app.ctx.db)
    }
  })

  it('forgets the text of a deleted comment', async () => {
    const page = await t.page('Regrets')
    const thread = await ann.ok<CommentThread>('POST', `/pages/${page.id}/threads`, { body: 'Question' })
    await ben.ok('POST', `/threads/${thread.id}/comments`, { body: 'First answer' })
    const regret = await ben.ok<{ id: string }>('POST', `/threads/${thread.id}/comments`, { body: 'Wrong person' })
    expect((await about(ann, page.id)).map((n) => n.excerpt).sort()).toEqual(['First answer', 'Wrong person'])
    await ben.ok('DELETE', `/comments/${regret.id}`)
    expect((await about(ann, page.id)).map((n) => n.excerpt)).toEqual(['First answer'])
  })

  /** Lets the database refuse every notification about one page, like an event that nobody can handle. */
  async function refuse(pageId: string, sqlstate: string): Promise<() => Promise<unknown>> {
    const { db } = t.app.ctx
    await sql`create or replace function refuse() returns trigger language plpgsql as ${sql.lit(
      `begin if new.page_id = '${pageId}' then raise exception 'refused' using errcode = '${sqlstate}'; end if; return new; end`,
    )}`.execute(db)
    await sql`create trigger refuse before insert on notifications for each row execute function refuse()`.execute(db)
    return () => sql`drop trigger refuse on notifications`.execute(db)
  }

  it('leaves out an event that fails again and again, and only that one', async () => {
    const pages = [await t.page('Before'), await t.page('Failing'), await t.page('After')]
    await t.app.settle()
    const allow = await refuse(pages[1]!.id, 'P0001')
    for (const page of pages) await append(ann, page.id, block('Hello ', ben.id))
    await t.app.settle()
    await allow()
    await t.app.settle()
    for (const [i, count] of [1, 0, 1].entries()) expect(await about(ben, pages[i]!.id)).toHaveLength(count)
  })

  it('tries an event again later when the database had a problem', async () => {
    const page = await t.page('Full disk')
    await t.app.settle()
    const allow = await refuse(page.id, '53100')
    await append(ann, page.id, block('Hello ', ben.id))
    await t.app.settle()
    expect(await about(ben, page.id)).toEqual([])
    await allow()
    await t.app.ctx.jobs.enqueue('notifications.events', {}, { key: newId() })
    await t.app.settle()
    expect((await about(ben, page.id)).map((n) => n.kind)).toEqual(['mention'])
  })

  // Last, because it stops the application.
  it('handles an event again when the document could not be read because the server stopped', async () => {
    const page = await t.page('Restart')
    await t.app.settle()
    const next = await t.app.restart()
    const { docs, jobs } = t.app.ctx
    const { blocks, flush } = docs
    let closed!: () => void
    const untilClosed = new Promise<void>((resolve) => {
      closed = resolve
    })
    const reading = new Promise<void>((resolve) => {
      docs.blocks = async (pageId) => {
        resolve()
        await untilClosed
        return blocks.call(docs, pageId)
      }
    })
    docs.flush = async (pageId) => {
      await flush.call(docs, pageId)
      if (pageId === undefined) closed()
    }
    await append(ann, page.id, block('Before the restart: ', ben.id))
    await t.app.ctx.bus.idle()
    await jobs.start()
    await reading
    await t.app.stop()
    await next.ctx.jobs.enqueue('notifications.events', {}, { key: newId() })
    await next.settle()
    const rows = await next.ctx.db
      .selectFrom('notifications')
      .select('kind')
      .where('user_id', '=', ben.id)
      .where('page_id', '=', page.id)
      .execute()
    expect(rows.map((row) => row.kind)).toEqual(['mention'])
  })
})
