import { mkdir, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { PagePublishing, PublishRun, PublishSite } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TestUser } from '../harness.ts'
import { type PublishTest, paragraph, publishTest, readTree } from './support.ts'

/** Everything a new site needs, for requests that are expected to fail. */
const settings = (rootPageId: string, path: string) => ({
  rootPageId,
  name: 'Other',
  baseUrl: 'https://other.example.com',
  language: 'en',
  logoFileId: null,
  faviconFileId: null,
  accentColor: null,
  footerMarkdown: null,
  filePattern: '{path}.html',
  linkPattern: '{path}',
  noIndex: false,
  enabled: true,
  target: { kind: 'folder', path },
})

/** Settings of sites: who may do what, what is refused, and what the audit log keeps. */
describe('publishing sites', () => {
  let t: PublishTest
  let reader: TestUser
  let editor: TestUser
  let otherAdmin: TestUser
  let rootId: string
  let site: PublishSite

  beforeAll(async () => {
    t = await publishTest()
    reader = await t.app.user('Reader')
    editor = await t.app.user('Editor')
    otherAdmin = await t.app.user('Other Admin', { admin: true })
    await t.app.ctx.db
      .insertInto('grants')
      .values([
        { target_id: t.spaceId, subject_kind: 'user', subject_id: reader.id, role: 'view' },
        { target_id: t.spaceId, subject_kind: 'user', subject_id: editor.id, role: 'edit' },
      ])
      .execute()
    rootId = (await t.page('Handbook', null, [paragraph('Welcome.')])).id
    site = await t.site(rootId)
  })
  afterAll(() => t.close())

  it('is only for administrators', async () => {
    for (const [method, path] of [
      ['GET', '/publish/sites'],
      ['GET', `/publish/sites/${site.id}`],
      ['PATCH', `/publish/sites/${site.id}`],
      ['DELETE', `/publish/sites/${site.id}`],
      ['POST', `/publish/sites/${site.id}/run`],
      ['GET', `/publish/sites/${site.id}/runs`],
      ['POST', `/publish/sites/${site.id}/test`],
      ['POST', `/publish/sites/${site.id}/key`],
    ] as const) {
      const reply = await editor.request(method, path, method === 'PATCH' ? { name: 'x' } : undefined)
      expect(reply.status, `${method} ${path}`).toBe(403)
    }
    const token = await t.admin.token('read')
    const reply = await t.app.http.inject({
      method: 'POST',
      url: `/api/v1/publish/sites/${site.id}/run`,
      headers: { authorization: `Bearer ${token}` },
    })
    expect(reply.statusCode).toBe(403)
  })

  it('never returns the private key and keeps the rest when the key changes', async () => {
    const body = JSON.stringify(await t.admin.ok('GET', `/publish/sites/${site.id}`))
    expect(body).not.toMatch(/PRIVATE KEY/)
    expect(site.sshPublicKey).toMatch(/^ssh-ed25519 /)
    const renewed = await t.admin.ok<PublishSite>('POST', `/publish/sites/${site.id}/key`)
    expect(renewed.sshPublicKey).not.toBe(site.sshPublicKey)
    expect({ ...renewed, sshPublicKey: null }).toEqual({ ...site, sshPublicKey: null })
    const row = await t.app.ctx.db
      .selectFrom('publish_sites')
      .select('ssh_private_key')
      .where('id', '=', site.id)
      .executeTakeFirstOrThrow()
    expect(row.ssh_private_key?.toString('latin1')).not.toMatch(/PRIVATE KEY/)
    const bad = await t.admin.request('PATCH', `/publish/sites/${site.id}`, { sshPrivateKey: 'not a key' })
    expect(bad.status).toBe(400)
  })

  it('needs read access to the start page, and hides its title from administrators without it', async () => {
    const hidden = await t.page('Board only', null, [paragraph('Hidden.')])
    await t.admin.ok('PUT', `/pages/${hidden.id}/grants`, {
      grants: [{ subject: { kind: 'user', id: t.admin.id }, role: 'full' }],
    })
    const refused = await otherAdmin.request('POST', '/publish/sites', settings(hidden.id, 'other'))
    expect(refused.status).toBe(404)
    const created = await t.site(hidden.id, { name: 'Board', target: { kind: 'folder', path: 'board' } })
    const seen = await otherAdmin.ok<PublishSite>('GET', `/publish/sites/${created.id}`)
    expect(seen.root).toEqual({ id: hidden.id, title: '', icon: null })
  })

  it('refuses targets that overlap or leave the folder', async () => {
    const overlapping = await t.admin.request('POST', '/publish/sites', settings(rootId, 'site/inner'))
    expect(overlapping.status).toBe(400)
    const escaping = await t.admin.request('PATCH', `/publish/sites/${site.id}`, {
      target: { kind: 'folder', path: 'a/../../x' },
    })
    expect(escaping.status).toBe(400)
    // A link planted in the publishing folder that points outside is refused at upload.
    await mkdir(join(t.folder, '..', 'elsewhere'), { recursive: true })
    await symlink(join(t.folder, '..', 'elsewhere'), join(t.folder, 'linked'))
    const linked = await t.site(rootId, { name: 'Linked', target: { kind: 'folder', path: 'linked' } })
    await t.publish()
    const [run] = await t.runs(linked.id)
    expect(run).toMatchObject({ status: 'failed' })
    expect(run!.error).toMatch(/outside the publishing folder|symbolic link/)
    expect([...(await readTree(join(t.folder, '..', 'elsewhere'))).keys()]).toEqual([])
    // The list of sites shows the failure, with the reason.
    const listed = (await t.admin.ok<PublishSite[]>('GET', '/publish/sites')).find((s) => s.id === linked.id)
    expect(listed?.lastRun).toMatchObject({ id: run!.id, status: 'failed', error: run!.error })
    await t.admin.ok('DELETE', `/publish/sites/${linked.id}`)
  })

  it('publishes a new folder site by itself and lists each site with its latest run', async () => {
    const fresh = await t.site(rootId, { name: 'Fresh', target: { kind: 'folder', path: 'fresh' } })
    expect(fresh.lastRun).toBeNull()
    const latest = async () =>
      (await t.admin.ok<PublishSite[]>('GET', '/publish/sites')).find((s) => s.id === fresh.id)!.lastRun
    await t.publish()
    const [first] = await t.runs(fresh.id)
    expect(first).toMatchObject({ status: 'succeeded' })
    expect(await latest()).toEqual(first)
    const asked = await t.admin.ok<PublishRun>('POST', `/publish/sites/${fresh.id}/run`)
    expect(await latest()).toMatchObject({ id: asked.id, status: 'queued' })
    await t.publish()
    expect(await latest()).toMatchObject({ id: asked.id, status: 'succeeded' })
    await t.admin.ok('DELETE', `/publish/sites/${fresh.id}?removeFiles=true`)
  })

  it('does not connect to internal addresses unless OUTBOUND_ALLOW names them', async () => {
    const read = await t.admin.request('POST', '/publish/host-key', { host: '127.0.0.1', port: 22 })
    expect(read.status).toBe(400)
    expect(read.body.message ?? JSON.stringify(read.body)).toMatch(/private or reserved network/)
    const sftp = {
      kind: 'sftp',
      host: '::ffff:10.0.0.1',
      port: 22,
      username: 'publisher',
      path: 'site',
      hostKeyFingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    }
    const tested = await t.admin.ok('POST', `/publish/sites/${site.id}/test`, { target: sftp })
    expect(tested).toMatchObject({ ok: false, hostKeyFingerprint: null })
    expect(tested.error).toMatch(/private or reserved network/)
  })

  it('refuses settings that were worked out from an old state', async () => {
    const path = `/publish/sites/${site.id}`
    const { name, target } = await t.admin.ok<PublishSite>('GET', path)
    await t.admin.ok('PATCH', path, { name: 'Renamed meanwhile', before: { name, target } })
    const refused = await t.admin.request('PATCH', path, { name: 'Other name', before: { name, target } })
    expect(refused.status).toBe(409)
    expect(refused.body.error.details).toEqual({ changedSince: ['name'] })
    const put = await t.admin.ok<PublishSite>('PATCH', path, { name, before: { name: 'Renamed meanwhile' } })
    expect(put).toMatchObject({ name, target })
  })

  it('writes creating, changing and deleting sites to the audit log, without keys', async () => {
    const extra = await t.site(rootId, { name: 'Audited', target: { kind: 'folder', path: 'audited' } })
    await t.admin.ok('PATCH', `/publish/sites/${extra.id}`, { name: 'Audited twice' })
    await t.admin.ok('DELETE', `/publish/sites/${extra.id}`)
    const entries = await t.app.ctx.db
      .selectFrom('audit_log')
      .selectAll()
      .where('target_id', '=', extra.id)
      .orderBy('at')
      .execute()
    expect(entries.map((e) => e.action)).toEqual([
      'publish.site_created',
      'publish.site_changed',
      'publish.site_deleted',
    ])
    expect(entries.map((e) => [e.data.name, e.data.rootPageTitle])).toEqual([
      ['Audited', 'Handbook'],
      ['Audited twice', 'Handbook'],
      ['Audited twice', undefined],
    ])
    expect(JSON.stringify(entries)).not.toMatch(/PRIVATE KEY/)
  })

  it('tells readers where a page is published, and lets editors publish it now', async () => {
    const page = await t.page('Guide', rootId, [paragraph('Guide.')])
    await t.publish()
    const info = await reader.ok<PagePublishing>('GET', `/pages/${page.id}/publishing`)
    expect(info.sites.find((s) => s.siteId === site.id)).toMatchObject({
      url: 'https://docs.example.com/guide',
      reason: null,
    })
    expect((await reader.request('POST', `/pages/${page.id}/publishing/run`)).status).toBe(403)
    const before = (await t.runs(site.id)).length
    await editor.ok('POST', `/pages/${page.id}/publishing/run`)
    await t.publish()
    expect((await t.runs(site.id)).length).toBe(before + 1)
    const stranger = await t.app.user('Stranger')
    expect((await stranger.request('GET', `/pages/${page.id}/publishing`)).status).toBe(404)
    const outside = await t.page('Not on a site')
    expect(await reader.ok('GET', `/pages/${outside.id}/publishing`)).toEqual({ sites: [] })
  })

  it('publishes a change to every site that contains the page', async () => {
    const section = await t.page('Shared section', rootId, [paragraph('Shared.')])
    const inner = await t.site(section.id, { name: 'Section site', target: { kind: 'folder', path: 'section' } })
    await t.publish()
    await t.admin.ok('POST', `/pages/${section.id}/edits`, {
      operations: [{ op: 'append', blocks: [paragraph('Both see this.')] }],
    })
    await t.publish()
    const outer = await readTree(join(t.folder, 'site'))
    const own = await readTree(join(t.folder, 'section'))
    expect(outer.get('shared-section.html')).toContain('Both see this.')
    expect(own.get('index.html')).toContain('Both see this.')
    const info = await t.admin.ok<PagePublishing>('GET', `/pages/${section.id}/publishing`)
    expect(info.sites.map((s) => s.url).sort()).toEqual([
      'https://docs.example.com/',
      'https://docs.example.com/shared-section',
    ])
    expect(inner.id).toBeTruthy()
  })
})
