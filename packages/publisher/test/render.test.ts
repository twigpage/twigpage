import { describe, expect, it } from 'vitest'
import { type RenderContext, renderBlocks, slugify } from '../src/render/blocks.ts'
import { safeHref } from '../src/render/html.ts'
import { externaliseStyles, StyleSheet } from '../src/render/styles.ts'
import { renderMath } from '../src/render/tools.ts'
import { checkSelfContained } from '../src/site/check.ts'
import { textsFor } from '../src/site/i18n.ts'
import type { Block, ResolvedDatabaseView } from '../src/types.ts'
import { block, h, p, text } from './fixtures.ts'

const HOSTILE = [
  '<script>alert(1)</script>',
  '"><img src=x onerror=alert(1)>',
  "'><svg onload=alert(1)>",
  '</textarea><iframe src=javascript:alert(1)>',
  '&lt;script&gt; & &amp; &#x3C;',
  '{{constructor.constructor("alert(1)")()}}',
  '<!--',
  ']]><style>body{background:url(https://example.org/x)}</style>',
]

function context(overrides: Partial<RenderContext> = {}): RenderContext & { warnings: string[] } {
  const warnings: string[] = []
  return {
    texts: textsFor('en'),
    language: 'en',
    pageLink: (pageId, blockId) => (pageId === 'published' ? `/site/published${blockId ? `#${blockId}` : ''}` : null),
    pageTitle: (pageId) => ({ published: 'Published page', hidden: 'Unpublished page' })[pageId],
    childPages: () => [],
    file: (fileId) =>
      fileId === 'f1'
        ? { href: '/site/media/a.123.png', name: 'a.png', size: 2048, mimeType: 'image/png', width: 400, height: 200 }
        : undefined,
    databaseView: () => undefined,
    diagram: () => undefined,
    userName: (userId) => (userId === 'u1' ? 'Alex <b>' : undefined),
    highlight: (code) => `<pre><code>${code.replace(/</g, '&lt;')}</code></pre>`,
    math: (source, display) => `<span class="m${display ? ' d' : ''}">${source.replace(/</g, '&lt;')}</span>`,
    warn: (message) => warnings.push(message),
    anchors: new Set(['target-block']),
    headings: [],
    usedIds: new Set(),
    warnings,
    ...overrides,
  }
}

const render = (blocks: Block[], overrides: Partial<RenderContext> = {}) => renderBlocks(blocks, context(overrides))

/** No element or attribute that could run code, and no markup from the input survived as markup. */
function expectInert(html: string): void {
  expect(html).not.toMatch(/<script|<iframe|<svg|<img src=x|<style/i)
  // checkSelfContained parses tags and attributes, quotes included, and reports event handlers and inline scripts.
  expect(html).not.toMatch(/href="\s*javascript:/i)
  expect(checkSelfContained([{ path: 'a.html', content: html }], 'https://docs.example.com/')).toEqual([])
}

describe('escaping', () => {
  it('escapes hostile text in every place text can appear', () => {
    for (const evil of HOSTILE) {
      const blocks: Block[] = [
        p(evil, text(evil, { bold: true, textColor: evil })),
        h(1, evil),
        block('bulletListItem', [text(evil)]),
        block('checkListItem', [text(evil)], { checked: true }),
        block('toggleListItem', [text(evil)], {}, [p(evil)]),
        block('quote', [text(evil)]),
        block('callout', [text(evil)], { icon: evil, backgroundColor: evil }),
        block('codeBlock', [text(evil)], { language: evil }),
        block('mermaid', [text(evil)]),
        block('math', [text(evil)]),
        block('image', [], { url: 'tp-file:f1', caption: evil, previewWidth: evil }),
        block('file', [], { url: 'tp-file:f1', name: evil, caption: evil }),
        block('image', [], { url: evil, caption: evil }),
        block('bookmark', [], { url: `https://example.com/?q=${evil}`, title: evil, description: evil }),
        block('unknown', [], { text: evil, kind: evil }),
        block('table', { type: 'tableContent', headerRows: 1, rows: [{ cells: [[text(evil)], [text(evil)]] }] }),
        p({ type: 'link', href: evil, content: [text(evil)] }),
        p({ type: 'userMention', props: { userId: 'u1' } }),
        p({ type: 'dateMention', props: { date: evil, end: evil } }),
        p({ type: 'inlineMath', props: { source: evil } }),
        { id: evil, type: evil, props: { textAlignment: evil }, content: [text(evil)] },
      ]
      expectInert(render(blocks))
    }
  })

  it('escapes hostile database views', () => {
    const evil = HOSTILE[1]!
    const view: ResolvedDatabaseView = {
      databaseId: 'd',
      viewId: 'v',
      title: evil,
      columns: [
        { id: 't', name: evil },
        { id: 'x', name: evil },
      ],
      rows: [
        {
          pageId: 'published',
          title: evil,
          values: { x: [{ text: evil, color: evil, href: 'javascript:alert(1)' }, evil] },
        },
      ],
    }
    const html = render([block('databaseView', [], { databaseId: 'd', viewId: 'v' })], { databaseView: () => view })
    expectInert(html)
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
  })

  it('accepts only safe link schemes', () => {
    for (const bad of [
      'javascript:alert(1)',
      ' JaVaScRiPt:alert(1)',
      'java\tscript:alert(1)',
      'java\u0000script:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox',
      'file:///etc/passwd',
      '//example.org/x',
      'ftp://example.com',
      '',
    ])
      expect(safeHref(bad), bad).toBeNull()
    for (const good of [
      'https://example.com/a?b=1#c',
      'http://example.com',
      'mailto:team@example.com',
      'tel:+4912345',
      '#part',
    ])
      expect(safeHref(good)).toBe(good)
    const html = render([p({ type: 'link', href: 'javascript:alert(1)', content: [text('click')] })])
    expect(html).toBe('<p>click</p>')
  })
})

describe('blocks', () => {
  it('links to published pages and turns links to unpublished ones into text', () => {
    const html = render([
      p(
        { type: 'link', href: 'page:published#target-block', content: [text('there')] },
        ' and ',
        { type: 'link', href: 'page:hidden', content: [text('gone')] },
        ' ',
        { type: 'pageMention', props: { pageId: 'published' } },
        ' ',
        { type: 'pageMention', props: { pageId: 'hidden' } },
      ),
    ])
    expect(html).toContain('<a href="/site/published#target-block">there</a>')
    expect(html).toContain(' and gone ')
    expect(html).toContain('<a class="tp-page-link" href="/site/published">Published page</a>')
    expect(html).toContain(' Unpublished page')
    expect(html).not.toContain('page:')
  })

  it('gives headings slug ids, unique ones, and block anchors when linked', () => {
    const heading = h(1, 'Über uns & mehr')
    heading.id = 'target-block'
    const ctx = context()
    const html = renderBlocks([heading, h(2, 'Über uns & mehr'), h(3, '')], ctx)
    expect(html).toContain('<h2 id="ueber-uns-mehr"><span id="target-block"></span>')
    expect(html).toContain('<h3 id="ueber-uns-mehr-2">')
    expect(html).toContain('<h4 id="section">')
    expect(ctx.headings.map((x) => x.level)).toEqual([2, 3, 4])
    expect(slugify('Café – Crème brûlée')).toBe('cafe-creme-brulee')
  })

  it('renders lists, toggles, callouts, columns and tables accessibly', () => {
    const html = render([
      block('numberedListItem', [text('one')], { start: 3 }),
      block('numberedListItem', [text('two')]),
      block('bulletListItem', [text('bullet')], {}, [block('bulletListItem', [text('nested')])]),
      block('checkListItem', [text('done')], { checked: true }),
      block('toggleListItem', [text('More')], {}, [p('inside')]),
      block('callout', [text('Note')], { icon: '💡' }),
      block('columnList', [], {}, [
        block('column', [], { width: 2 }, [p('left')]),
        block('column', [], { width: 1 }, [p('right')]),
      ]),
      block('table', {
        type: 'tableContent',
        headerRows: 1,
        headerCols: 1,
        rows: [{ cells: [[text('a')], [text('b')]] }, { cells: [[text('c')], [text('d')]] }],
      }),
    ])
    expect(html).toContain('<ol start="3"><li>one</li><li>two</li></ol>')
    expect(html).toContain('<ul><li>bullet<ul><li>nested</li></ul></li></ul>')
    expect(html).toContain('<span class="tp-sr">Done: </span>done')
    expect(html).toContain('<details class="tp-toggle"><summary>More</summary><p>inside</p></details>')
    expect(html).toContain('role="note"')
    expect(html).toContain('style="grid-template-columns:minmax(0,2fr) minmax(0,1fr)"')
    expect(html).toContain('class="tp-table" role="region" tabindex="0" aria-label="Table"')
    expect(html).toContain('<thead><tr><th scope="col">a</th><th scope="col">b</th></tr></thead>')
    expect(html).toContain('<th scope="row">c</th><td>d</td>')
  })

  it('gives images their size and lazy loading, and links external media instead of loading them', () => {
    const html = render([
      block('image', [], { url: 'tp-file:f1', caption: 'Chart', previewWidth: 200 }),
      block('image', [], { url: 'https://example.org/remote.png', caption: 'Remote' }),
      block('file', [], { url: 'tp-file:f1', name: 'a.png' }),
      block('image', [], { url: 'tp-file:missing' }),
    ])
    expect(html).toContain(
      '<img src="/site/media/a.123.png" alt="Chart" width="200" height="100" loading="lazy" decoding="async">',
    )
    expect(html).toContain('<a href="https://example.org/remote.png" rel="noopener">Remote</a>')
    expect(html).not.toContain('<img src="https://')
    expect(html).toContain('download="a.png"')
    expect(html).toContain('2 KB')
  })

  it('drops internal database properties', () => {
    const view: ResolvedDatabaseView = {
      databaseId: 'd',
      viewId: 'v',
      title: 'Tasks',
      columns: [
        { id: 't', name: 'Name' },
        { id: 'secret', name: 'Secret', internal: true },
        { id: 'n', name: 'Count' },
      ],
      rows: [{ pageId: 'published', title: 'Row', values: { secret: 'classified', n: 1234.5 } }],
    }
    const html = render([block('databaseView', [], { databaseId: 'd', viewId: 'v' })], { databaseView: () => view })
    expect(html).not.toContain('Secret')
    expect(html).not.toContain('classified')
    expect(html).toContain('<th scope="row"><a href="/site/published">Row</a></th><td>1,234.5</td>')
  })

  it('reports content it leaves out', () => {
    const ctx = context()
    renderBlocks([{ type: 'somethingNew' }, block('databaseView', [], { databaseId: 'x', viewId: 'y' })], ctx)
    expect(ctx.warnings).toHaveLength(2)
  })

  it('moves inline styles into the style sheet', () => {
    const sheet = new StyleSheet()
    const html = externaliseStyles(
      '<div class="a" style="color: red; --x: 1">x</div><style>.k{color:blue}</style><span style=\'top:0\'>',
      sheet,
    )
    expect(html).not.toMatch(/style/)
    expect(html).toMatch(/^<div class="a s-[a-z0-9]+">x<\/div><span class="s-[a-z0-9]+">$/)
    expect(sheet.css()).toContain('.k{color:blue}')
    expect(sheet.css()).toContain('color: red !important;--x: 1 !important')
  })

  it('renders math with KaTeX and never trusts commands that load or run', () => {
    expect(renderMath('x^2', false)).toContain('class="katex"')
    const evil = renderMath(
      '\\href{javascript:alert(1)}{x} \\includegraphics{https://example.org/a.png} \\url{javascript:x}',
      true,
    )
    expect(evil).not.toMatch(/href=|<img|<a /)
  })
})
