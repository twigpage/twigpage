import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { PagePublishing, PublishSite } from '@twigpage/schema/api'
import { afterAll, describe, expect, it } from 'vitest'
import { findWord, readTree, searchable } from '../publishing/support.ts'
import {
  describePermissionCases,
  EXPECTED,
  PAGES,
  type PageKey,
  type PermissionAdapter,
  TRASHED,
  WHO,
  type World,
} from './cases.ts'
import { allowed, sharedWorld } from './shared.ts'

/**
 * Published sites over the tree of the cases. A site is read by everybody, so it holds exactly the pages that share
 * the permissions of its start page: nobody who reads the start page in the wiki finds a page on the site that the wiki
 * would not show them.
 */
const TEMP = join(import.meta.dirname, '../../../../.tmp/publishing')
await mkdir(TEMP, { recursive: true })
const base = await mkdtemp(join(TEMP, 'permissions-'))
afterAll(() => rm(base, { recursive: true, force: true }))

/** Start pages of the sites: one above everything in each space, and some pages with own permissions. */
const STARTS = ['space a', 'space b', 'space c', 'a.own', 'a.ownNested', 'a.toB', 'c.top', 'c.deep'] as const
type Start = (typeof STARTS)[number]

/** Pages that must be on each site, start pages of the world included. Everything else in the tree is left out. */
const ON_SITE: Record<Start, readonly PageKey[]> = {
  'space a': ['a.inherited', 'a.nested', 'a.movedOut', 'a.cleared', 'a.restored'],
  'space b': ['a.toBInherit', 'b.inherited'],
  'space c': ['c.top', 'c.mid'],
  'a.own': ['a.own', 'a.ownChild', 'a.movedIn', 'a.movedInChild'],
  'a.ownNested': ['a.ownNested', 'a.ownNestedChild'],
  'a.toB': ['a.toB'],
  'c.top': ['c.top', 'c.mid'],
  'c.deep': ['c.deep'],
}

const sites = new Map<Start, { site: PublishSite; files: Map<string, string> }>()
const folderOf = (start: Start) => start.replace(/\W/g, '-')

const setup = sharedWorld(
  {
    config: {
      PUBLISH_FOLDER: base,
      PUBLISH_CACHE_FOLDER: join(base, 'cache'),
      PUBLISH_DELAY_SECONDS: '0',
      PUBLISH_RETRY_SECONDS: '0.05',
    },
  },
  async (world) => {
    const { app, subjects, spaces, pages } = world
    const owner = subjects.owner.user
    // Only administrators set up sites, and only over pages they may read. Being one changes no role on a page.
    await app.ctx.db.updateTable('users').set({ is_admin: true }).where('id', '=', owner.id).execute()
    const starts = new Map<Start, string>()
    for (const key of ['a', 'b', 'c'] as const) {
      const spaceId = spaces[key]
      const start = await owner.ok<{ id: string }>('POST', '/pages', { spaceId, parentId: null, title: `Start ${key}` })
      starts.set(`space ${key}`, start.id)
      const top = await app.ctx.db
        .selectFrom('pages')
        .select('id')
        .where('space_id', '=', spaceId)
        .where('parent_id', 'is', null)
        .where('deleted_at', 'is', null)
        .where('id', '<>', start.id)
        .execute()
      for (const { id } of top) await owner.ok('POST', `/pages/${id}/move`, { spaceId, parentId: start.id })
      // Pages in the trash cannot be moved; as if the page above them had been there when they were deleted.
      await app.ctx.db
        .updateTable('pages')
        .set({ parent_id: start.id })
        .where('space_id', '=', spaceId)
        .where('parent_id', 'is', null)
        .where('id', '<>', start.id)
        .execute()
    }
    for (const start of STARTS) {
      const rootPageId = starts.get(start) ?? pages[start as PageKey]
      const site = await owner.ok<PublishSite>('POST', '/publish/sites', {
        rootPageId,
        name: 'Example',
        baseUrl: 'https://docs.example.com',
        language: 'en',
        logoFileId: null,
        faviconFileId: null,
        accentColor: null,
        footerMarkdown: null,
        filePattern: '{path}.html',
        linkPattern: '{path}',
        noIndex: false,
        enabled: true,
        target: { kind: 'folder', path: folderOf(start) },
      })
      sites.set(start, { site, files: new Map() })
    }
    for (let i = 0; i < 5; i++) await app.settle()
    for (const [start, entry] of sites) entry.files = await searchable(await readTree(join(base, folderOf(start))))
  },
)

