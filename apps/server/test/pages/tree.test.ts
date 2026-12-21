import type { Page, TreeNode } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type TreeTest, treeTest } from './helpers.ts'

describe('page tree', () => {
  let t: TreeTest
  beforeAll(async () => {
    t = await treeTest()
  })
  afterAll(() => t.close())

  it('creates pages in order and places them before and after siblings', async () => {
    const space = await t.app.space({ [t.owner.id]: 'full' })
    const make = (title: string, extra: object = {}) =>
      t.owner.ok<Page>('POST', '/pages', { spaceId: space, title, ...extra })
    const b = await make('B')
    const d = await make('D')
    await make('A', { after: null })
    await make('C', { after: b.id })
    await make('E', { before: null })
    await make('B2', { before: d.id })
    expect(await t.level(t.owner, null, space)).toEqual(['A', 'B', 'C', 'B2', 'D', 'E'])
    const wrong = await t.owner.request('POST', '/pages', { spaceId: space, title: 'X', after: t.spaceId })
    expect(wrong.status).toBe(400)
  })

  it('lists children with hasChildren and opens the path to a page', async () => {
    const root = await t.page('Root')
    const child = await t.page('Child', root.id)
    const grandchild = await t.page('Grandchild', child.id)
    const nodes = await t.owner.ok<TreeNode[]>('GET', `/spaces/${t.spaceId}/tree?parentId=${root.id}`)
    expect(nodes).toEqual([
      {
        id: child.id,
        spaceId: t.spaceId,
        parentId: root.id,
        kind: 'page',
        title: 'Child',
        icon: null,
        hasChildren: true,
        role: 'full',
        restricted: false,
      },
    ])
    const path = await t.owner.ok<TreeNode[]>('GET', `/pages/${grandchild.id}/path`)
    expect(path.map((n) => n.title)).toEqual(['Root', 'Child'])
    const page = await t.owner.ok<Page>('GET', `/pages/${grandchild.id}`)
    expect(page.breadcrumbs.map((b) => b.title)).toEqual(['Root', 'Child'])
    expect(page.parentId).toBe(child.id)
  })

  it('accepts only gradients, uploaded files and https addresses as covers', async () => {
    const page = await t.page('Cover')
    const fileRef = 'tp-file:01a280ea-e3f4-7b5a-b7d9-06cedb6f1b89'
    for (const cover of ['gradient:3', fileRef, 'https://images.example.com/a.jpg', null]) {
      const changed = await t.owner.ok<Page>('PATCH', `/pages/${page.id}`, { cover })
      expect(changed.cover).toBe(cover)
    }
    const refused = [
      'http://images.example.com/a.jpg',
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
      'https://example.com/a.jpg") , url("https://example.com/b',
      'gradient:x',
      'tp-file:../secret',
      `https://example.com/${'a'.repeat(500)}`,
    ]
    for (const cover of refused)
      expect((await t.owner.request('PATCH', `/pages/${page.id}`, { cover })).status, cover).toBe(400)
    // Callers inside the server, such as imports, meet the same rule.
    const { updatePage } = await import('../../src/pages/service.ts')
    await expect(
      t.app.ctx.transaction(t.owner.actor, (tx) => updatePage(tx, page.id, { cover: 'http://example.com/x.png' })),
    ).rejects.toMatchObject({ code: 'bad_request' })
  })

  it('keeps the old title in the property log, one entry per burst', async () => {
    const page = await t.page('First')
    await t.owner.ok('PATCH', `/pages/${page.id}`, { title: 'Second' })
    await t.owner.ok('PATCH', `/pages/${page.id}`, { title: 'Third' })
    const other = await t.app.user('Other')
    await t.app.ctx.db
      .insertInto('grants')
      .values({ target_id: t.spaceId, subject_kind: 'user', subject_id: other.id, role: 'edit' })
      .execute()
    await other.ok('PATCH', `/pages/${page.id}`, { title: 'Fourth' })
    const log = await t.app.ctx.db
      .selectFrom('property_log')
      .select(['old_value', 'new_value', 'actor_id'])
      .where('page_id', '=', page.id)
      .orderBy('at')
      .execute()
    expect(log).toEqual([
      { old_value: 'First', new_value: 'Third', actor_id: t.owner.id },
      { old_value: 'Third', new_value: 'Fourth', actor_id: other.id },
    ])
    // A burst ends after a minute.
    await t.app.ctx.db
      .updateTable('property_log')
      .set({ at: new Date(Date.now() - 120_000) })
      .where('page_id', '=', page.id)
      .execute()
    await other.ok('PATCH', `/pages/${page.id}`, { title: 'Fifth' })
    expect(
      await t.app.ctx.db.selectFrom('property_log').select('id').where('page_id', '=', page.id).execute(),
    ).toHaveLength(3)
    const final = await t.owner.ok<Page>('GET', `/pages/${page.id}`)
    expect(final.title).toBe('Fifth')
    expect(final.updatedBy.user?.id).toBe(other.id)
  })

  it('moves pages and refuses loops', async () => {
    const a = await t.page('MoveA')
    const b = await t.page('MoveB', a.id)
    const c = await t.page('MoveC', b.id)
    const loop = await t.owner.request('POST', `/pages/${a.id}/move`, { spaceId: t.spaceId, parentId: c.id })
    expect(loop.status).toBe(400)
    const self = await t.owner.request('POST', `/pages/${a.id}/move`, { spaceId: t.spaceId, parentId: a.id })
    expect(self.status).toBe(400)
    await t.owner.ok('POST', `/pages/${c.id}/move`, { spaceId: t.spaceId, parentId: a.id, after: null })
    expect(await t.level(t.owner, a.id)).toEqual(['MoveC', 'MoveB'])
    const other = await t.app.space({ [t.owner.id]: 'full' })
    await t.owner.ok('POST', `/pages/${a.id}/move`, { spaceId: other, parentId: null })
    const rows = await t.app.ctx.db
      .selectFrom('pages')
      .select(['space_id', 'access_root'])
      .where('id', 'in', [a.id, b.id, c.id])
      .execute()
    expect(rows.every((row) => row.space_id === other && row.access_root === other)).toBe(true)
    const wrongSpace = await t.owner.request('POST', `/pages/${b.id}/move`, { spaceId: t.spaceId, parentId: a.id })
    expect(wrongSpace.status).toBe(400)
  })

  it('moves the trash with nested deletions right', async () => {
    const parent = await t.page('TrashParent')
    const child = await t.page('TrashChild', parent.id)
    const early = await t.page('TrashEarly', parent.id)
    await t.owner.ok('DELETE', `/pages/${early.id}`)
    await t.owner.ok('DELETE', `/pages/${parent.id}`)
    const trash = await t.owner.ok<{ id: string; pageCount: number }[]>('GET', `/trash?spaceId=${t.spaceId}`)
    expect(trash.map((item) => [item.id, item.pageCount])).toEqual([
      [parent.id, 2],
      [early.id, 1],
    ])
    expect((await t.owner.request('GET', `/spaces/${t.spaceId}/tree?parentId=${parent.id}`)).status).toBe(404)
    expect(t.fakes.disconnected).toEqual(expect.arrayContaining([parent.id, child.id, early.id]))
    await t.owner.ok('POST', `/pages/${parent.id}/restore`)
    // The page deleted earlier stays in the trash.
    expect(await t.level(t.owner, parent.id)).toEqual(['TrashChild'])
    await t.owner.ok('POST', `/pages/${early.id}/restore`)
    expect(await t.level(t.owner, parent.id)).toEqual(['TrashChild', 'TrashEarly'])
  })

  it('records moving to the trash and restoring in the audit log, with title, count and space', async () => {
    const page = await t.page('Audited page')
    await t.page('Audited child', page.id)
    await t.owner.ok('DELETE', `/pages/${page.id}`)
    await t.app.ctx.db.updateTable('pages').set({ title: 'Renamed in the trash' }).where('id', '=', page.id).execute()
    await t.owner.ok('POST', `/pages/${page.id}/restore`)
    const audit = await t.app.ctx.db
      .selectFrom('audit_log')
      .select(['action', 'actor_id', 'data'])
      .where('target_id', '=', page.id)
      .orderBy('id')
      .execute()
    expect(audit).toEqual([
      {
        action: 'page.deleted',
        actor_id: t.owner.id,
        data: { name: 'Audited page', kind: 'page', pages: 2, spaceId: t.spaceId, space: 'Space' },
      },
      {
        action: 'page.restored',
        actor_id: t.owner.id,
        data: { name: 'Renamed in the trash', pages: 2, spaceId: t.spaceId, space: 'Space' },
      },
    ])
  })

  it('restores to the top level when the parent is gone', async () => {
    const parent = await t.page('GoneParent')
    const child = await t.page('GoneChild', parent.id)
    await t.owner.ok('DELETE', `/pages/${child.id}`)
    await t.owner.ok('DELETE', `/pages/${parent.id}`)
    const restored = await t.owner.ok<Page>('POST', `/pages/${child.id}/restore`)
    expect(restored.parentId).toBeNull()
    expect(restored.deletedAt).toBeNull()
    expect(await t.level(t.owner)).toContain('GoneChild')
    const notInTrash = await t.owner.request('POST', `/pages/${child.id}/restore`)
    expect(notInTrash.status).toBe(400)
  })

  it('deletes pages for good only from the trash and keeps their title, but no content, in the audit log', async () => {
    const page = await t.page('Purge me', null, { markdown: 'secret text' })
    const below = await t.page('Below', page.id)
    const admin = await t.app.user('Administrator', { admin: true })
    await t.app.ctx.db
      .insertInto('files')
      .values({
        id: '00000000-0000-7000-8000-000000000001',
        page_id: below.id,
        storage_key: 'k1',
        name: 'a.txt',
        mime: 'text/plain',
        size_bytes: 1,
        sha256: 'x',
      })
      .execute()
    expect((await admin.request('DELETE', `/pages/${page.id}/permanently`)).status).toBe(400)
    await t.owner.ok('DELETE', `/pages/${page.id}`)
    await admin.ok('DELETE', `/pages/${page.id}/permanently`)
    const left = await t.app.ctx.db.selectFrom('pages').select('id').where('id', 'in', [page.id, below.id]).execute()
    expect(left).toEqual([])
    const file = await t.app.ctx.db.selectFrom('files').select('unused_since').executeTakeFirstOrThrow()
    expect(file.unused_since).not.toBeNull()
    const audit = await t.app.ctx.db
      .selectFrom('audit_log')
      .select(['action', 'data'])
      .where('target_id', '=', page.id)
      .orderBy('id')
      .execute()
    expect(audit.map((entry) => entry.action)).toEqual(['page.deleted', 'page.purged'])
    // The title says what was deleted, also when the page is gone.
    expect(audit[1]!.data).toEqual({ name: 'Purge me', kind: 'page', pages: 2, spaceId: t.spaceId, space: 'Space' })
    expect(JSON.stringify(audit)).not.toContain('secret text')
    const listed = await admin.ok('GET', `/admin/audit?targetId=${page.id}`)
    expect(listed.items.map((entry: { targetName: string }) => entry.targetName)).toEqual(['Purge me', 'Purge me'])
    expect((await t.owner.request('GET', `/pages/${page.id}`)).status).toBe(404)
  })

  it('duplicates a subtree and points links between copies to the copies', async () => {
    const top = await t.page('Dup')
    const child = await t.page('DupChild', top.id)
    await t.app.ctx.transaction(t.owner.actor, async (tx) => {
      await t.app.ctx.docs.create(tx, top.id, { markdown: `see [[${child.id}]]` })
    })
    const copy = await t.owner.ok<Page>('POST', `/pages/${top.id}/duplicate`, { withChildren: true })
    expect(copy.title).toBe('Dup (copy)')
    const [copiedChild] = await t.owner.ok<TreeNode[]>('GET', `/spaces/${t.spaceId}/tree?parentId=${copy.id}`)
    expect(copiedChild?.title).toBe('DupChild')
    expect(t.fakes.text(copy.id)).toBe(`see [[${copiedChild!.id}]]`)
    const level = await t.level(t.owner)
    expect(level.indexOf('Dup (copy)')).toBe(level.indexOf('Dup') + 1)
  })

  it('finds pages by source id and lists backlinks it may see', async () => {
    const target = await t.page('Target')
    const source = await t.page('Source', null, { markdown: `[[${target.id}]]` })
    await t.app.ctx.db
      .updateTable('pages')
      .set({ source_system: 'import', source_id: 'abc' })
      .where('id', '=', target.id)
      .execute()
    const found = await t.owner.ok<Page>('GET', '/pages/by-source/abc')
    expect(found.id).toBe(target.id)
    expect((await t.owner.request('GET', '/pages/by-source/nope')).status).toBe(404)
    // Ids in old links have no dashes, and a page can have more than one.
    const uuid = '0a1b2c3d-0000-4000-8000-00000000000f'
    await t.app.ctx.db
      .insertInto('import_items')
      .values({ source_system: 'import', kind: 'alias', source_id: uuid, page_id: target.id })
      .execute()
    for (const id of [uuid, uuid.replaceAll('-', ''), uuid.toUpperCase()])
      expect((await t.owner.ok<Page>('GET', `/pages/by-source/${id}`)).id).toBe(target.id)
    const stranger = await t.app.user('Stranger')
    expect((await stranger.request('GET', `/pages/by-source/${uuid}`)).status).toBe(404)
    const links = await t.owner.ok<{ page: { id: string } }[]>('GET', `/pages/${target.id}/backlinks`)
    expect(links.map((l) => l.page.id)).toEqual([source.id])
  })
})

