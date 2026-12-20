import { join } from 'node:path'
import type { Database, Page } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { findWord, type PublishTest, paragraph, publishTest, readTree, searchable } from './support.ts'

/**
 * Link-only pages are on the site, but nothing on the site tells about them: not their title, not their address.
 * Only the pages of the same link-only part of the tree may refer to each other. Every title has a word of its own,
 * which the tests look for in every file, the search index included.
 */
const text = (value: string) => ({ type: 'text', text: value, styles: {} })
const mention = (pageId: string, blockId = '') => ({ type: 'pageMention', props: { pageId, blockId } })
const link = (href: string, label: string) => ({ type: 'link', href, content: [text(label)] })

describe('link-only pages on a site', () => {
  let t: PublishTest
  let offer: Page
  let files: Map<string, string>
  let html: (path: string) => string

  beforeAll(async () => {
    t = await publishTest()
    const base = t.app.config.PUBLIC_URL
    const linkOnly = async (page: { id: string }) => {
      await t.admin.ok('PATCH', `/pages/${page.id}`, { linkOnly: true })
    }
    const write = (page: { id: string }, blocks: unknown[]) =>
      t.admin.ok('POST', `/pages/${page.id}/edits`, { operations: [{ op: 'append', blocks }] })

    const root = await t.page('Handbook', null, [paragraph('Start here.')])
    const guide = await t.page('Guide', root.id, [paragraph('An ordinary page.')])
    // Published under another name first, so that its old address becomes a redirect.
    offer = await t.page('Quokka Draft', root.id, [{ ...paragraph('Offer text.'), id: 'offer-block' }])
    await linkOnly(offer)
    const details = await t.page('Narwhal Details', offer.id, [paragraph('Details text.')])
    const other = await t.page('Osprey Other', root.id, [paragraph('Another link-only page.')])
    await linkOnly(other)
    const site = await t.site(root.id)
    await t.publish()
    expect((await t.runs(site.id))[0]!.status).toBe('succeeded')
    await t.admin.ok('PATCH', `/pages/${offer.id}`, { title: 'Wolverine Offer' })

    // A link-only database, and an ordinary one with a link-only row that other rows refer to.
    const hiddenDb = await t.admin.ok<Database>('POST', '/databases', {
      spaceId: t.spaceId,
      parentId: root.id,
      title: 'Lynx Database',
      properties: [{ type: 'text', name: 'Lynxcolumn', config: {} }],
    })
    await linkOnly(hiddenDb)
    await t.page('Lynx Row', hiddenDb.id)
    const tasks = await t.admin.ok<Database>('POST', '/databases', {
      spaceId: t.spaceId,
      parentId: root.id,
      title: 'Tasks',
      properties: [{ type: 'url', name: 'Where', config: {} }],
    })
    const addProperty = (type: string, name: string, config: object) =>
      t.admin.ok<{ id: string }>('POST', `/databases/${tasks.id}/properties`, { type, name, config })
    const blocks = await addProperty('relation', 'Needs', { databaseId: tasks.id })
    const titles = await addProperty('rollup', 'Needed titles', {
      relationId: blocks.id,
      propertyId: 'title',
      function: 'show_original',
    })
    const count = await addProperty('rollup', 'How many', {
      relationId: blocks.id,
      propertyId: 'title',
      function: 'count',
    })
    const row = (title: string, set: Record<string, unknown> = {}) =>
      t.admin.ok<Page>('POST', '/pages', { spaceId: t.spaceId, parentId: tasks.id, title, properties: { set } })
    const badger = await row('Badger Row')
    await linkOnly(badger)
    const plain = await row('Plain row')
    const where = tasks.properties.find((p) => p.name === 'Where')!.id
    await row('First task', { [blocks.id]: [badger.id, plain.id], [where]: `${base}/p/${offer.id}` })
    await row('Second task', { [where]: `${base}/p/${guide.id}` })
    const view = await t.admin.ok<{ id: string }>('POST', `/databases/${tasks.id}/views`, {
      name: 'Every task',
      type: 'table',
      config: { columns: ['title', where, blocks.id, titles.id, count.id].map((field) => ({ field })) },
    })

    // Every way to refer to a page, on an ordinary page.
    await write(guide, [
      {
        type: 'paragraph',
        content: [
          text('One '),
          mention(offer.id),
          text(', two '),
          mention(details.id, 'offer-block'),
          text(', three '),
          link(`tp-page:${offer.id}`, 'third'),
          text(', four '),
          link(`/p/${offer.id}#offer-block`, 'fourth'),
          text(', five '),
          link(`${base}/p/wolverine-offer-${offer.id.replaceAll('-', '')}`, 'fifth'),
          text(', six '),
          link(`${base}/p/${offer.id}`, `${base}/p/${offer.id}`),
          text(', seven '),
          link(`tp-page:${root.id}`, 'seventh'),
          text(', eight '),
          link(`${base}/p/${root.id}`, `${base}/p/${root.id}`),
          text('.'),
        ],
      },
      { type: 'heading', props: { level: 1 }, content: [text('About '), mention(offer.id)] },
      { type: 'bulletListItem', content: 'Outer', children: [{ type: 'paragraph', content: [mention(offer.id)] }] },
      {
        type: 'table',
        content: {
          type: 'tableContent',
          rows: [{ cells: [[mention(offer.id)], [link(`tp-page:${details.id}`, 'in a cell')]] }],
        },
      },
      {
        type: 'bookmark',
        props: { url: `tp-page:${offer.id}`, title: 'Wolverine Offer', description: 'Wolverine text' },
      },
      { type: 'bookmark', props: { url: `tp-page:${root.id}`, title: 'Old title', description: '' } },
      { type: 'databaseView', props: { databaseId: hiddenDb.id, viewId: hiddenDb.views[0]!.id } },
      { type: 'databaseView', props: { databaseId: tasks.id, viewId: view.id } },
      { type: 'childPages' },
    ])
    await write(root, [{ type: 'childPages' }])
    // Inside the link-only part the pages may refer to each other, but not to another link-only part.
    await write(offer, [
      { type: 'paragraph', content: [text('Inside: '), mention(details.id), text(' and '), mention(other.id)] },
      { type: 'childPages' },
    ])
    await write(details, [
      {
        type: 'paragraph',
        content: [link(`tp-page:${offer.id}#offer-block`, 'back'), text(' or '), mention(guide.id)],
      },
    ])

    await t.publish()
    const run = (await t.runs(site.id))[0]!
    expect(run.status, run.error ?? '').toBe('succeeded')
    files = await searchable(await readTree(join(t.folder, 'site')))
    // The target's own list of files is part of the search: a web server may deliver it.
    expect(files.has('.twigpage-manifest.json')).toBe(true)
    html = (path) => {
      const content = files.get(path)
      if (content === undefined) throw new Error(`missing ${path}; have ${[...files.keys()].join(', ')}`)
      return Buffer.from(content, 'latin1').toString('utf8')
    }
  })
  afterAll(() => t.close())

  it('publishes them at their own address', () => {
    expect(html('wolverine-offer.html')).toContain('Offer text.')
    expect(html('wolverine-offer/narwhal-details.html')).toContain('Details text.')
    expect(html('lynx-database.html')).toContain('Lynx Row')
    expect(html('tasks/badger-row.html')).toContain('Badger Row')
  })

  it('names them nowhere else on the whole site', () => {
    const own = ['wolverine-offer.html', 'wolverine-offer/narwhal-details.html']
    // The redirects need the new addresses, but say no title.
    const moved = ['quokka-draft.html', 'quokka-draft/narwhal-details.html']
    expect(findWord(files, 'wolverine').sort()).toEqual([...moved, ...own])
    expect(findWord(files, 'Wolverine Offer').sort()).toEqual(own)
    expect(findWord(files, 'Narwhal Details').sort()).toEqual(own)
    expect(findWord(files, 'narwhal').sort()).toEqual([moved[1], ...own])
    expect(findWord(files, 'osprey')).toEqual(['osprey-other.html'])
    expect(findWord(files, 'lynx').sort()).toEqual(['lynx-database.html', 'lynx-database/lynx-row.html'])
    expect(findWord(files, 'badger')).toEqual(['tasks/badger-row.html'])
    expect(findWord(files, 'quokka')).toEqual([])
    // Nor does any address inside the wiki remain.
    for (const word of [t.app.config.PUBLIC_URL, offer.id, offer.id.replaceAll('-', ''), 'page:'])
      expect(findWord(files, word), word).toEqual([])
  })

  it('shows neutral text for mentions and keeps the text of links', () => {
    const guide = html('guide.html')
    const hidden = 'a page that is not published'
    expect(guide).toContain(
      `One ${hidden}, two ${hidden}, three third, four fourth, five fifth, six ${hidden}, seven <a href="/">seventh</a>, eight <a class="tp-page-link" href="/">Handbook</a>.`,
    )
    expect(guide).toMatch(new RegExp(`<h2[^>]*>.*About ${hidden}`))
    expect(guide).toMatch(/<td[^>]*>[^<]*in a cell/)
    expect(guide).toContain('<span class="tp-bookmark-title">Handbook</span>')
  })

  it('leaves link-only rows out of views, relations and rollups', () => {
    const guide = html('guide.html')
    const row = /<tr><th scope="row"><a[^>]*>First task<\/a><\/th>(.*?)<\/tr>/s.exec(guide)![1]!
    expect(row.replace(/<\/td>/g, '|').replace(/<[^>]+>/g, '')).toBe(
      'a page that is not published|Plain row|Plain row|1|',
    )
    expect(guide).toMatch(/Second task<\/a><\/th><td><a href="\/guide">Guide<\/a>/)
  })

  it('lets the pages of one link-only part refer to each other', () => {
    const page = html('wolverine-offer.html')
    expect(page).toContain('<a class="tp-page-link" href="/wolverine-offer/narwhal-details">Narwhal Details</a>')
    expect(page).toContain('and a page that is not published')
    expect(page).toMatch(/<ul class="tp-child-pages"><li><a href="\/wolverine-offer\/narwhal-details">/)
    const below = html('wolverine-offer/narwhal-details.html')
    expect(below).toContain('<a href="/wolverine-offer#offer-block">back</a>')
    expect(below).toContain('<a class="tp-page-link" href="/guide">Guide</a>')
    expect(below).toMatch(/<nav class="tp-breadcrumbs".*Wolverine Offer.*<\/nav>/)
    // The view of a link-only database on its own page has its rows.
    expect(html('lynx-database.html')).toMatch(/Lynxcolumn.*<a href="\/lynx-database\/lynx-row">Lynx Row<\/a>/s)
  })

  it('keeps the old address of a link-only page working, without its title', () => {
    const redirect = html('quokka-draft.html')
    expect(redirect).toContain('content="0; url=https://docs.example.com/wolverine-offer"')
    expect(redirect).toContain('<title>This page has moved</title>')
  })
})
