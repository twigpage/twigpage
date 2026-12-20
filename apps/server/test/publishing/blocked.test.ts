import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openWrite } from '../open-write.ts'
import { type PublishTest, paragraph, publishTest } from './support.ts'

describe('publishing when events are held up', () => {
  let t: PublishTest
  beforeAll(async () => {
    t = await publishTest()
  })
  afterAll(() => t.close())

  const wanted = async (siteId: string) => {
    const row = await t.app.ctx.db
      .selectFrom('publish_sites')
      .select('wanted')
      .where('id', '=', siteId)
      .executeTakeFirstOrThrow()
    return Number(row.wanted)
  }

  it('publishes as soon as an older transaction has ended', async () => {
    const root = await t.page('Waiting', null, [paragraph('One')])
    const site = await t.site(root.id, { name: 'Waiting', target: { kind: 'folder', path: 'waiting' } })
    await t.publish()
    const before = await wanted(site.id)
    const end = await openWrite(t.app)
    await t.admin.ok('PATCH', `/pages/${root.id}`, { title: 'New title' })
    const settled = t.app.settle()
    await new Promise((resolve) => setTimeout(resolve, 1500))
    await end()
    await settled
    expect(await wanted(site.id)).toBe(before + 1)
  })

  it('leaves out an event that cannot be handled and goes on with the others', async () => {
    const roots = [await t.page('First', null, [paragraph('One')]), await t.page('Second', null, [paragraph('Two')])]
    const sites = [
      await t.site(roots[0]!.id, { name: 'First', target: { kind: 'folder', path: 'first' } }),
      await t.site(roots[1]!.id, { name: 'Second', target: { kind: 'folder', path: 'second' } }),
    ]
    await t.publish()
    const before = [await wanted(sites[0]!.id), await wanted(sites[1]!.id)]
    await sql`create function refuse() returns trigger language plpgsql as ${sql.lit(
      `begin if new.id = '${sites[0]!.id}' and new.wanted > old.wanted then raise exception 'refused'; end if; return new; end`,
    )}`.execute(t.app.ctx.db)
    await sql`create trigger refuse before update on publish_sites for each row execute function refuse()`.execute(
      t.app.ctx.db,
    )
    for (const root of roots) await t.admin.ok('PATCH', `/pages/${root.id}`, { title: 'New title' })
    await t.publish()
    expect(await wanted(sites[0]!.id)).toBe(before[0])
    expect(await wanted(sites[1]!.id)).toBeGreaterThan(before[1]!)
  })
})