describe('page tree with the real services', () => {
  let t: TreeTest
  beforeAll(async () => {
    t = await treeTest({ real: true })
  })
  afterAll(() => t.close())

  it('duplicates content and points links and mentions between copies to the copies', async () => {
    const top = await t.page('Real top')
    const child = await t.page('Real child', top.id)
    const outside = await t.page('Real outside')
    await t.owner.ok('POST', `/pages/${top.id}/edits`, {
      operations: [
        {
          op: 'append',
          blocks: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'see ', styles: {} },
                { type: 'pageMention', props: { pageId: child.id, blockId: '' } },
                { type: 'link', href: `/p/${outside.id}`, content: [{ type: 'text', text: 'outside', styles: {} }] },
              ],
            },
          ],
        },
      ],
    })
    await t.app.ctx.docs.flush()
    const copy = await t.owner.ok<Page>('POST', `/pages/${top.id}/duplicate`, { withChildren: true })
    const [copiedChild] = await t.owner.ok<TreeNode[]>('GET', `/spaces/${t.spaceId}/tree?parentId=${copy.id}`)
    await t.app.ctx.docs.flush()
    const blocks = JSON.stringify(await t.app.ctx.docs.blocks(copy.id))
    expect(blocks).toContain(copiedChild!.id)
    expect(blocks).not.toContain(child.id)
    expect(blocks).toContain(outside.id)
    const backlinks = await t.owner.ok<{ page: { id: string } }[]>('GET', `/pages/${copiedChild!.id}/backlinks`)
    expect(backlinks.map((b) => b.page.id)).toEqual([copy.id])
  })

  it('lists backlinks for every way to link to a page', async () => {
    const target = await t.page('Much linked')
    const hex = target.id.replaceAll('-', '')
    const link = (href: string) => ({
      type: 'paragraph',
      content: [{ type: 'link', href, content: [{ type: 'text', text: 'there', styles: {} }] }],
    })
    const forms: Record<string, unknown> = {
      editor: link(`tp-page:${target.id}`),
      block: link(`tp-page:${target.id}#some-block`),
      address: link(`https://wiki.example.com/p/${target.id}`),
      slug: link(`https://wiki.example.com/p/much-linked-${hex}?view=1`),
      titled: link(`https://wiki.example.com/p/much-linked-${target.id}?view=1#some-block`),
      // Only the id counts: the title may be an older one, and may hold something that looks like an id itself.
      renamed: link(`/p/the-title-of-last-year-${target.id}`),
      idInTitle: link(`/p/import-0190a1b2-aaaa-7bbb-8ccc-ddddeeeeffff-${target.id}`),
      card: { type: 'bookmark', props: { url: `https://wiki.example.com/p/${target.id}` } },
      mention: { type: 'paragraph', content: [{ type: 'pageMention', props: { pageId: target.id, blockId: '' } }] },
    }
    for (const [title, block] of Object.entries(forms)) {
      const page = await t.page(title)
      await t.owner.ok('POST', `/pages/${page.id}/edits`, { operations: [{ op: 'append', blocks: [block] }] })
    }
    const other = await t.page('other')
    await t.owner.ok('POST', `/pages/${other.id}/edits`, {
      operations: [
        {
          op: 'append',
          blocks: [
            link(`https://example.com/${target.id}`),
            link(`tp-page:${target.id}0`),
            // The id must end the address: this is a page whose title starts with the id of another one.
            link(`/p/${target.id}-0190a1b2-aaaa-7bbb-8ccc-ddddeeeeffff`),
            link(`/p/${target.id}-notes`),
          ],
        },
      ],
    })
    await t.app.settle()
    const links = await t.owner.ok<{ page: { title: string } }[]>('GET', `/pages/${target.id}/backlinks`)
    expect(links.map((l) => l.page.title).sort()).toEqual(Object.keys(forms).sort())
  })

  it('creates, trashes, restores and purges pages with real documents', async () => {
    const page = await t.page('Real page', null, { markdown: '# Hello\n\nSome text' })
    const content = await t.owner.ok<{ markdown?: string }>('GET', `/pages/${page.id}/content?format=markdown`)
    expect(JSON.stringify(content)).toContain('Some text')
    await t.owner.ok('DELETE', `/pages/${page.id}`)
    expect((await t.owner.request('GET', `/pages/${page.id}/content`)).status).toBe(404)
    await t.owner.ok('POST', `/pages/${page.id}/restore`)
    await t.owner.ok('DELETE', `/pages/${page.id}`)
    const admin = await t.app.user('Administrator', { admin: true })
    await admin.ok('DELETE', `/pages/${page.id}/permanently`)
    expect((await t.owner.request('GET', `/pages/${page.id}`)).status).toBe(404)
  })
})
