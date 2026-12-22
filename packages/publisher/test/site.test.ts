import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { buildSite } from '../src/site/build.ts'
import { checkSelfContained } from '../src/site/check.ts'
import { sha256 } from '../src/site/files.ts'
import { assignPaths, buildTree, titleSegment } from '../src/site/paths.ts'
import type { PublishPage, SiteFile, SiteResult } from '../src/types.ts'
import type { UploadTarget } from '../src/upload/target.ts'
import { upload } from '../src/upload/upload.ts'
import { block, gradientPng, h, memoryFiles, p, page, sampleSite, settings, text } from './fixtures.ts'

const decode = (file: SiteFile | undefined) => new TextDecoder().decode(file?.content ?? undefined)
const fileOf = (result: SiteResult, path: string) => result.files.find((file) => file.path === path)
const html = (result: SiteResult, path: string) => {
  const file = fileOf(result, path)
  if (!file) throw new Error(`missing ${path}; have ${result.files.map((f) => f.path).join(', ')}`)
  return decode(file)
}

function paths(pages: PublishPage[], filePattern = '{path}.html', linkPattern = '{path}') {
  const nodes = buildTree(pages, () => {})
  const result = assignPaths(nodes, settings({ filePattern, linkPattern }))
  return Object.fromEntries([...result].map(([id, path]) => [id, path.file]))
}

