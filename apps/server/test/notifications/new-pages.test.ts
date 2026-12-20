import type { Database, NotificationList, Page } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TestUser } from '../harness.ts'
import { type TreeTest, treeTest } from '../pages/helpers.ts'

/** Agents hand over work by creating a page that mentions somebody. Copies and imports are no news. */
describe('mentions in the content a page is created with', () => {
  let t: TreeTest
  let ben: TestUser
  beforeAll(async () => {
    t = await treeTest({ real: true })
    ben = await t.app.user('Ben')
    await t.app.ctx.db
      .insertInto('grants')
      .values({ target_id: t.spaceId, subject_kind: 'user', subject_id: ben.id, role: 'edit' })
      .execute()
  })
  afterAll(() => t.close())

  const mention = (user: TestUser) => `@[Somebody](user:${user.id})`
  const block = (text: string, user: TestUser) => ({
    type: 'paragraph',
    content: [
      { type: 'text', text, styles: {} },
      { type: 'userMention', props: { userId: user.id } },
    ],
  })
  const about = async (user: TestUser, pageId: string) =>
    (await user.ok<NotificationList>('GET', '/notifications?limit=100')).items.filter((n) => n.page?.id === pageId)

  it('tells each person once, and only those who may see the page', async () => {
    const stranger = await t.app.user('Stranger')
    const markdown = `# Plan\n\nPlease check, ${mention(ben)}\n\nAgain ${mention(ben)}\n\n${mention(stranger)} ${mention(t.owner)}`
    const page = await t.page('Plan', null, { markdown })
    await t.app.settle()
    expect(await about(ben, page.id)).toMatchObject([
      { kind: 'mention', excerpt: 'Please check, @Ben', author: { user: { id: t.owner.id }, agent: false } },
    ])
    expect((await stranger.ok<NotificationList>('GET', '/notifications')).items).toEqual([])
    expect(await about(t.owner, page.id)).toEqual([])
    // A later change announces only what is new.
    await t.owner.ok('POST', `/pages/${page.id}/edits`, {
      operations: [{ op: 'append', blocks: [block('New: ', ben)] }],
    })
    await t.app.settle()
    expect((await about(ben, page.id)).map((n) => n.excerpt)).toEqual(['New: @Ben', 'Please check, @Ben'])
  })

  it('says that an agent did it, for blocks and for rows of a database too', async () => {
    const token = await t.owner.token('write')
    const database = await t.owner.ok<Database>('POST', '/databases', {
      spaceId: t.spaceId,
      parentId: null,
      title: 'Tasks',
    })
    const reply = await t.app.http.inject({
      method: 'POST',
      url: '/api/v1/pages',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        spaceId: t.spaceId,
        parentId: database.id,
        title: 'Hand-over',
        blocks: [block('Yours: ', ben)],
      }),
    })
    expect(reply.statusCode).toBe(200)
    await t.app.settle()
    expect(await about(ben, reply.json<Page>().id)).toMatchObject([{ kind: 'mention', author: { agent: true } }])
  })

  it('finds the mentions of very long content', async () => {
    const markdown = `${'Some words of a long report.\n\n'.repeat(6000)}First ${mention(ben)}\n\nSecond ${mention(ben)}`
    const page = await t.page('Long report', null, { markdown })
    await t.app.settle()
    expect(await about(ben, page.id)).toMatchObject([
      { kind: 'mention', excerpt: 'First @Ben', author: { user: { id: t.owner.id } } },
    ])
    await t.owner.ok('POST', `/pages/${page.id}/edits`, {
      operations: [{ op: 'append', blocks: [{ type: 'paragraph', content: 'More' }] }],
    })
    await t.app.settle()
    expect(await about(ben, page.id)).toHaveLength(1)
  })

  it('stays silent for copies, pages from templates and rows from CSV', async () => {
    const database = await t.owner.ok<Database>('POST', '/databases', {
      spaceId: t.spaceId,
      parentId: null,
      title: 'Meetings',
    })
    const template = await t.owner.ok<{ id: string }>('POST', `/databases/${database.id}/templates`, {
      title: 'Weekly',
    })
    await t.owner.ok('POST', `/pages/${template.id}/edits`, {
      operations: [{ op: 'append', blocks: [block('Minutes: ', ben)] }],
    })
    await t.app.settle()
    const row = await t.owner.ok<Page>('POST', '/pages', {
      spaceId: t.spaceId,
      parentId: database.id,
      title: 'Monday',
      templateId: template.id,
    })
    const copy = await t.owner.ok<Page>('POST', `/pages/${row.id}/duplicate`, {})
    const csv = await t.app.http.inject({
      method: 'POST',
      url: `/api/v1/databases/${database.id}/import`,
      headers: { cookie: t.owner.cookie, 'x-csrf-token': t.owner.csrfToken, 'content-type': 'text/csv' },
      payload: `Name\n"${mention(ben)}"\n`,
    })
    expect(csv.statusCode).toBe(200)
    await t.app.settle()
    const { items } = await ben.ok<NotificationList>('GET', '/notifications?limit=100')
    const quiet = [row.id, copy.id, csv.json<{ rows: { pageId: string }[] }>().rows[0]!.pageId]
    expect(items.filter((n) => quiet.includes(n.page?.id ?? ''))).toEqual([])
  })
})
