import { describe, expect, it } from 'vitest'
import { blocksToMarkdown, blocksToText, markdownToBlocks } from '../../src/markdown/index.ts'

type Loose = { type: string; props: Record<string, unknown>; content?: unknown; children: Loose[] }
type Item = { type: string; text?: string; href?: string; styles?: Record<string, unknown>; content?: Item[] }
/** Fails on the plain-text fallback, which would make every check here pass for the wrong reason. */
const strict = {
  onError: (error: unknown) => {
    throw error
  },
}
const read = (markdown: string) => markdownToBlocks(markdown, strict) as unknown as Loose[]
const items = (block: Loose | undefined) => (block?.content as Item[] | undefined) ?? []
const allBlocks = (blocks: Loose[]): Loose[] => blocks.flatMap((block) => [block, ...allBlocks(block.children)])
const hrefs = (blocks: Loose[]) =>
  allBlocks(blocks).flatMap((block) => items(block).flatMap((item) => (item.type === 'link' ? [item.href] : [])))

/** Milliseconds one call takes. Linear inputs of this size take a few milliseconds, so the limits are generous. */
const time = (run: () => unknown): number => {
  const start = performance.now()
  run()
  return performance.now() - start
}

describe('Markdown reader against hostile input', () => {
  /*
   * Each input made one of our regular expressions backtrack: quadratic (100 KB took 2 to 10 seconds) or, for the
   * attribute prefix, exponential (a paragraph of 100 characters took minutes).
   */
  const quadratic: Record<string, string> = {
    'spaces inside a paragraph': `a${' '.repeat(100_000)}b`,
    'tabs inside a paragraph': `a${'\t'.repeat(100_000)}b`,
    'spaces after a line break': `a\nb${' '.repeat(100_000)}c`,
    'spaces after an alert marker': `> [!note]${' '.repeat(100_000)}x`,
    'a word as image attributes': `![a](b){${'a'.repeat(100_000)}}`,
    'a word as HTML table attributes': `<table ${'a'.repeat(100_000)}>`,
    'table tags without an end': `<table>${'<td '.repeat(25_000)}`,
    'angle brackets in an HTML block': `<div>\n${'<'.repeat(100_000)}`,
    'blank lines inside an HTML block': `<pre>${'\n'.repeat(100_000)}a</pre>`,
    'attribute prefix without spaces': `{${'align=left'.repeat(9)}`,
  }
  for (const [name, markdown] of Object.entries(quadratic)) {
    it(`reads ${name} in linear time`, () => {
      expect(time(() => markdownToBlocks(markdown, strict))).toBeLessThan(1000)
    })
  }

  it('reads math runs that never close in linear time', () => {
    // Runs of falling length: every `$$…` opener searched the rest of the paragraph for its closing run.
    let markdown = ''
    for (let k = 2400; k >= 2; k--) markdown += `${'$'.repeat(k)}a`
    expect(markdown.length).toBeGreaterThan(2_800_000)
    expect(time(() => markdownToBlocks(markdown, strict))).toBeLessThan(2500)
  })

  it('reads huge tables as text beyond a cell budget instead of exhausting memory', () => {
    // Before: every cell cost about 2 KB while reading, so a 5 MB table needed several GB and crashed the process.
    const row = `${'|a'.repeat(1000)}\n`
    const gfm = `${row}${'|-'.repeat(1000)}\n${row.repeat(1000)}`
    const html = `<table>${'<tr>'.concat('<td>a'.repeat(1000)).repeat(100)}</table>`
    for (const markdown of [gfm, html]) {
      const before = process.memoryUsage().heapUsed
      let blocks: Loose[] = []
      const ms = time(() => {
        blocks = read(markdown)
      })
      expect(ms).toBeLessThan(3000)
      expect(process.memoryUsage().heapUsed - before).toBeLessThan(600_000_000)
      expect(blocksToText(blocks as never).length).toBeGreaterThan(1000)
    }
    // Ordinary tables are unaffected.
    expect(read('| a | b |\n| - | - |\n| 1 | 2 |')[0]!.type).toBe('table')
  })

  it('still reads what the rewritten expressions read', () => {
    const [paragraph] = read('a  \t\n   b')
    expect(items(paragraph)).toEqual([{ type: 'text', text: 'a b', styles: {} }])
    expect(read('{align=center text=red} x')[0]!.props).toMatchObject({ textAlignment: 'center', textColor: 'red' })
    expect(read('{align="center"} x')[0]!.props).toMatchObject({ textAlignment: 'center' })
    expect(read('![a](https://example.com/a.png){width=200 align=center}')[0]!.props).toMatchObject({
      previewWidth: 200,
      textAlignment: 'center',
    })
    const table = read('<table data-header-rows="1"><tr><th data-align="right">a</th></tr><tr><td>b</td></tr></table>')
    expect(table[0]!.type).toBe('table')
    expect(read('<div>\n<b>x</b> y\n</div>')[0]).toMatchObject({ content: [{ text: 'x y' }] })
    expect(read('<pre>\na\n</pre>\n\n\n')[0]).toMatchObject({ type: 'paragraph' })
    expect(read('a $$x$$ b $$$y$$$')[0]).toMatchObject({
      content: [{ text: 'a ' }, { type: 'inlineMath' }, { text: ' b ' }, { type: 'inlineMath' }],
    })
  })
})