describe('paths', () => {
  const tree = [
    page('r', null, 'Home', []),
    page('a', 'r', 'Guides', []),
    page('b', 'a', 'Setup & Install', []),
    page('c', 'r', 'Ärger', [], { sourceId: 'abc/123' }),
  ]

  it('fills the placeholders; the root page is index.html', () => {
    expect(paths(tree)).toEqual({ r: 'index.html', a: 'guides.html', b: 'guides/setup-install.html', c: 'aerger.html' })
    expect(paths(tree, '{slug}.html', '{slug}')).toEqual({
      r: 'index.html',
      a: 'guides.html',
      b: 'setup-install.html',
      c: 'aerger.html',
    })
    expect(paths(tree, 'p/{id}.html', 'p/{id}')['b']).toBe('p/b.html')
    expect(paths(tree, '{sourceId}.html', '{sourceId}')).toMatchObject({ a: 'a.html', c: 'abc-123.html' })
    expect(paths(tree, '{path}/index.html', '{path}/')['b']).toBe('guides/setup-install/index.html')
  })

  it('resolves collisions stably: the previous owner keeps the path, else the lower id', () => {
    const twins = [
      page('r', null, 'Home', []),
      page('z', 'r', 'Notes', []),
      page('y', 'r', 'Notes', []),
      page('x', 'z', 'Child', []),
    ]
    expect(paths(twins)).toEqual({ r: 'index.html', y: 'notes.html', z: 'notes-2.html', x: 'notes-2/child.html' })
    twins[1] = { ...twins[1]!, previousPaths: ['old.html', 'notes.html'] }
    expect(paths(twins)).toEqual({ r: 'index.html', z: 'notes.html', y: 'notes-2.html', x: 'notes/child.html' })
    // Same input, same result, regardless of how often it runs.
    expect(paths(twins)).toEqual(paths(twins))
  })

  it('keeps pages off reserved paths and out of the folder', () => {
    const reserved = [
      page('r', null, 'Home', []),
      page('a', 'r', 'Index', []),
      page('b', 'r', '404', []),
      page('c', 'r', 'Sitemap', []),
      page('d', 'r', 'Assets', []),
    ]
    expect(paths(reserved)).toMatchObject({ a: 'index-2.html', b: '404-2.html' })
    expect(paths(reserved, 'assets/{slug}.html', 'assets/{slug}')['d']).toBe('_assets/assets.html')
    expect(paths(reserved, '../{slug}.html', '../{slug}')['b']).toBe('404-2.html')
    expect(paths(reserved, 'page.html', 'page')).toMatchObject({ a: 'page.html', b: 'page-2.html', c: 'page-3.html' })
  })

  it('fills {title} with the title as it is written, case kept', () => {
    expect(titleSegment('ATT User Guide (EN)')).toBe('ATT-User-Guide-EN')
    expect(titleSegment('Größe & Maße')).toBe('Gr-e-Ma-e')
    expect(titleSegment("Mode d'utilisation")).toBe('Mode-d-utilisation')
    expect(titleSegment('  --Hello--  ')).toBe('Hello')
    // At most 150 characters, and no dash where it was cut.
    const long = `${'a'.repeat(149)} b`
    expect(titleSegment(long)).toBe('a'.repeat(149))
    expect(titleSegment('x'.repeat(200))).toHaveLength(150)
    const id = '0123456789abcdef0123456789abcdef'
    const pages = [
      page('r', null, 'Home', []),
      page('a', 'r', 'Getting started', []),
      page('b', 'r', 'Größe & Maße', [], { sourceId: 'ext-7' }),
      page('c', 'r', '★ ★', []),
      page('d', 'r', '', []),
      page('e', 'r', 'Imported', [], { sourceId: '01234567-89ab-cdef-0123-456789ABCDEF' }),
      page(
        `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`,
        'r',
        'X',
        [],
      ),
    ]
    expect(paths(pages, '{title}-{sourceId}.html', '{title}-{sourceId}')).toEqual({
      r: 'index.html',
      a: 'Getting-started-a.html',
      b: 'Gr-e-Ma-e-ext-7.html',
      // Without letters or digits the title goes, together with its dash.
      c: 'c.html',
      d: 'd.html',
      // An id in the dashed form loses its dashes, like {id}.
      e: 'Imported-0123456789abcdef0123456789abcdef.html',
      [pages[6]!.id]: `X-${id}.html`,
    })
    expect(paths(pages, 'docs/{title}.html', 'docs/{title}')['a']).toBe('docs/Getting-started.html')
  })

  it('gives pages with the same title the suffix on {title} as well', () => {
    const twins = [page('r', null, 'Home', []), page('z', 'r', 'Notes', []), page('y', 'r', 'Notes', [])]
    expect(paths(twins, '{title}.html', '{title}')).toEqual({ r: 'index.html', y: 'Notes.html', z: 'Notes-2.html' })
    // Pages whose title leaves nothing get the suffix at the end, so they do not share a file.
    const blank = [page('r', null, 'Home', []), page('z', 'r', '?', []), page('y', 'r', '!', [])]
    expect(paths(blank, 'x/{title}.html', 'x/{title}')).toEqual({ r: 'index.html', y: 'x/.html', z: 'x/-2.html' })
  })

  it('serves pages from their id and links them by title and id', () => {
    const id = '0123456789abcdef0123456789abcdef'
    const pages = [
      page('r', null, 'Home', []),
      page('a', 'r', 'Getting started', [], { sourceId: id }),
      page('b', 'a', 'Setup', []),
    ]
    const nodes = buildTree(pages, () => {})
    const result = assignPaths(nodes, settings({ filePattern: 'p/{sourceId}.html', linkPattern: '{title}-{sourceId}' }))
    expect(Object.fromEntries(result)).toEqual({
      r: { file: 'index.html', link: '' },
      a: { file: `p/${id}.html`, link: `Getting-started-${id}` },
      b: { file: 'p/b.html', link: 'Setup-b' },
    })
  })

  it('makes descendants of link-only pages link-only', () => {
    const nodes = buildTree(
      [
        page('r', null, 'Home', []),
        page('a', 'r', 'Hidden', [], { linkOnly: true }),
        page('b', 'a', 'Below', []),
        page('o', 'nowhere', 'Orphan', []),
      ],
      () => {},
    )
    expect(nodes.map((n) => [n.page.id, n.listed])).toEqual([
      ['r', true],
      ['a', false],
      ['b', false],
    ])
    expect(nodes.map((n) => n.part?.page.id ?? null)).toEqual([null, 'a', 'a'])
  })
})

