import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { NotificationList, Page, PublishSite } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sweep } from '../../src/publishing/triggers.ts'
import type { TestUser } from '../harness.ts'
import { findWord, type PublishTest, paragraph, publishTest, readTree } from './support.ts'

/** What must not be public any more goes offline, whatever took it away. */
describe('withdrawing published pages', () => {
  const SECRET = 'confidential words'
  let t: PublishTest
  /** Another administrator, who did not create the sites. */
  let other: TestUser
  let count = 0

  beforeAll(async () => {
    t = await publishTest()
    other = await t.app.user('Other Admin', { admin: true })
  })
  afterAll(() => t.close())

  interface Example {
    site: PublishSite
    top: Page
    root: Page
    child: Page
    folder: string
  }

  /** `top` > `root` (the start page) > `child`, published. */
  async function example(spaceId = t.spaceId): Promise<Example> {
    const folder = `site-${++count}`
    const top = await t.page('Top', null, undefined, spaceId)
    const root = await t.page('Start', top.id, [paragraph('Welcome.')], spaceId)
    const child = await t.page('Child', root.id, [paragraph(`These are ${SECRET}.`)], spaceId)
    const site = await t.site(root.id, { name: `Site ${count}`, target: { kind: 'folder', path: folder } })
    await t.publish()
    expect(await online(folder)).toEqual(['child.html'])
    return { site, top, root, child, folder }
  }

  const tree = (folder: string) =>
    stat(join(t.folder, folder)).then(
      () => readTree(join(t.folder, folder)),
      () => new Map<string, string>(),
    )
  const paths = async (folder: string) => [...(await tree(folder)).keys()]
  const online = async (folder: string) => findWord(await tree(folder), SECRET)
  const notices = async (user: TestUser, name: string) =>
    (await user.ok<NotificationList>('GET', '/notifications')).items
      .filter((item) => item.excerpt.startsWith(`${name}:`))
      .map(({ kind, excerpt, page }) => ({ kind, excerpt, page }))
  const lastRun = async (site: PublishSite) => (await t.runs(site.id))[0]!
  const change = (site: PublishSite, body: object) =>
    t.admin.ok<PublishSite>('PATCH', `/publish/sites/${site.id}`, body)
  const current = (site: PublishSite) => t.admin.ok<PublishSite>('GET', `/publish/sites/${site.id}`)

  it('empties the site when its start page goes to the trash, and publishes it again after a restore', async () => {
    const { site, root, folder } = await example()
    // Something that somebody else put into the folder stays.
    await writeFile(join(t.folder, folder, 'own.txt'), 'mine')
    await t.admin.ok('DELETE', `/pages/${root.id}`)
    await t.publish()
    expect(await paths(folder)).toEqual(['own.txt'])
    expect(await lastRun(site)).toMatchObject({
      status: 'succeeded',
      pages: 0,
      warnings: ['The start page of the site is in the trash.'],
    })
    const told = [
      { kind: 'publish_emptied', excerpt: `${site.name}: The start page of the site is in the trash.`, page: null },
    ]
    expect(await notices(t.admin, site.name)).toEqual(told)
    expect(await notices(other, site.name)).toEqual(told)

    // Settings stay and can be changed meanwhile. Another run tells nobody again.
    const { oldTargets, ...kept } = await change(site, { footerMarkdown: 'A footer' })
    expect(kept).toMatchObject({ name: site.name, target: site.target, enabled: true })
    expect(oldTargets).toEqual([])
    await t.publish()
    expect(await notices(other, site.name)).toHaveLength(1)

    await t.admin.ok('POST', `/pages/${root.id}/restore`)
    await t.publish()
    expect(await online(folder)).toEqual(['child.html'])
    expect(await readFile(join(t.folder, folder, 'index.html'), 'utf8')).toContain('A footer')

    // The next time is news again.
    await t.admin.ok('DELETE', `/pages/${root.id}`)
    await t.publish()
    expect(await online(folder)).toEqual([])
    expect(await notices(other, site.name)).toHaveLength(2)
  })

  it('empties the site when a page above its start page goes to the trash', async () => {
    const { site, top, folder } = await example()
    await t.admin.ok('DELETE', `/pages/${top.id}`)
    await t.publish()
    expect(await paths(folder)).toEqual([])
    expect(await notices(other, site.name)).toHaveLength(1)
    await t.admin.ok('POST', `/pages/${top.id}/restore`)
    await t.publish()
    expect(await online(folder)).toEqual(['child.html'])
  })

  it('empties the site when its space is deleted, and publishes it again after a restore', async () => {
    const spaceId = await t.app.space({ [t.admin.id]: 'full' }, 'Withdrawn')
    const { site, folder } = await example(spaceId)
    await t.admin.ok('DELETE', `/spaces/${spaceId}?confirm=Withdrawn`)
    await t.publish()
    expect(await paths(folder)).toEqual([])
    expect(await lastRun(site)).toMatchObject({ warnings: ['The space of the start page has been deleted.'] })

    await other.ok('POST', `/admin/deleted-spaces/${spaceId}/restore`)
    await t.publish()
    expect(await online(folder)).toEqual(['child.html'])
  })

  it('does not let a space go for good while a site publishes it', async () => {
    const spaceId = await t.app.space({ [t.admin.id]: 'full' }, 'Published')
    const { site, folder } = await example(spaceId)
    await t.admin.ok('DELETE', `/spaces/${spaceId}?confirm=Published`)
    await t.publish()
    const purge = () => other.request('DELETE', `/admin/deleted-spaces/${spaceId}?confirm=Published`)
    const refused = await purge()
    expect(refused.status).toBe(409)
    expect(refused.body.error.message).toContain(`"${site.name}"`)
    await t.admin.ok('DELETE', `/publish/sites/${site.id}`)
    expect((await purge()).status).toBe(200)
    await t.publish()
    expect(await paths(folder)).toEqual([])
    expect(await t.app.ctx.db.selectFrom('spaces').select('id').where('id', '=', spaceId).execute()).toEqual([])
  })

  it('takes a page offline whose own space is deleted for good, while its site stays', async () => {
    const { child, folder } = await example()
    const spaceId = await t.app.space({ [t.admin.id]: 'full' }, 'Elsewhere')
    await t.admin.ok('POST', `/pages/${child.id}/move`, { spaceId, parentId: null })
    await t.admin.ok('DELETE', `/spaces/${spaceId}?confirm=Elsewhere`)
    await other.ok('DELETE', `/admin/deleted-spaces/${spaceId}?confirm=Elsewhere`)
    await t.publish()
    expect(await online(folder)).toEqual([])
    expect(await paths(folder)).toContain('index.html')
  })

  it('takes a page offline that was deleted for good before its trash was noticed', async () => {
    const { child, folder } = await example()
    await t.admin.ok('DELETE', `/pages/${child.id}`)
    await t.admin.ok('DELETE', `/pages/${child.id}/permanently`)
    await t.publish()
    expect(await online(folder)).toEqual([])
  })

  it('follows a start page that moves', async () => {
    const { site, root, folder } = await example()
    const runs = (await t.runs(site.id)).length
    await t.admin.ok('POST', `/pages/${root.id}/move`, { spaceId: t.spaceId, parentId: null })
    await t.publish()
    expect((await t.runs(site.id)).length).toBeGreaterThan(runs)
    expect(await online(folder)).toEqual(['child.html'])
  })

  it('says that files are still online when the site cannot be emptied, and tries again', async () => {
    const { site, root, folder } = await example()
    const list = join(t.folder, folder, '.twigpage-manifest.json')
    const good = await readFile(list, 'utf8')
    await writeFile(list, 'broken')
    await t.admin.ok('DELETE', `/pages/${root.id}`)
    await t.publish()
    const run = await lastRun(site)
    expect(run.status).toBe('failed')
    expect(run.error).toContain(
      'Files are still online although they should not be: The start page of the site is in the trash.',
    )
    expect(await notices(other, site.name)).toMatchObject([{ kind: 'publish_failed', page: null }])

    // Nobody has to do anything here: the sweep repeats it after a pause. A second failure is not announced.
    const afterPause = async () => {
      await sql`update publish_runs set finished_at = now() - interval '2 hours' where site_id = ${site.id}::uuid`.execute(
        t.app.ctx.db,
      )
      await sweep(t.app.ctx)
      await t.publish()
    }
    await sweep(t.app.ctx)
    await t.publish()
    expect((await lastRun(site)).id).toBe(run.id)
    await afterPause()
    expect((await lastRun(site)).id).not.toBe(run.id)
    expect(await notices(other, site.name)).toHaveLength(1)
    await writeFile(list, good)
    await afterPause()
    expect(await paths(folder)).toEqual([])
    expect((await notices(other, site.name)).map(({ kind }) => kind)).toEqual(['publish_emptied', 'publish_failed'])
  })

  it('removes the files at the old target when the target changes', async () => {
    const { site, folder } = await example()
    await writeFile(join(t.folder, folder, 'own.txt'), 'mine')
    const target = { kind: 'folder', path: `new-${folder}` }
    const saved = await change(site, { target })
    expect(saved.oldTargets).toMatchObject([{ target: site.target, error: null }])
    // Until the site is at its new place, visitors find it at the old one.
    expect(await online(folder)).toEqual(['child.html'])
    await t.publish()
    expect(await online(target.path)).toEqual(['child.html'])
    expect(await paths(folder)).toEqual(['own.txt'])
    expect((await current(site)).oldTargets).toEqual([])
  })

  it('leaves the files at the old target when asked to', async () => {
    const { site, folder } = await example()
    const saved = await change(site, { target: { kind: 'folder', path: `new-${folder}` }, removeOldFiles: false })
    expect(saved.oldTargets).toEqual([])
    await t.publish()
    expect(await online(`new-${folder}`)).toEqual(['child.html'])
    expect(await online(folder)).toEqual(['child.html'])
  })

  it('remembers files that could not be removed until they are gone or given up', async () => {
    const { site, folder } = await example()
    const list = join(t.folder, folder, '.twigpage-manifest.json')
    const good = await readFile(list, 'utf8')
    await writeFile(list, 'broken')
    await change(site, { target: { kind: 'folder', path: `new-${folder}` } })
    await t.publish()
    const run = await lastRun(site)
    expect(run.status).toBe('succeeded')
    expect(run.warnings.join()).toContain(`Files of the site are still online at the folder ${folder}`)
    expect((await current(site)).oldTargets).toMatchObject([{ target: site.target, error: expect.any(String) }])
    expect(await notices(other, site.name)).toMatchObject([{ kind: 'publish_failed', page: null }])
    // Another site would mix its files with the ones that are still there.
    const refused = await t.admin.request('POST', '/publish/sites', {
      ...{ ...site, id: undefined, root: undefined, sshPublicKey: undefined, oldTargets: undefined },
      rootPageId: site.root.id,
      target: site.target,
    })
    expect(refused.status).toBe(400)
    expect(refused.body.error.message).toContain('still lie at this target')

    // Not before the pause is over, then by the sweep.
    await writeFile(list, good)
    await sweep(t.app.ctx)
    await t.publish()
    expect(await online(folder)).toEqual(['child.html'])
    await sql`update publish_old_targets set tried_at = now() - interval '2 hours'`.execute(t.app.ctx.db)
    await sweep(t.app.ctx)
    await t.publish()
    expect(await paths(folder)).toEqual([])
    expect((await current(site)).oldTargets).toEqual([])
    expect(await notices(other, site.name)).toHaveLength(1)

    await writeFile(join(t.folder, `new-${folder}`, '.twigpage-manifest.json'), 'broken')
    await change(site, { target: { kind: 'folder', path: `newer-${folder}` } })
    await t.publish()
    expect((await current(site)).oldTargets).toHaveLength(1)
    const runs = (await t.runs(site.id)).length
    expect((await change(site, { removeOldFiles: false })).oldTargets).toEqual([])
    await t.publish()
    expect(await t.runs(site.id)).toHaveLength(runs)
    expect(await online(`new-${folder}`)).toEqual(['child.html'])
  })

  it('moves a site into a folder of its old place, and back again', async () => {
    const { site, folder } = await example()
    await change(site, { target: { kind: 'folder', path: `${folder}/child` } })
    await t.publish()
    expect(await online(folder)).toEqual(['child/child.html'])
    await change(site, { target: { kind: 'folder', path: `new-${folder}` } })
    // Back before a run: the files there are taken over.
    expect((await change(site, { target: { kind: 'folder', path: `${folder}/child` } })).oldTargets).toEqual([])
    await t.publish()
    expect(await online(folder)).toEqual(['child/child.html'])
    expect(await online(`new-${folder}`)).toEqual([])
  })

  it('removes the files at the old target of a disabled site', async () => {
    const { site, folder } = await example()
    await change(site, { target: { kind: 'folder', path: `new-${folder}` }, enabled: false })
    await t.publish()
    expect(await paths(folder)).toEqual([])
    expect(await paths(`new-${folder}`)).toEqual([])
    // It can be deleted while its new target has never been used.
    await t.admin.ok('DELETE', `/publish/sites/${site.id}?removeFiles=true`)
  })
})