describe('permission cases: published sites', () => {
  for (const start of STARTS)
    it(`${start}: holds exactly the pages that share the permissions of the start page`, async () => {
      const world = await setup()
      const { site, files } = sites.get(start)!
      expect(files.has('index.html')).toBe(true)
      // The text of every page has a word of its own, and the title names the page: neither may be anywhere else.
      const places = new Map(PAGES.map((key) => [key, findWord(files, world.word(key))] as const))
      const withText = PAGES.filter((key) => places.get(key)!.length > 0)
      // A failure names the files, with the text around the word.
      const found = withText.map((key) => {
        const path = places.get(key)![0]!
        const content = files.get(path)!
        const at = content.toLowerCase().indexOf(world.word(key).toLowerCase())
        return `${key}: ${places.get(key)!.join(', ')}: ${JSON.stringify(content.slice(Math.max(0, at - 60), at + 60))}`
      })
      expect(withText.sort(), found.join('\n')).toEqual([...ON_SITE[start]].sort())
      const withTitle = PAGES.filter((key) =>
        [...files.values()].some((content) => new RegExp(`Page ${key.replace('.', '\\.')}(?![A-Za-z])`).test(content)),
      )
      expect(withTitle.sort()).toEqual([...ON_SITE[start]].sort())
      const published = await world.app.ctx.db
        .selectFrom('publish_paths')
        .select('page_id')
        .where('site_id', '=', site.id)
        .where('current', '=', true)
        .execute()
      const keys = published.flatMap((row) => world.keyOf(row.page_id) ?? [])
      expect(keys.sort()).toEqual([...ON_SITE[start]].sort())
    })

  it('shows nobody more than the wiki does, by the table', async () => {
    const world = await setup()
    const rolesOf = (start: Start) => EXPECTED[start as PageKey] ?? EXPECTED[ON_SITE[start][0]!]
    for (const start of STARTS)
      for (const key of ON_SITE[start]) {
        expect(TRASHED.has(key), key).toBe(false)
        for (const who of WHO) expect(EXPECTED[key][who], `${start}: ${who} on ${key}`).toBe(rolesOf(start)[who])
      }
    // And the table itself still holds after the start pages were put above the pages.
    await expectTable(world)
  })

  it('lets only administrators who may read the start page set up a site', async () => {
    const world = await setup()
    const attempt = async (who: 'admin' | 'editor', key: PageKey) =>
      (
        await world.subjects[who].request('POST', '/publish/sites', {
          rootPageId: world.pages[key],
          name: 'Refused',
          baseUrl: 'https://refused.example.com',
          language: 'en',
          logoFileId: null,
          faviconFileId: null,
          accentColor: null,
          footerMarkdown: null,
          filePattern: '{path}.html',
          linkPattern: '{path}',
          noIndex: false,
          enabled: false,
          target: { kind: 'folder', path: 'refused' },
        })
      ).status
    expect(await attempt('editor', 'a.inherited')).toBe(403)
    expect(await attempt('admin', 'a.inherited')).toBe(404)
    expect(await attempt('admin', 'a.trashed')).toBe(404)
  })
})

async function expectTable(world: World): Promise<void> {
  for (const key of PAGES)
    for (const who of WHO) {
      const { status } = await world.subjects[who].request('GET', `/pages/${world.pages[key]}`)
      expect(allowed(status), `${who} on ${key}`).toBe(EXPECTED[key][who] !== undefined)
    }
}

/** What the page menu says about the address on a site, or why there is none. */
const publishingInfo: PermissionAdapter = {
  async canRead(subject, pageId) {
    const reply = await subject.request<PagePublishing>('GET', `/pages/${pageId}/publishing`)
    return allowed(reply.status)
  },
}
// Pages in the trash say why they are not published, to those who see them in the trash.
describePermissionCases('publishing information of a page', publishingInfo, setup, { skip: (c) => c.trashed })
