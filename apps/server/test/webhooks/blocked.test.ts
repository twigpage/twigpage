import type { CreatedWebhook, Page } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { openWrite } from '../open-write.ts'

describe('webhooks when events are held up', () => {
  let app: TestApp
  let owner: TestUser
  let spaceId: string
  beforeAll(async () => {
    app = await createTestApp()
    owner = await app.user('Owner')
    spaceId = await app.space({ [owner.id]: 'full' })
  })
  afterAll(() => app.close())

  it('delivers as soon as an older transaction has ended', async () => {
    const { body: hook } = await owner.request<CreatedWebhook>('POST', '/webhooks', {
      name: 'Waiting',
      url: 'https://hooks.example.com/waiting',
      events: ['page.created'],
    })
    await app.settle()
    const end = await openWrite(app)
    const page = await owner.ok<Page>('POST', '/pages', { spaceId, title: 'Meanwhile' })
    const settled = app.settle()
    await new Promise((resolve) => setTimeout(resolve, 1500))
    await end()
    await settled
    const rows = await app.ctx.db
      .selectFrom('webhook_deliveries')
      .select('body')
      .where('webhook_id', '=', hook.id)
      .execute()
    expect(rows.map((row) => (row.body as { page: { id: string } }).page.id)).toEqual([page.id])
    await owner.ok('DELETE', `/webhooks/${hook.id}`)
  })

  it('leaves out an event that cannot be handled and delivers the others', async () => {
    const page = (title: string) => owner.ok<Page>('POST', '/pages', { spaceId, title })
    const failing = await page('Failing')
    const { body: hook } = await owner.request<CreatedWebhook>('POST', '/webhooks', {
      name: 'Hook',
      url: 'https://hooks.example.com/in',
      events: ['page.created', 'page.updated'],
    })
    await app.settle()
    await sql`create function refuse() returns trigger language plpgsql as ${sql.lit(
      `begin if new.body->'page'->>'id' = '${failing.id}' then raise exception 'refused'; end if; return new; end`,
    )}`.execute(app.ctx.db)
    await sql`create trigger refuse before insert on webhook_deliveries for each row execute function refuse()`.execute(
      app.ctx.db,
    )
    const before = await page('Before')
    await owner.ok('PATCH', `/pages/${failing.id}`, { title: 'Still failing' })
    const after = await page('After')
    await app.settle()
    const rows = await app.ctx.db
      .selectFrom('webhook_deliveries')
      .select('body')
      .where('webhook_id', '=', hook.id)
      .orderBy('event_seq')
      .execute()
    const pages = rows.map((row) => (row.body as { page: { id: string } }).page.id)
    expect(pages).toEqual([before.id, after.id])
  })
})