describe('buildSite', () => {
  it('builds a complete, self-contained site', async () => {
    const input = sampleSite()
    const result = await buildSite(input)
    expect(result.warnings).toEqual(['Diagrams are shown as text: no diagram renderer was configured.'])
    const names = result.files.map((file) => file.path)
    expect(names).toEqual(
      expect.arrayContaining([
        'index.html',
        'getting-started.html',
        'reference.html',
        'reference/formulas-and-diagrams.html',
        'notes-for-reviewers.html',
        'start.html',
        '404.html',
        'sitemap.xml',
        'robots.txt',
      ]),
    )
    expect(names.some((n) => /^assets\/site\.[0-9a-f]{12}\.css$/.test(n))).toBe(true)
    expect(names.some((n) => /^assets\/katex\.[0-9a-f]{12}\.css$/.test(n))).toBe(true)
    expect(names.some((n) => /^assets\/fonts\/KaTeX_Main-Regular\.[0-9a-f]{12}\.woff2$/.test(n))).toBe(true)
    expect(names.some((n) => /^media\/overview\.[0-9a-f]{12}\.png$/.test(n))).toBe(true)
    // Kinds come in upload order.
    const kinds = result.files.map((file) => file.kind)
    expect(kinds).toEqual(
      [...kinds].sort((a, b) => ['asset', 'page', 'meta'].indexOf(a) - ['asset', 'page', 'meta'].indexOf(b)),
    )
    expect(checkSelfContained(result.files, input.site.baseUrl)).toEqual([])
    expect(result.pages.find((x) => x.pageId === 'p-setup')).toEqual({
      pageId: 'p-setup',
      path: 'getting-started.html',
      url: 'https://docs.example.com/handbook/getting-started',
    })
    for (const file of result.files) expect(result.manifest[file.path]).toBe(file.sha256)

    const setup = html(result, 'getting-started.html')
    expect(setup).toMatch(/^<!doctype html>\n<html lang="en">/)
    expect(setup).toContain('<title>Getting started – Example Handbook</title>')
    expect(setup).toContain('<link rel="canonical" href="https://docs.example.com/handbook/getting-started">')
    expect(setup).not.toContain('noindex')
    expect(setup).not.toMatch(/\sstyle=|<style/)
    expect(setup).toContain('<nav class="tp-breadcrumbs"')
    expect(setup).toContain('aria-current="page">Getting started</a>')
    expect(setup).toContain('<a class="tp-prev" rel="prev" href="/handbook/">')
    expect(setup).toContain('<a class="tp-next" rel="next" href="/handbook/reference">')
    expect(setup).toContain('On this page')
    expect(setup).toMatch(
      /<img src="\/handbook\/media\/overview\.[0-9a-f]{12}\.png" alt="The overview board" width="640" height="288" loading="lazy"/,
    )
    expect(setup).toContain('class="tp-brand" href="/handbook/"><img src="/handbook/media/logo.')
    // Without an icon of its own, the browser is told not to ask for /favicon.ico.
    expect(setup).toContain('<link rel="icon" href="data:,">')
    expect(setup).toContain('mailto:team@example.com')
    expect(setup).toContain('Last updated')
    // Shiki colours live in the style sheet as classes.
    expect(setup).toMatch(/<pre class="shiki[^"]*s-[a-z0-9]+/)
  })

  it('keeps link-only pages out of navigation, child lists and the sitemap', async () => {
    const result = await buildSite(sampleSite())
    const hidden = html(result, 'notes-for-reviewers.html')
    expect(hidden).toContain('<meta name="robots" content="noindex">')
    for (const path of ['index.html', 'getting-started.html', 'reference.html'])
      expect(html(result, path)).not.toContain('Notes for reviewers')
    expect(decode(fileOf(result, 'sitemap.xml'))).not.toContain('notes-for-reviewers')
    expect(decode(fileOf(result, 'sitemap.xml'))).toContain(
      '<loc>https://docs.example.com/handbook/getting-started</loc><lastmod>2026-11-20</lastmod>',
    )
    expect(decode(fileOf(result, 'robots.txt'))).toContain('Sitemap: https://docs.example.com/handbook/sitemap.xml')
    // The pager skips it too.
    expect(html(result, 'reference/glossary.html')).not.toContain('tp-next')
  })

  it('turns links to unpublished pages into text and drops internal properties', async () => {
    const input = sampleSite()
    const pages = [...input.pages]
    pages[0] = {
      ...pages[0]!,
      blocks: [...pages[0]!.blocks, p({ type: 'link', href: 'page:not-published', content: [text('secret page')] })],
    }
    const result = await buildSite({ ...input, pages })
    const index = html(result, 'index.html')
    expect(index).toContain('<p>secret page</p>')
    expect(index).not.toContain('not-published')
    expect(index).not.toContain('Internal note')
    expect(index).toContain('<a href="/handbook/getting-started">Write the setup guide</a>')
  })

  it('names link-only pages only within their own part of the tree, whatever the caller passes in', async () => {
    const input = sampleSite({ footerMarkdown: 'See [the offer](page:offer)' })
    const refer = (pageId: string) => [
      p('Mention: ', { type: 'pageMention', props: { pageId, blockId: '' } }, '.'),
      p({ type: 'link', href: `tp-page:${pageId}#some-block`, content: [text('a link')] }),
      block('table', { type: 'tableContent', rows: [{ cells: [[{ type: 'pageMention', props: { pageId } }]] }] }),
      block('bookmark', [], { url: `tp-page:${pageId}`, title: 'Walrus offer' }),
      block('databaseView', [], { databaseId: 'db1', viewId: 'walrus' }),
      block('childPages'),
    ]
    const [root, ...others] = input.pages
    const pages = [
      { ...root!, blocks: [...root!.blocks, ...refer('offer')] },
      ...others,
      page('offer', 'p-root', 'Walrus offer', [...refer('detail'), ...refer('p-hidden')], {
        linkOnly: true,
        previousPaths: ['draft.html'],
      }),
      page('detail', 'offer', 'Walrus detail', refer('offer')),
    ]
    const row = (pageId: string, title: string, values = {}) => ({ pageId, title, values })
    const databaseViews = [
      ...input.databaseViews,
      {
        databaseId: 'db1',
        viewId: 'walrus',
        title: 'Links',
        columns: [
          { id: 'title', name: 'Task' },
          { id: 'rel', name: 'Related' },
        ],
        rows: [
          row('offer', 'Walrus offer'),
          row('p-setup', 'Setup', {
            rel: [
              { text: 'Walrus detail', pageId: 'detail' },
              { text: 'Reference', pageId: 'p-ref' },
            ],
          }),
        ],
      },
    ]
    const result = await buildSite({ ...input, pages, databaseViews, search: true })
    const naming = (word: string) =>
      result.files
        .filter((file) => {
          const bytes = Buffer.from(file.content ?? [])
          const gzip = bytes.indexOf(Buffer.from([0x1f, 0x8b, 0x08]))
          const content = gzip < 0 ? bytes.toString() : gunzipSync(bytes.subarray(gzip)).toString()
          return content.toLowerCase().includes(word)
        })
        .map((file) => file.path)
        .sort()
    const own = ['walrus-offer.html', 'walrus-offer/walrus-detail.html']
    expect(naming('walrus offer')).toEqual(own)
    expect(naming('walrus-offer')).toEqual(['draft.html', ...own])
    expect(naming('walrus detail')).toEqual(own)
    expect(naming('notes for reviewers')).toEqual(['notes-for-reviewers.html'])
    const offer = html(result, 'walrus-offer.html')
    expect(offer).toContain('<a class="tp-page-link" href="/handbook/walrus-offer/walrus-detail">Walrus detail</a>')
    expect(offer).toContain('<a href="/handbook/walrus-offer/walrus-detail#some-block">a link</a>')
    expect(offer).toContain('<p>a link</p>')
    expect(html(result, 'index.html')).toContain('<a href="/handbook/reference">Reference</a>')
  })

  it('writes redirects for old paths unless another page now lives there', async () => {
    const input = sampleSite()
    const pages = input.pages.map((pg) =>
      pg.id === 'p-glossary'
        ? { ...pg, previousPaths: ['terms.html', 'reference.html', 'assets/x.html', '../up.html'] }
        : pg,
    )
    const result = await buildSite({ ...input, pages })
    const redirect = html(result, 'terms.html')
    expect(redirect).toContain(
      '<meta http-equiv="refresh" content="0; url=https://docs.example.com/handbook/reference/glossary">',
    )
    expect(redirect).toContain('noindex')
    expect(html(result, 'reference.html')).toContain('Background material.')
    expect(result.files.map((f) => f.path)).not.toContain('assets/x.html')
    expect(result.files.map((f) => f.path).some((n) => n.includes('..'))).toBe(false)
  })

  it('serves pages from files named by id and links them by title and id', async () => {
    const input = sampleSite({ filePattern: 'p/{sourceId}.html', linkPattern: '{title}-{sourceId}' })
    const result = await buildSite(input)
    const setup = html(result, 'p/psetup.html')
    expect(setup).toContain('<link rel="canonical" href="https://docs.example.com/handbook/Getting-started-psetup">')
    expect(html(result, 'index.html')).toContain('href="/handbook/Getting-started-psetup"')
    expect(result.pages.find((x) => x.pageId === 'p-setup')).toEqual({
      pageId: 'p-setup',
      path: 'p/psetup.html',
      url: 'https://docs.example.com/handbook/Getting-started-psetup',
    })
    expect(html(result, 'start.html')).toContain('url=https://docs.example.com/handbook/Getting-started-psetup"')
    expect(checkSelfContained(result.files, input.site.baseUrl)).toEqual([])
  })

  it('names the page in notes about a diagram that could not be drawn', async () => {
    const diagrams = { render: async (sources: string[]) => sources.map(() => ({ error: 'Parse error' })) }
    const result = await buildSite({ ...sampleSite(), diagrams })
    expect(result.warnings).toEqual([
      'Formulas and diagrams: A diagram could not be drawn and is shown as text: Parse error.',
    ])
  })

  it('links the icon of the site when it has one', async () => {
    const result = await buildSite(sampleSite({ faviconFileId: 'logo' }))
    const index = html(result, 'index.html')
    expect(index).toMatch(/<link rel="icon" href="\/handbook\/media\/logo\.[0-9a-f]{12}\.png" type="image\/png">/)
    expect(index).not.toContain('data:,')
  })

  it('switches to noindex and a blocking robots.txt, in German', async () => {
    const result = await buildSite(sampleSite({ noIndex: true, language: 'de' }))
    expect(fileOf(result, 'sitemap.xml')).toBeUndefined()
    expect(decode(fileOf(result, 'robots.txt'))).toBe('User-agent: *\nDisallow: /\n')
    const index = html(result, 'index.html')
    expect(index).toContain('<html lang="de">')
    expect(index).toContain('<meta name="robots" content="noindex">')
    expect(index).toContain('Zum Inhalt springen')
    const notFound = html(result, '404.html')
    expect(notFound).toContain('Seite nicht gefunden')
    expect(notFound).toContain('href="/handbook/"')
  })

  it('gives the same files for the same input', async () => {
    const a = await buildSite(sampleSite())
    const b = await buildSite(sampleSite())
    expect(b.manifest).toEqual(a.manifest)
  })

  it('builds several sites at the same time, each with its own search index', async () => {
    const site = (name: string, count: number) => ({
      ...sampleSite(),
      search: true,
      pages: [
        page(`${name}-root`, null, name, [p(text(`Welcome to ${name}.`))]),
        ...Array.from({ length: count }, (_, i) =>
          page(`${name}-${i}`, `${name}-root`, `${name} ${i}`, [p(text(`Page ${i} of ${name}.`))]),
        ),
      ],
    })
    // The small ones are ready long before the large one, which must not lose its index then.
    const results = await Promise.all([
      buildSite(site('Large', 150)),
      buildSite(site('Small', 1)),
      buildSite(site('Medium', 30)),
      buildSite(site('Tiny', 0)),
    ])
    const fragments = results.map(
      (result) => result.files.filter((file) => /^pagefind\/fragment\//.test(file.path)).length,
    )
    expect(fragments).toEqual([151, 2, 31, 1])
  })

  it('reads stored files with a known checksum and size only when they are uploaded', async () => {
    const photo = gradientPng(4, 3)
    const input = sampleSite()
    const files = memoryFiles({
      photo: {
        info: {
          name: 'photo.png',
          mimeType: 'image/png',
          size: photo.length,
          width: 4,
          height: 3,
          sha256: sha256(photo),
        },
        content: photo,
      },
    })
    input.files = files
    input.pages = [page('r', null, 'Home', [block('image', [], { url: 'tp-file:photo' })])]
    const result = await buildSite(input)
    expect(files.reads).toEqual([])
    const media = result.files.find((file) => file.path.startsWith('media/'))!
    expect(media).toMatchObject({ content: null, fileId: 'photo', sha256: sha256(photo) })
    expect(media.path).toMatch(new RegExp(`^media/photo\\.${sha256(photo).slice(0, 12)}\\.png$`))
    expect(html(result, 'index.html')).toContain('width="4" height="3"')

    const written = new Map<string, Uint8Array>()
    const target: UploadTarget = {
      read: async (path) => written.get(path) ?? null,
      write: async (path, content) => void written.set(path, content),
      rename: async (from, to) => {
        written.set(to, written.get(from)!)
        written.delete(from)
      },
      remove: async (path) => void written.delete(path),
      close: async () => {},
    }
    await upload(target, result.files, null)
    expect(files.reads).toEqual(['photo'])
    expect(written.get(media.path)).toEqual(photo)
    // Unchanged on the next run: not read again.
    await upload(target, result.files, null)
    expect(files.reads).toEqual(['photo'])
  })

  it('shows covers: gradients from the style sheet, uploaded images as media, nothing from other hosts', async () => {
    const photo = gradientPng(8, 2)
    const input = sampleSite()
    input.files = memoryFiles({
      banner: { info: { name: 'banner.png', mimeType: 'image/png', size: photo.length }, content: photo },
    })
    input.pages = [
      { ...page('r', null, 'Home', [p(text('Start'))]), cover: 'gradient:11' },
      { ...page('a', 'r', 'Uploaded', [p(text('A'))]), cover: 'tp-file:banner' },
      { ...page('b', 'r', 'Elsewhere', [p(text('B'))]), cover: 'https://images.example.com/x.png' },
    ]
    const result = await buildSite(input)
    expect(html(result, 'index.html')).toContain('<div class="tp-cover tp-cover-3" aria-hidden="true"></div>')
    expect(html(result, 'uploaded.html')).toMatch(
      /<img class="tp-cover" src="\/handbook\/media\/banner\.[0-9a-f]{12}\.png" alt="" width="8" height="2">/,
    )
    expect(html(result, 'elsewhere.html')).not.toContain('tp-cover')
    expect(html(result, 'elsewhere.html')).not.toContain('images.example.com')
    expect(result.warnings.some((w) => w.startsWith('Elsewhere: The cover is left out'))).toBe(true)
  })

  it('publishes risky files only as downloads and skips missing ones', async () => {
    const input = sampleSite()
    input.files = memoryFiles({
      evil: {
        info: { name: 'page.html', mimeType: 'text/html', size: 20 },
        content: new TextEncoder().encode('<script>alert(1)</script>'),
      },
      svg: {
        info: { name: 'drawing.svg', mimeType: 'image/svg+xml', size: 60 },
        content: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>'),
      },
      logo: {
        info: { name: 'logo.svg', mimeType: 'image/svg+xml', size: 60 },
        content: new TextEncoder().encode(
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20"><rect width="40" height="20"/></svg>',
        ),
      },
    })
    input.pages = [
      page('r', null, 'Home', [
        block('file', [], { url: 'tp-file:evil', name: 'page.html' }),
        block('image', [], { url: 'tp-file:svg' }),
        block('image', [], { url: 'tp-file:gone' }),
      ]),
    ]
    const result = await buildSite(input)
    const names = result.files.map((f) => f.path)
    expect(names.some((n) => /^media\/page\.[0-9a-f]{12}\.bin$/.test(n))).toBe(true)
    expect(names.some((n) => /^media\/drawing\.[0-9a-f]{12}\.bin$/.test(n))).toBe(true)
    expect(names.some((n) => /^media\/logo\.[0-9a-f]{12}\.svg$/.test(n))).toBe(true)
    expect(html(result, 'index.html')).toMatch(
      /<img src="\/handbook\/media\/logo\.[0-9a-f]{12}\.svg" alt="" width="40" height="20">/,
    )
    expect(result.warnings).toContain('Left out a file that is not available (gone).')
  })

  it('escapes hostile titles, names and footers in the page frame', async () => {
    const evil = '"><script>alert(1)</script><img src=x onerror=alert(1)>'
    const input = sampleSite({
      name: evil,
      footerMarkdown: `${evil} [x](javascript:alert(1)) <iframe src="https://example.org"></iframe>`,
    })
    input.pages = [
      page('r', null, evil, [h(1, evil), p(evil)], { icon: evil }),
      page('c', 'r', evil, [], { icon: evil }),
    ]
    const result = await buildSite(input)
    for (const file of result.files.filter((f) => f.path.endsWith('.html'))) {
      const content = decode(file)
      expect(content).not.toContain('<script>alert')
      expect(content).not.toContain('<img src=x')
      expect(content).not.toContain('javascript:')
      expect(content).not.toContain('<iframe')
    }
  })

  it('handles a large site quickly and keeps the navigation small', async () => {
    const pages = [page('r', null, 'Home', [p('Start')])]
    for (let i = 0; i < 30; i++) {
      pages.push(page(`s${i}`, 'r', `Section ${i}`, [p('Text')]))
      for (let j = 0; j < 20; j++)
        pages.push(page(`s${i}-${j}`, `s${i}`, `Topic ${i}.${j}`, [h(1, 'A'), p('Body text '.repeat(20))]))
    }
    const input = { ...sampleSite(), pages, databaseViews: [] }
    const started = performance.now()
    const result = await buildSite(input)
    expect(result.pages).toHaveLength(631)
    expect(performance.now() - started).toBeLessThan(20_000)
    // Only the branch of the page is in the sidebar: the page stays small.
    const topic = html(result, 'section-3/topic-3-4.html')
    expect(topic).toContain('Topic 3.5')
    expect(topic).not.toContain('Topic 4.5')
  })
})
