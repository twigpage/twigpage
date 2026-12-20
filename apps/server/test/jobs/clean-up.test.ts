import type { AuditEntry } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { removeExpired } from '../../src/auth/sessions.ts'
import { newId } from '../../src/core/ids.ts'
import { removeOldKeys } from '../../src/core/repeated.ts'
import { removeOldRuns as removeOldImports } from '../../src/imports/index.ts'
import { removeOldRuns as removeOldPublishing } from '../../src/publishing/history.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'

const ago = (days: number) => new Date(Date.now() - days * 86_400_000)

/** Records that nobody needs any more would otherwise only become more. */
describe('old records', () => {
  let app: TestApp
  let admin: TestUser
  beforeAll(async () => {
    app = await createTestApp()
    admin = await app.user('Administrator', { admin: true })
  })
  afterAll(() => app.close())

  it('access tokens go a month after their end, but the audit log still names them', async () => {
    const { db } = app.ctx
    const create = async (name: string) =>
      (await admin.ok<{ id: string }>('POST', '/me/tokens', { name, scope: 'read', expiresInDays: 30 })).id
    const ids = {
      valid: await create('Valid'),
      expired: await create('Expired'),
      longExpired: await create('Long expired'),
      revoked: await create('Revoked'),
      longRevoked: await create('Long revoked'),
    }
    await admin.ok('DELETE', `/me/tokens/${ids.revoked}`)
    await admin.ok('DELETE', `/me/tokens/${ids.longRevoked}`)
    const set = (id: string, change: { expires_at?: Date; revoked_at?: Date }) =>
      db.updateTable('api_tokens').set(change).where('id', '=', id).execute()
    await set(ids.expired, { expires_at: ago(29) })
    await set(ids.longExpired, { expires_at: ago(31) })
    await set(ids.longRevoked, { revoked_at: ago(31) })

    await removeExpired(app.ctx)
    const left = await db.selectFrom('api_tokens').select('id').execute()
    expect(left.map((row) => row.id).sort()).toEqual([ids.valid, ids.expired, ids.revoked].sort())

    const { items } = await admin.ok<{ items: AuditEntry[] }>('GET', `/admin/audit?targetId=${ids.longRevoked}`)
    expect(items.map((entry) => [entry.action, entry.targetName])).toEqual([
      ['token.revoked', 'Long revoked'],
      ['token.created', 'Long revoked'],
    ])
  })

  it('the keys of saved changes go after a week', async () => {
    const { db } = app.ctx
    const [old, recent] = [newId(), newId()]
    await db
      .insertInto('saved_changes')
      .values([
        { user_id: admin.id, key: old, saved_at: ago(8) },
        { user_id: admin.id, key: recent, saved_at: ago(6) },
      ])
      .execute()
    await removeOldKeys(db)
    const left = await db.selectFrom('saved_changes').select('key').execute()
    expect(left.map((row) => row.key)).toEqual([recent])
  })

  it('imports go after three months, except the latest and those that have not finished', async () => {
    const { db } = app.ctx
    const run = async (days: number, status: 'running' | 'succeeded' = 'succeeded') => {
      const id = newId()
      const finished_at = status === 'running' ? null : ago(days)
      await db
        .insertInto('import_runs')
        .values({ id, source: 'example', status, options: '{}', created_at: ago(days), finished_at })
        .execute()
      return id
    }
    const unfinished = await run(300, 'running')
    const old = [await run(200), await run(100)]
    const recent: string[] = []
    for (let i = 0; i < 19; i++) recent.push(await run(80 - i))
    const left = async () => (await db.selectFrom('import_runs').select('id').execute()).map((row) => row.id).sort()

    // The twenty latest stay, however old they are.
    await removeOldImports(app.ctx)
    expect(await left()).toEqual([unfinished, old[1]!, ...recent].sort())
    recent.push(await run(1))
    await removeOldImports(app.ctx)
    expect(await left()).toEqual([unfinished, ...recent].sort())
  })

  it('publishing runs go after three months, except the latest of each site', async () => {
    const { db } = app.ctx
    const spaceId = await app.space({ [admin.id]: 'full' })
    const site = async () => {
      const page = await admin.ok<{ id: string }>('POST', '/pages', { spaceId, parentId: null, title: 'Start' })
      const id = newId()
      await db
        .insertInto('publish_sites')
        .values({ id, root_page_id: page.id, name: 'Site', config: '{}', enabled: false })
        .execute()
      return id
    }
    const [busy, quiet] = [await site(), await site()]
    const run = async (site_id: string, days: number, status: 'queued' | 'failed' | 'succeeded' = 'succeeded') => {
      const id = newId()
      const finished_at = status === 'queued' ? null : ago(days)
      await db
        .insertInto('publish_runs')
        .values({ id, site_id, status, created_at: ago(days), finished_at })
        .execute()
      return id
    }
    const waiting = await run(busy, 400, 'queued')
    for (let i = 0; i < 30; i++) await run(busy, 200 - i, i % 2 ? 'failed' : 'succeeded')
    const kept = [waiting]
    for (let i = 0; i < 25; i++) kept.push(await run(busy, 50 - i))
    for (let i = 0; i < 3; i++) kept.push(await run(quiet, 300 - i))
    await removeOldPublishing(app.ctx)
    const left = await db.selectFrom('publish_runs').select('id').execute()
    expect(left.map((row) => row.id).sort()).toEqual(kept.sort())
  })
})
