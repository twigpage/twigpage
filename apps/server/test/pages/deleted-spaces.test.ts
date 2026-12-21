import type { AuditEntry, DeletedSpace, QueryResult, Space } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { newId } from '../../src/core/ids.ts'
import { remindVerifications } from '../../src/notifications/producers.ts'
import { download } from '../files/support.ts'
import type { TestUser } from '../harness.ts'
import { full, type TreeTest, treeTest } from './helpers.ts'
import { type World, worldOf } from './world.ts'

const DAY = 86_400_000

describe('deleted spaces', () => {
  let t: TreeTest
  let admin: TestUser
  let reader: TestUser
  let outsider: TestUser

  beforeAll(async () => {
    t = await treeTest({ real: true })
    admin = await t.app.user('Administrator', { admin: true })
    reader = await t.app.user('Reader')
    outsider = await t.app.user('Outsider')
  })
  afterAll(() => t.close())

  const list = () => admin.ok<DeletedSpace[]>('GET', '/admin/deleted-spaces')
  const entry = async (id: string) => (await list()).find((space) => space.id === id)
  const restore = (id: string) => admin.ok<Space>('POST', `/admin/deleted-spaces/${id}/restore`)
  const remove = (world: { spaceId: string; name: string }) =>
    t.owner.ok('DELETE', `/spaces/${world.spaceId}?confirm=${encodeURIComponent(world.name)}`)
  const purge = (id: string, name: string, as = admin) =>
    as.request('DELETE', `/admin/deleted-spaces/${id}?confirm=${encodeURIComponent(name)}`)
  const emptySpace = async (name: string) => {
    const spaceId = await t.app.space({ [t.owner.id]: 'full', [reader.id]: 'view' }, name)
    return { spaceId, name }
  }

  /** Reads that are never the same twice, or have nothing to do with pages. */
  const SKIPPED = ['/auth/login', '/auth/callback', '/events', '/openapi.json', '/instance', '/me', '/admin/users']

  /** What a person gets from every route that reads, with the ids of the space in every place. Address → answer. */
  async function everything(user: TestUser, w: World): Promise<Map<string, string>> {
    const { file, ownFile, thread, comment, view, version, ...pages } = w.ids
    const pageIds = [...Object.values(pages), w.linking.id, w.other.id, w.otherRow]
    const ids = [w.spaceId, ...pageIds, file, ownFile, thread, comment, view, version]
    // Only these kinds of id fit there. A route that is not listed gets every id.
    const fitting: Record<string, string[]> = {
      pages: pageIds,
      databases: [w.ids.page, w.ids.database, w.other.id],
      files: [file, ownFile],
      spaces: [w.spaceId],
      threads: [thread],
      versions: [version],
    }
    const paths = new Set<string>()
    for (const route of t.app.routes) {
      const path = route.url.replace('/api/v1', '')
      if (route.method !== 'GET' || path === route.url || SKIPPED.includes(path)) continue
      const addresses = path.includes(':')
        ? (fitting[path.split('/')[1]!] ?? ids).map((id) =>
            path.replace(':name', w.fileName).replace(/:(?!name)\w+/g, id),
          )
        : [path]
      for (const address of addresses) paths.add(address)
    }
    for (const id of pageIds) paths.add(`/spaces/${w.spaceId}/tree?parentId=${id}`)
    for (const path of [
      `/search?q=${w.word}`,
      `/search?q=${w.word}&spaceId=${w.spaceId}`,
      `/search/titles?q=${w.word}`,
    ])
      paths.add(path)
    paths.add(`/trash?spaceId=${w.spaceId}`)
    paths.add(`/tree?spaceIds=${w.spaceId}`)
    const answers = new Map<string, string>()
    const read = async (path: string) => {
      const response = await download(t.app, user, path)
      answers.set(path, `${response.statusCode} ${response.body}`)
    }
    const waiting = [...paths]
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (let path = waiting.pop(); path; path = waiting.pop()) await read(path)
      }),
    )
    for (const id of [w.ids.database, w.other.id])
      for (const what of ['query', 'summary']) {
        const reply = await user.request('POST', `/databases/${id}/${what}`, {})
        answers.set(`POST /databases/${id}/${what}`, `${reply.status} ${JSON.stringify(reply.body)}`)
      }
    return new Map([...answers].sort(([a], [b]) => (a < b ? -1 : 1)))
  }

  const naming = (answers: Map<string, string>, word: string) =>
    [...answers].filter(([, answer]) => answer.toLowerCase().includes(word.toLowerCase())).map(([path]) => path)

  it('are invisible everywhere, and come back exactly as they were', async () => {
    const w = await worldOf(t, reader)
    const people = [t.owner, reader, admin]
    const before = await Promise.all(people.map((user) => everything(user, w)))
    // The check would mean nothing if these answers did not name the pages while the space is there.
    for (const path of [
      `/pages/${w.ids.page}`,
      `/pages/${w.ids.page}/content`,
      `/pages/${w.ids.page}/threads`,
      `/pages/${w.ids.page}/versions`,
      `/pages/${w.ids.row}/row`,
      `/databases/${w.ids.database}`,
      `/databases/${w.ids.database}/export.csv`,
      `/threads/${w.ids.thread}`,
      `/search?q=${w.word}`,
      `/search/titles?q=${w.word}`,
      `/spaces/${w.spaceId}/tree`,
      '/me/favorites',
      '/me/recent',
      `/tree?spaceIds=${w.spaceId}`,
    ])
      expect(naming(before[1]!, w.word), path).toContain(path)
    expect(naming(before[1]!, w.word)).toContain('/notifications')
    expect(before[1]!.get(`/files/${w.ids.file}`)).toMatch(/^200 /)
    expect(naming(before[1]!, w.ids.row)).toContain(`POST /databases/${w.other.id}/query`)

    await remove(w)
    await t.app.settle()
    const after = await Promise.all(people.map((user) => everything(user, w)))
    for (const answers of after.slice(0, 2)) expect(naming(answers, w.word)).toEqual([])
    // The audit log names pages by their title, for administrators only.
    expect(naming(after[2]!, w.word)).toEqual(['/admin/audit'])
    expect(naming(after[0]!, w.name)).toEqual([])
    expect(naming(after[1]!, w.name)).toEqual([])
    // Only administrators learn the name, and only here.
    expect(naming(after[2]!, w.name).sort()).toEqual(['/admin/audit', '/admin/deleted-spaces'])
    // Every address inside the space gets the same answer as one that never existed.
    const inside = [w.spaceId, ...Object.values(w.ids)]
    for (const [i, answers] of after.entries()) {
      const unknown = new Map<string, string>()
      for (const [path, answer] of answers) {
        const id = inside.find((one) => path.startsWith('/') && path.split('?')[0]!.includes(`/${one}`))
        if (!id) continue
        const pattern = path.replace(id, newId())
        const route = path.replace(id, ':id')
        if (!unknown.has(route)) unknown.set(route, (await download(t.app, people[i]!, pattern)).body)
        expect(answer.slice(4), path).toBe(unknown.get(route))
      }
    }
    // What points into the space from outside: a page names the id of its link and a property that of its database,
    // but nothing says what is behind them.
    const pointing = [`/pages/${w.linking.id}/content`, `/databases/${w.other.id}`]
    for (const answers of after.slice(0, 2))
      for (const id of inside) expect(naming(answers, id).filter((path) => !pointing.includes(path))).toEqual([])
    const { rows } = await reader.ok<QueryResult>('POST', `/databases/${w.other.id}/query`, {})
    expect(rows).toHaveLength(1)
    expect(rows[0]!.properties[w.relation] ?? []).toEqual([])

    await restore(w.spaceId)
    await t.app.settle()
    const again = await Promise.all(people.map((user) => everything(user, w)))
    for (const [i, answers] of again.entries())
      for (const [path, answer] of answers)
        if (!path.startsWith('/admin/audit')) expect(answer, path).toBe(before[i]!.get(path))
  }, 60_000)

  it('come back with pages, permissions and trash, whoever restores them', async () => {
    const { spaceId, name } = await emptySpace('Plain')
    const page = await t.page('Kept', null, { spaceId })
    const trashed = await t.page('Trashed', null, { spaceId })
    await t.owner.ok('DELETE', `/pages/${trashed.id}`)
    await remove({ spaceId, name })
    expect(await entry(spaceId)).toEqual({
      id: spaceId,
      name,
      icon: null,
      deletedAt: expect.any(String),
      deletedBy: expect.objectContaining({ id: t.owner.id, name: 'Owner' }),
      pageCount: 1,
      purging: false,
    })
    const [first] = await list()
    expect(first!.id).toBe(spaceId)

    // The administrator has no permission in the space, before and after.
    expect(await restore(spaceId)).toMatchObject({ id: spaceId, name, role: null })
    expect(await entry(spaceId)).toBeUndefined()
    expect((await admin.request('GET', `/pages/${page.id}`)).status).toBe(404)
    expect(await t.level(reader, null, spaceId)).toEqual(['Kept'])
    expect((await t.owner.request('POST', `/pages/${trashed.id}/restore`)).status).toBe(200)
    const audit = await admin.ok<{ items: AuditEntry[] }>('GET', `/admin/audit?targetId=${spaceId}`)
    expect(audit.items.map(({ action, data }) => ({ action, data }))).toEqual([
      { action: 'space.restored', data: { name } },
      { action: 'space.deleted', data: { name } },
    ])
  })

  it('get a number if another space has their name by now', async () => {
    const old = await emptySpace('Handbook')
    await remove(old)
    const older = await emptySpace('Handbook')
    await remove(older)
    await emptySpace('handbook')
    expect(await restore(old.spaceId)).toMatchObject({ name: 'Handbook (2)' })
    // Two at the same time do not get the same one.
    const oldest = await emptySpace('Handbook')
    await remove(oldest)
    const names = await Promise.all([restore(older.spaceId), restore(oldest.spaceId)])
    expect(names.map((space) => space.name).sort()).toEqual(['Handbook (3)', 'Handbook (4)'])
    const audit = await admin.ok<{ items: AuditEntry[] }>('GET', `/admin/audit?targetId=${old.spaceId}`)
    expect(audit.items[0]).toMatchObject({
      action: 'space.restored',
      data: { name: 'Handbook (2)', oldName: 'Handbook' },
    })
  })

  it('are for administrators only, and need the right name to be deleted for good', async () => {
    const { spaceId, name } = await emptySpace('Refused')
    const live = await emptySpace('Alive')
    const page = await t.page('Page', null, { spaceId })
    await remove({ spaceId, name })
    for (const user of [t.owner, reader, outsider]) {
      expect((await user.request('GET', '/admin/deleted-spaces')).status).toBe(403)
      expect((await user.request('POST', `/admin/deleted-spaces/${spaceId}/restore`)).status).toBe(403)
      expect((await purge(spaceId, name, user)).status).toBe(403)
    }
    for (const id of [live.spaceId, newId(), page.id]) {
      expect((await admin.request('POST', `/admin/deleted-spaces/${id}/restore`)).status).toBe(404)
      expect((await purge(id, 'Alive')).status).toBe(404)
    }
    for (const wrong of ['', 'refused', 'Alive']) expect((await purge(spaceId, wrong)).status).toBe(400)
    expect(await entry(spaceId)).toMatchObject({ purging: false, pageCount: 1 })
    await restore(spaceId)
    expect((await t.owner.request('GET', `/pages/${page.id}`)).status).toBe(200)
  })

  it('keep their permissions to themselves, also from administrators', async () => {
    const { spaceId, name } = await emptySpace('Closed')
    const page = await t.page('Page', null, { spaceId })
    await remove({ spaceId, name })
    const before = await t.app.ctx.db.selectFrom('grants').selectAll().where('target_id', '=', spaceId).execute()
    for (const target of [`/pages/${page.id}`, `/spaces/${spaceId}`]) {
      expect((await admin.request('GET', `${target}/grants`)).status).toBe(404)
      expect((await admin.request('PUT', `${target}/grants`, { grants: [full(admin.id)] })).status).toBe(404)
    }
    for (const targetId of [page.id, spaceId])
      expect((await admin.request('POST', '/admin/access', { targetId })).status).toBe(404)
    const after = await t.app.ctx.db.selectFrom('grants').selectAll().where('target_id', '=', spaceId).execute()
    expect(after).toEqual(before)
    expect(await t.app.ctx.db.selectFrom('grants').selectAll().where('target_id', '=', page.id).execute()).toEqual([])
  })

  it('remind of pages to verify after they came back', async () => {
    const { spaceId, name } = await emptySpace('Checked')
    const page = await t.page('To verify', null, { spaceId })
    const body = { ownerId: t.owner.id, verified: true, expiresInDays: 1 }
    await t.owner.ok('PUT', `/pages/${page.id}/verification`, body)
    const reminders = () =>
      t.app.ctx.db
        .selectFrom('notifications')
        .select('id')
        .where('page_id', '=', page.id)
        .where('kind', '=', 'verification_due')
        .execute()
    await remove({ spaceId, name })
    await remindVerifications(t.app.ctx, new Date(Date.now() + 2 * DAY))
    expect(await reminders()).toHaveLength(0)
    await restore(spaceId)
    await remindVerifications(t.app.ctx, new Date(Date.now() + 2 * DAY))
    expect(await reminders()).toHaveLength(1)
  })
})
