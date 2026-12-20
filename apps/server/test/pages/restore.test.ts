import type { AccessInfo, Page, TreeNode } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { newIds } from '../../src/core/ids.ts'
import type { TestUser } from '../harness.ts'
import { full, role, type TreeTest, treeTest } from './helpers.ts'

describe('restoring pages', () => {
  let t: TreeTest
  let editor: TestUser
  let reader: TestUser
  let admin: TestUser
  beforeAll(async () => {
    t = await treeTest({ real: true })
    editor = await t.app.user('Editor')
    reader = await t.app.user('Reader')
    admin = await t.app.user('Administrator', { admin: true })
    await t.owner.ok('PUT', `/spaces/${t.spaceId}/grants`, {
      grants: [full(t.owner.id), role(editor.id, 'edit'), role(reader.id, 'view')],
    })
  })
  afterAll(() => t.close())

  const status = async (user: TestUser, pageId: string) => (await user.request('GET', `/pages/${pageId}`)).status
  /** Where the rights on a page come from, and the role of each person. */
  const accessOf = async (pageId: string) => {
    const { source, grants } = await t.owner.ok<AccessInfo>('GET', `/pages/${pageId}/grants`)
    return { from: source.kind, roles: grants.map((grant) => `${grant.name} ${grant.role}`).sort() }
  }
  /** A page that only the owner and the editor may see, with a page below it and one below that. */
  const secretTree = async () => {
    const secret = await t.page('Secret')
    const child = await t.page('Salaries', secret.id)
    const below = await t.page('This year', child.id)
    await t.owner.ok('PUT', `/pages/${secret.id}/grants`, { grants: [full(t.owner.id), role(editor.id, 'edit')] })
    return { secret, child, below }
  }

  it('shows a page that comes back without its restricted parent to nobody who could not see it before', async () => {
    const { secret, child, below } = await secretTree()
    expect(await status(reader, child.id)).toBe(404)
    await editor.ok('DELETE', `/pages/${secret.id}`)
    const restored = await editor.ok<Page>('POST', `/pages/${child.id}/restore`)
    expect(restored).toMatchObject({ parentId: null, restricted: true, deletedAt: null })
    for (const { id } of [child, below]) {
      expect(await status(reader, id)).toBe(404)
      expect(await status(editor, id)).toBe(200)
      expect(await status(t.owner, id)).toBe(200)
    }
    expect(await accessOf(child.id)).toEqual({ from: 'self', roles: ['Editor edit', 'Owner full'] })
    expect((await accessOf(below.id)).from).toBe('page')
    expect(await t.level(reader)).not.toContain('Salaries')

    // Also when the parent is gone for good, or comes back as well.
    await t.owner.ok('POST', `/pages/${secret.id}/restore`)
    expect(await status(reader, child.id)).toBe(404)
    expect(await status(reader, secret.id)).toBe(404)
    await t.owner.ok('DELETE', `/pages/${secret.id}`)
    await admin.ok('DELETE', `/pages/${secret.id}/permanently`)
    expect(await status(reader, child.id)).toBe(404)
    expect(await status(editor, child.id)).toBe(200)
  })

  it('does so for a page whose rights come from further up, and tells open clients', async () => {
    const { secret, child, below } = await secretTree()
    await editor.ok('DELETE', `/pages/${child.id}`)
    const changed: unknown[] = []
    const off = t.app.ctx.bus.on('access.changed', (event) => void changed.push(event.data))
    await editor.ok('POST', `/pages/${below.id}/restore`)
    await t.app.ctx.bus.idle()
    off()
    expect(await status(reader, below.id)).toBe(404)
    expect(await status(editor, below.id)).toBe(200)
    expect(changed).toEqual([{ targetIds: [below.id, secret.id], userIds: null }])
  })

  it('leaves the rights alone when the page returns to its place or had them from the space', async () => {
    const { child } = await secretTree()
    await editor.ok('DELETE', `/pages/${child.id}`)
    expect(await editor.ok<Page>('POST', `/pages/${child.id}/restore`)).toMatchObject({ restricted: false })
    expect(await status(reader, child.id)).toBe(404)

    const open = await t.page('Open')
    const openChild = await t.page('Open child', open.id)
    await editor.ok('DELETE', `/pages/${open.id}`)
    expect(await editor.ok<Page>('POST', `/pages/${openChild.id}/restore`)).toMatchObject({
      restricted: false,
      parentId: null,
    })
    expect(await status(reader, openChild.id)).toBe(200)
  })

  it('brings back exactly what was deleted together', async () => {
    const top = await t.page('Top')
    const first = await t.page('First', top.id)
    const second = await t.page('Second', top.id)
    const below = await t.page('Below second', second.id)
    await t.owner.ok('DELETE', `/pages/${first.id}`)
    await t.owner.ok('DELETE', `/pages/${top.id}`)
    await t.owner.ok('POST', `/pages/${second.id}/restore`)
    expect(await status(reader, below.id)).toBe(200)
    expect(await t.owner.ok<Page>('GET', `/pages/${top.id}`)).toMatchObject({ deletedAt: expect.any(String) })
    await t.owner.ok('POST', `/pages/${top.id}/restore`)
    const nodes = await t.owner.ok<TreeNode[]>('GET', `/spaces/${t.spaceId}/tree?parentId=${top.id}`)
    expect(nodes).toEqual([])
    expect(await t.owner.ok<Page>('GET', `/pages/${first.id}`)).toMatchObject({ deletedAt: expect.any(String) })
  })

  it('brings back a large tree right after it was deleted, without holding up everybody else', async () => {
    const COUNT = 20_000
    const parent = await t.page('Large')
    await sql`insert into pages (id, space_id, parent_id, position, title, access_root)
      select i.id, ${t.spaceId}::uuid, ${parent.id}::uuid, 'a' || lpad(i.n::text, 8, '0') || '1', 'Page ' || i.n,
        ${t.spaceId}::uuid from unnest(${newIds(COUNT)}::uuid[]) with ordinality as i(id, n)`.execute(t.app.ctx.db)
    // The statistics are as they were before the deletion, as in a running installation.
    await sql`analyze pages`.execute(t.app.ctx.db)
    await t.owner.ok('DELETE', `/pages/${parent.id}`)
    const start = performance.now()
    await t.owner.ok('POST', `/pages/${parent.id}/restore`)
    // Below a second; it was 20 seconds when the time grew with the square of the number.
    expect(performance.now() - start).toBeLessThan(6000)
    const { rows } = await sql<{ n: number }>`select count(*)::int as n from pages
      where parent_id = ${parent.id}::uuid and deleted_at is null and deleted_root is null`.execute(t.app.ctx.db)
    expect(rows[0]!.n).toBe(COUNT)
  }, 60_000)
})
