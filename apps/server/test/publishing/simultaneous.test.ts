import { join } from 'node:path'
import type { PublishSite } from '@twigpage/schema/api'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { AppContext } from '../../src/core/context.ts'
import { type PublishTest, paragraph, publishTest, readTree } from './support.ts'

type Writable<T> = { -readonly [K in keyof T]: T[K] }

/** Several administrators, runs and changes at the same time. */
describe('publishing settings changed at the same time', () => {
  let t: PublishTest
  let rootId: string
  let childId: string
  let site: PublishSite
  let count = 0
  const url = () => `/publish/sites/${site.id}`
  const files = async (path: string) => [...(await readTree(join(t.folder, path))).keys()]

  beforeAll(async () => {
    t = await publishTest()
  })
  afterAll(() => t.close())
  beforeEach(async () => {
    rootId = (await t.page('Start', null, [paragraph('Welcome.')])).id
    childId = (await t.page('Child', rootId)).id
    site = await t.site(rootId, { target: { kind: 'folder', path: `site-${++count}` } })
    await t.publish()
  })

  it('keeps the changes of two administrators who save different settings', async () => {
    for (let i = 0; i < 10; i++) {
      await Promise.all([
        t.admin.ok('PATCH', url(), { footerMarkdown: `footer ${i}` }),
        t.admin.ok('PATCH', url(), { noIndex: i % 2 === 0 }),
      ])
      expect(await t.admin.ok('GET', url())).toMatchObject({ footerMarkdown: `footer ${i}`, noIndex: i % 2 === 0 })
    }
  })

  it('never counts back, so that later changes are still published', async () => {
    const other = await t.app.ctx.pool.connect()
    try {
      await other.query('begin')
      await other.query('select 1 from publish_sites where id = $1 for no key update', [site.id])
      const saving = t.admin.ok('PATCH', url(), { footerMarkdown: 'later' })
      await new Promise((resolve) => setTimeout(resolve, 300))
      await other.query('update publish_sites set wanted = wanted + 3, published = wanted + 3 where id = $1', [site.id])
      await other.query('commit')
      await saving
    } finally {
      other.release()
    }
    await t.publish()
    await t.admin.ok('DELETE', `/pages/${childId}`)
    await t.publish()
    expect(await files(`site-${count}`)).not.toContain('child.html')
  })

  it('lets only one of two new sites have a target', async () => {
    const make = () =>
      t.admin.request('POST', '/publish/sites', {
        ...{ ...site, id: undefined, root: undefined, sshPublicKey: undefined, oldTargets: undefined },
        rootPageId: rootId,
        target: { kind: 'folder', path: `same-${count}` },
      })
    const answers = await Promise.all([make(), make(), make()])
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 400, 400])
  })

  it('does not publish a site again while it is deleted with its files', async () => {
    await t.admin.ok('PATCH', `/pages/${childId}`, { title: 'New title' })
    const ctx = t.app.ctx as Writable<AppContext>
    const { transaction } = ctx
    // A run that waited for its turn gets it right before the site is deleted.
    ctx.transaction = async (actor, fn) => {
      if (actor.userId === t.admin.id) {
        ctx.transaction = transaction
        await t.publish()
      }
      return transaction(actor, fn)
    }
    try {
      await t.admin.ok('DELETE', `${url()}?removeFiles=true`)
    } finally {
      ctx.transaction = transaction
    }
    await t.publish()
    expect(await files(`site-${count}`)).toEqual([])
  })

  it('makes the site whole again when deleting it fails halfway', async () => {
    const ctx = t.app.ctx as Writable<AppContext>
    const { transaction } = ctx
    ctx.transaction = async (actor, fn) => {
      if (actor.userId === t.admin.id) throw new Error('The database is away.')
      return transaction(actor, fn)
    }
    try {
      expect((await t.admin.request('DELETE', `${url()}?removeFiles=true`)).status).toBe(500)
    } finally {
      ctx.transaction = transaction
    }
    await t.publish()
    expect(await files(`site-${count}`)).toContain('index.html')
  })
})