describe('Markdown writer and text extraction against deep nesting', () => {
  const nested = (depth: number, type: string): Loose[] => {
    let block: Loose = { type, props: {}, content: [{ type: 'text', text: `t${depth}`, styles: {} }], children: [] }
    for (let i = depth - 1; i >= 0; i--)
      block = { type, props: {}, content: [{ type: 'text', text: `t${i}`, styles: {} }], children: [block] }
    return [block]
  }

  for (const type of ['bulletListItem', 'quote', 'paragraph', 'toggleListItem']) {
    it(`writes ${type} nested 5,000 levels deep without a stack overflow, keeping all text`, () => {
      const blocks = nested(5000, type)
      let markdown = ''
      const ms = time(() => {
        markdown = blocksToMarkdown(blocks as never)
      })
      expect(ms).toBeLessThan(2000)
      // Nesting is flattened below a fixed depth, so the output grows linearly, not with the square of the depth.
      expect(markdown.length).toBeLessThan(3_000_000)
      const text = blocksToText(markdownToBlocks(markdown, strict) as never)
      expect(text).toContain('t0')
      expect(text).toContain('t2500')
      expect(text).toContain('t5000')
    })
  }

  it('extracts text of blocks nested 100,000 levels deep', () => {
    const blocks = nested(100_000, 'bulletListItem')
    let text = ''
    expect(() => {
      text = blocksToText(blocks as never)
    }).not.toThrow()
    expect(text.split('\n')).toHaveLength(100_001)
  })
})

describe('Markdown reader and object keys', () => {
  it('does not take inherited properties for HTML tags, directives, entities or languages', () => {
    const blocks = read(
      '<constructor>a</constructor> b\n\n:::constructor\nx\n:::\n\n<div>&constructor; &hasOwnProperty;</div>\n\n```constructor\nx\n```',
    )
    for (const item of items(blocks[0])) expect(Object.keys(item.styles ?? {})).toEqual([])
    expect(blocks.map((block) => block.type)).toEqual(['paragraph', 'paragraph', 'paragraph', 'codeBlock'])
    expect(items(blocks[2])[0]!.text).toBe('&constructor; &hasOwnProperty;')
    expect(blocks[3]!.props['language']).toBe('text')
  })

  it('keeps __proto__ in attributes as plain data', () => {
    const blocks = read('::bookmark{__proto__=x url=https://example.com}\n\n{__proto__=x} a')
    expect(Object.getPrototypeOf(blocks[0]!.props)).toBe(Object.prototype)
    expect(({} as Record<string, unknown>)['x']).toBeUndefined()
    expect(blocks[0]!.props['url']).toBe('https://example.com')
  })
})

describe('Markdown reader and dangerous addresses', () => {
  const dangerous = [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    '&#106;avascript:alert(1)',
    '&#x6A;avascript&#58;alert(1)',
    'javascript&colon;alert(1)',
    '\u0001javascript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'data:image/svg+xml,<svg onload=alert(1)>',
  ]

  it('drops links whose address a browser would run, and keeps their text', () => {
    for (const url of dangerous) {
      const destination = `<${url.replace(/[<>]/g, (c) => `\\${c}`)}>`
      const markdown = [
        `[click](${destination})`,
        `<a href="${url.replace(/"/g, '&quot;')}">html</a>`,
        `[ref][r]\n\n[r]: ${destination}`,
      ].join('\n\n')
      const blocks = read(markdown)
      expect(hrefs(blocks), url).toEqual([])
      expect(blocksToText(blocks as never), url).toContain('click')
    }
    expect(hrefs(read('<javascript:alert(1)>'))).toEqual([])
  })

  it('drops such addresses from images, media and bookmarks', () => {
    for (const url of dangerous) {
      const destination = `<${url.replace(/[<>]/g, (c) => `\\${c}`)}>`
      const quoted = url.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/\t/g, '&#9;')
      const blocks = read(
        [
          `![alt](${destination})`,
          `::image{src="${quoted}"}`,
          `::video{src="${quoted}"}`,
          `::file{src="${quoted}"}`,
          `::bookmark{url="${quoted}"}`,
        ].join('\n\n'),
      )
      expect(
        blocks.map((block) => block.props['url']),
        url,
      ).toEqual(['', '', '', '', ''])
    }
  })

  it('keeps ordinary addresses', () => {
    const safe = ['https://example.com/a?b=1', 'mailto:someone@example.com', 'tp-file:abc', '/relative', '#anchor']
    for (const url of safe) {
      expect(hrefs(read(`[a](<${url}>)`)), url).toEqual([url])
      expect(read(`::bookmark{url="${url}"}`)[0]!.props['url'], url).toBe(url)
    }
    expect(read('![a](data:image/png;base64,AAAA)')[0]!.props['url']).toBe('data:image/png;base64,AAAA')
    expect(read('![a](tp-file:f1)')[0]!.props['url']).toBe('tp-file:f1')
  })
})
