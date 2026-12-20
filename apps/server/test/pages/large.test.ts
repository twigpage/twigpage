import { type RawBuilder, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TestUser } from '../harness.ts'
import { type TreeTest, treeTest } from './helpers.ts'

const PAGES = 20_000
const PEOPLE = 200

/** A large installation: some 20,000 pages, 200 people with visits, favourites and notifications. */
describe('a large space', () => {
  let t: TreeTest
  let reader: TestUser
  /** May see one page deep in the tree and nothing else. */
  let guest: TestUser
  let trash: string
  beforeAll(async () => {
    t = await treeTest({ real: true })
    reader = await t.app.user('Reader')
    const { db } = t.app.ctx
    await db
      .insertInto('grants')
      .values({ target_id: t.spaceId, subject_kind: 'user', subject_id: reader.id, role: 'view' })
      .execute()
    await t.page('Top')
    guest = await t.app.user('Guest')
    trash = (await t.page('Old project')).id
    // 100 top pages, 10 below each, the others one level deeper; one tree of 500 pages that goes to the trash.
    // The ids follow from the numbers: looking every parent up takes half a minute.
    const id = (n: RawBuilder<unknown>) =>
      sql`overlay(overlay(md5('page ' || (${n})) placing '4' from 13) placing 'a' from 17)::uuid`
    await sql`with placed as (select n, case when n <= 100 then null
          when n <= 1100 then ${id(sql`(n - 101) % 100 + 1`)}
          when n <= 1600 then ${trash}::uuid
          else ${id(sql`(n - 1601) % 1000 + 101`)} end as parent_id
        from generate_series(1, ${PAGES}) n)
      insert into pages (id, space_id, parent_id, position, title, access_root)
        select ${id(sql`n`)}, ${t.spaceId}::uuid, parent_id, 'b' || lpad(n::text, 6, '0'), 'Page ' || n,
          ${t.spaceId}::uuid from placed`.execute(db)
    await sql`insert into users (id, issuer, subject, name)
      select gen_random_uuid(), 'x', 'p' || n, 'Person ' || n from generate_series(1, ${PEOPLE}) n`.execute(db)
    await sql`insert into notifications (id, user_id, kind, page_id)
      select gen_random_uuid(), u.id, 'page_changed', p.id from users u
        cross join lateral (select id from pages where id <> u.id order by id limit 1000) p`.execute(db)
    await sql`insert into page_visits (user_id, page_id)
      select u.id, p.id from users u cross join lateral (select id from pages where id <> u.id order by id limit 500) p`.execute(
      db,
    )
    const { rows } = await sql<{ id: string }>`update pages set restricted = true, access_root = id
      where title = 'Page 15000' returning id`.execute(db)
    await db
      .insertInto('grants')
      .values({ target_id: rows[0]!.id, subject_kind: 'user', subject_id: guest.id, role: 'view' })
      .execute()
    await sql`analyze`.execute(db)
  }, 120_000)
  afterAll(() => t.close())

  const timed = async <T>(run: () => Promise<T>): Promise<[number, T]> => {
    const start = performance.now()
    const result = await run()
    return [performance.now() - start, result]
  }

  it('shows the first level of the tree quickly', async () => {
    for (const [user, count] of [
      [t.owner, 102],
      [reader, 102],
      [guest, 1],
    ] as const) {
      await user.ok('GET', `/spaces/${t.spaceId}/tree`)
      const [time, nodes] = await timed(() => user.ok<unknown[]>('GET', `/spaces/${t.spaceId}/tree`))
      expect(nodes).toHaveLength(count)
      expect(time).toBeLessThan(150)
      const [together, levels] = await timed(() =>
        user.ok<{ pages: unknown[] }[]>('GET', `/tree?spaceIds=${t.spaceId}`),
      )
      expect(levels.map((level) => level.pages)).toEqual([nodes])
      expect(together).toBeLessThan(150)
      const [listed, spaces] = await timed(() => user.ok<unknown[]>('GET', '/spaces'))
      expect(spaces).toHaveLength(1)
      expect(listed).toBeLessThan(150)
    }
  })

  it('shows a full trash quickly', async () => {
    const { db } = t.app.ctx
    // A thousand pages without pages below them, deleted one by one.
    await sql`update pages set deleted_at = now(), deleted_root = id where title ~ '^Page 19[0-9]{3}$'`.execute(db)
    await sql`analyze pages`.execute(db)
    await t.owner.ok('GET', '/trash')
    const [time, items] = await timed(() => t.owner.ok<{ pageCount: number }[]>('GET', '/trash'))
    expect(items).toHaveLength(500)
    expect(items.every((item) => item.pageCount === 1)).toBe(true)
    expect(time).toBeLessThan(300)
  })

  it('deletes a large tree for good without holding up everybody else', async () => {
    await t.owner.ok('DELETE', `/pages/${trash}`)
    const admin = await t.app.user('Administrator', { admin: true })
    const [purged] = await timed(() => admin.ok('DELETE', `/pages/${trash}/permanently`))
    expect(purged).toBeLessThan(3000)
  })

  it('has an index for every reference to a page or a comment thread', async () => {
    // Deleting a page looks for rows that refer to it. The sites of an installation are a handful.
    const { rows } = await sql<{ reference: string }>`
      select c.conrelid::regclass || '.' || a.attname as reference from pg_constraint c
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
      where c.contype = 'f' and c.confrelid in ('pages'::regclass, 'comment_threads'::regclass, 'databases'::regclass)
        and c.conrelid <> 'publish_sites'::regclass
        and not exists (select 1 from pg_index i where i.indrelid = c.conrelid and i.indkey[0] = c.conkey[1]
          and (i.indpred is null or pg_get_expr(i.indpred, i.indrelid) = format('(%I IS NOT NULL)', a.attname)))
      order by 1`.execute(t.app.ctx.db)
    expect(rows.map((row) => row.reference)).toEqual([])
  })
})
