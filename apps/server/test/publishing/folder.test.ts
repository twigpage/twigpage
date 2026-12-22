import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { PagePublishing } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AppContext } from '../../src/core/context.ts'
import { SecretBox } from '../../src/core/secrets.ts'
import { fileListCodec } from '../../src/publishing/sites.ts'
import { type PublishTest, paragraph, publishTest, readTree } from './support.ts'

/** Tree changes and their effect on the published files, with a folder target. */
describe('publishing to a folder', () => {
  let t: PublishTest
  let siteId: string
  let rootId: string
  let guideId: string
  let setupId: string
  const out = () => join(t.folder, 'site')
  const html = (path: string) => readFile(join(out(), path), 'utf8')
  const exists = (path: string) =>
    stat(join(out(), path)).then(
      () => true,
      () => false,
    )
  const lastRun = async () => (await t.runs(siteId))[0]!

  beforeAll(async () => {
    t = await publishTest()
    const root = await t.page('Handbook', null, [paragraph('Welcome to the handbook.')])
    rootId = root.id
    guideId = (await t.page('Guides', rootId, [paragraph('All guides.')])).id
    setupId = (await t.page('Setup', guideId, [paragraph('Install the thing.')])).id
    const site = await t.site(rootId)
    siteId = site.id
    await t.publish()
  })
  afterAll(() => t.close())

  it('publishes the tree on the first run', async () => {
    const run = await lastRun()
    expect(run).toMatchObject({ status: 'succeeded', pages: 3, error: null })
    expect(run.uploaded).toBeGreaterThan(5)
    expect(await html('index.html')).toContain('Welcome to the handbook.')
    expect(await html('guides.html')).toContain('All guides.')
    expect(await html('guides/setup.html')).toContain('Install the thing.')
    expect(await exists('.twigpage-manifest.json')).toBe(true)
    expect(await exists('sitemap.xml')).toBe(true)
  })

  it('keeps its list of files on the target encrypted', async () => {
    const list = await html('.twigpage-manifest.json')
    expect(Object.keys(JSON.parse(list))).toEqual(['version', 'encrypted'])
    expect(list).not.toContain('guides')
    const open = (content: string, key: string) =>
      fileListCodec({ ...t.app.ctx, secrets: new SecretBox(key) } as AppContext).decode(content)
    expect(Object.keys(JSON.parse(open(list, t.app.config.MASTER_KEY)).files)).toContain('guides/setup.html')
    expect(() => open(list, Buffer.alloc(32, 7).toString('base64'))).toThrow('another master key')
    // A list from before it was encrypted.
    expect(open('{"version":1,"files":{}}', t.app.config.MASTER_KEY)).toBe('{"version":1,"files":{}}')
  })

  it('shows the address on the page', async () => {
    const info = await t.admin.ok<PagePublishing>('GET', `/pages/${setupId}/publishing`)
    expect(info.sites).toEqual([
      expect.objectContaining({
        siteId,
        siteName: 'Handbook',
        url: 'https://docs.example.com/guides/setup',
        reason: null,
      }),
    ])
    expect(info.sites[0]!.lastRun?.status).toBe('succeeded')
  })

  it('uploads only what a content change needs', async () => {
    await t.admin.ok('POST', `/pages/${setupId}/edits`, {
      operations: [{ op: 'append', blocks: [paragraph('A new step.')] }],
    })
    await t.publish()
    const run = await lastRun()
    expect(run.status).toBe('succeeded')
    expect(await html('guides/setup.html')).toContain('A new step.')
    // The page itself and the search index; the other pages and the assets stay.
    const before = (await t.runs(siteId))[1]!
    expect(run.uploaded).toBeLessThan(before.uploaded)
    const tree = await readTree(out())
    const pageFiles = [...tree.keys()].filter((path) => path.endsWith('.html') && !path.startsWith('pagefind'))
    expect(run.uploaded).toBeLessThan(pageFiles.length + 15)
    expect(run.deleted).toBeGreaterThanOrEqual(0)
  })

  it('keeps the old address of a renamed page as a redirect', async () => {
    await t.admin.ok('PATCH', `/pages/${setupId}`, { title: 'Installation' })
    await t.publish()
    expect(await html('guides/installation.html')).toContain('Install the thing.')
    const redirect = await html('guides/setup.html')
    expect(redirect).toContain('https://docs.example.com/guides/installation')
    expect(redirect).not.toContain('Install the thing.')
  })

  it('follows moves out of and into the tree', async () => {
    const outside = await t.page('Elsewhere')
    await t.admin.ok('POST', `/pages/${setupId}/move`, { spaceId: t.spaceId, parentId: outside.id })
    await t.publish()
    expect(await exists('guides/installation.html')).toBe(false)
    expect(await html('guides.html')).not.toContain('Installation')
    await t.admin.ok('POST', `/pages/${setupId}/move`, { spaceId: t.spaceId, parentId: rootId })
    await t.publish()
    expect(await html('installation.html')).toContain('Install the thing.')
    // Both earlier addresses lead to the new one.
    expect(await html('guides/installation.html')).toContain('https://docs.example.com/installation')
    expect(await html('guides/setup.html')).toContain('https://docs.example.com/installation')
  })

  it('removes deleted pages and brings restored ones back', async () => {
    await t.admin.ok('DELETE', `/pages/${guideId}`)
    await t.publish()
    expect(await exists('guides.html')).toBe(false)
    const info = await t.admin.ok<PagePublishing>('GET', `/pages/${guideId}/publishing`)
    expect(info.sites[0]).toMatchObject({ url: null, reason: 'The page is in the trash.' })
    await t.admin.ok('POST', `/pages/${guideId}/restore`)
    await t.publish()
    expect(await html('guides.html')).toContain('All guides.')
  })

  it('publishes link-only pages without listing them anywhere', async () => {
    const secret = await t.page('Hidden offer', rootId, [paragraph('Only for those with the link.')])
    await t.admin.ok('PATCH', `/pages/${secret.id}`, { linkOnly: true })
    await t.publish()
    expect(await html('hidden-offer.html')).toContain('Only for those with the link.')
    const tree = await readTree(out())
    for (const [path, content] of tree) {
      if (path === 'hidden-offer.html' || path.startsWith('pagefind/')) continue
      expect(content.includes('Hidden offer'), path).toBe(false)
    }
    expect(await html('hidden-offer.html')).toContain('noindex')
  })

  it('does nothing when nothing changed', async () => {
    const before = (await t.runs(siteId)).length
    await t.publish()
    expect((await t.runs(siteId)).length).toBe(before)
  })

  it('uploads everything again on a full run', async () => {
    const run = await t.admin.ok('POST', `/publish/sites/${siteId}/run`, { full: true })
    expect(run.status).toBe('queued')
    await t.publish()
    const last = await lastRun()
    expect(last.status).toBe('succeeded')
    const files = [...(await readTree(out())).keys()].filter((path) => !path.startsWith('.twigpage'))
    expect(last.uploaded).toBe(files.length)
  })

  it('removes the files when the site is deleted with them', async () => {
    await t.admin.ok('DELETE', `/publish/sites/${siteId}?removeFiles=true`)
    expect([...(await readTree(out())).keys()]).toEqual([])
    // Nor do empty folders stay behind; the site folder itself was there before and stays.
    expect(await readdir(out())).toEqual([])
    expect((await t.admin.request('GET', `/publish/sites/${siteId}`)).status).toBe(404)
  })
})
