import { describe, expect, it } from 'vitest'
import { blocksToMarkdown, markdownToBlocks } from '../../src/markdown/index.ts'
import { normalise } from './normalise.ts'

const text = (value: string, styles: Record<string, unknown> = {}) => ({ type: 'text', text: value, styles })
const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content })
const write = (...blocks: unknown[]) => blocksToMarkdown(blocks as never).trimEnd()

/** The blocks as Markdown, after a check that it reads back to the same blocks. */
function exact(...blocks: unknown[]): string {
  const markdown = write(...blocks)
  expect(normalise(markdownToBlocks(markdown)), markdown).toEqual(normalise(blocks))
  return markdown
}

describe('escapes in written Markdown', () => {
  it.each([
    '9.5 at 08:00',
    'Decision: yes',
    '[A3-001] done, see [B] and [x] too',
    '[ ] not a list',
    'C:\\Users\\name, \\d+ and \\cdot',
    'snake_case, _private and __init',
    '5 * 3 and 2*3',
    '~5 minutes',
    '#tag, C# and # alone',
    '-x, +1 and =2',
    '1.5 and 1.x',
    '2030 was good',
    'a | b',
    'a < b, <5 ms and x <- y',
    'x => y',
    'Hello! Really? (yes)',
    'me@home and @name',
    'R&D & more',
    '{a} and {b=c}',
    'key:value ::toc :::',
    'www.example.com',
    'a ^ b',
    '$5 and $10',
  ])('writes %s without any', (value) => {
    expect(exact(paragraph(text(value)))).toBe(value)
  })

  it('writes none beside marks, in titles, headings and cells', () => {
    expect(exact(paragraph(text('Decision:', { bold: true }), text(' yes')))).toBe('**Decision:** yes')
    expect(exact({ type: 'heading', props: { level: 2 }, content: [text('1. Plan [A3-001]: C#')] })).toBe(
      '## 1. Plan [A3-001]: C#',
    )
    expect(exact({ type: 'toggleListItem', content: [text('1. Plan [A3-001]: 9.5')] })).toBe(
      ':::toggle[1. Plan [A3-001]: 9.5]\n:::',
    )
    const address = {
      type: 'link',
      href: 'https://a.example/b_c',
      content: [text('https://a.example/b_c and d@e.example')],
    }
    expect(exact(paragraph(address))).toBe('[https://a.example/b_c and d@e.example](https://a.example/b_c)')
    for (const value of [
      '<3@b> and <https://c.example>',
      'https://a.example/[b',
      'https://a.example/(b',
      'http://a.example/]',
    ])
      exact(paragraph(text('before'), { ...address, content: [text(value)] }))
    exact(paragraph(text('before'), { ...address, content: [text('https://a.example/'), text('b]c', { code: true })] }))
    const cell = (value: string) => ({ type: 'tableCell', content: [text(value)] })
    const rows = [{ cells: [cell('- 1.'), cell('# 08:00')] }, { cells: [cell('[x] a'), cell('9.5')] }]
    expect(exact({ type: 'table', content: { type: 'tableContent', headerRows: 1, rows } })).toBe(
      '| - 1. | # 08:00 |\n| --- | --- |\n| [x] a | 9.5 |',
    )
  })

  it.each([
    ['1. a', '1\\. a'],
    ['12) a', '12\\) a'],
    ['1.', '1\\.'],
    ['- a', '\\- a'],
    ['+ a', '\\+ a'],
    ['* a', '\\* a'],
    ['# a', '\\# a'],
    ['> a', '\\> a'],
    ['---', '\\---'],
    ['===', '\\==='],
    ['::toc', '\\::toc'],
    [':::', '\\:::'],
    ['[a]: b', '\\[a]: b'],
    ['[^a]: b', '\\[^a]: b'],
    ['{align=center} a', '\\{align=center} a'],
    ['[a](b)', '[a\\](b)'],
    ['![a](b)', '\\![a\\](b)'],
    ['a^[b]', 'a\\^[b]'],
    ['*a*', '\\*a\\*'],
    ['_a_', '\\_a\\_'],
    ['~~a~~', '\\~\\~a\\~\\~'],
    ['`a`', '\\`a\\`'],
    ['<b>', '\\<b>'],
    ['&amp;', '\\&amp;'],
    ['\\*', '\\\\*'],
    [':date[x]', '\\:date[x]'],
    ['https://example.com', 'https\\://example.com'],
    ['a@b.example', 'a\\@b.example'],
    ['mailto:a@b', 'mailto:a\\@b'],
    ['$x$', '\\$x$'],
    ['$$', '\\$\\$'],
  ])('escapes what would be markup in %s', (value, markdown) => {
    expect(exact(paragraph(text(value)))).toBe(markdown)
  })

  it('escapes only what its place makes markup', () => {
    expect(exact({ type: 'bulletListItem', content: [text('[ ] a')] })).toBe('- \\[ ] a')
    expect(exact({ type: 'checkListItem', content: [text('[ ] a')] })).toBe('- [ ] [ ] a')
    expect(exact({ type: 'heading', content: [text('a #')] })).toBe('# a \\#')
    expect(exact({ type: 'toggleListItem', content: [text('a] b')] })).toBe(':::toggle[a\\] b]\n:::')
    expect(exact({ type: 'quote', content: [text('[!note]')] })).toBe('> \\[!note]')
    expect(exact(paragraph(text('[a\n[^b]: c')))).toBe('\\[a\\\n\\[^b]: c')
    expect(exact(paragraph(text('a\n- b')))).toBe('a\\\n\\- b')
    expect(exact(paragraph(text('a | b\n--- | ---')))).toBe('a | b\\\n\\--- | ---')
    expect(exact({ type: 'paragraph', props: { textColor: 'red' }, content: [text('- a')] })).toBe('{text=red} - a')
  })

  it('sees marks, mentions and formulas around the text', () => {
    const date = { type: 'dateMention', props: { date: '2030-01-31', end: '' } }
    expect(exact(paragraph(text('5*3 '), text('b', { bold: true })))).toBe('5\\*3 **b**')
    expect(exact(paragraph(date, text('{end=2031-01-01}')))).toBe(':date[2030-01-31]\\{end=2031-01-01}')
    exact(paragraph(text('a:'), date))
    for (const before of ['<', '<5']) {
      exact(paragraph(text(before), { type: 'inlineMath', props: { source: 'a@b.example> ' } }))
      exact(paragraph(text(before), text('a@b.example>', { code: true })))
    }
    const bracket = { type: 'inlineMath', props: { source: '\\]' } }
    expect(exact(paragraph(text('[a '), bracket, text(']: b')))).toBe('\\[a $\\]$]: b')
    exact(paragraph(text('x\n[^'), { type: 'inlineMath', props: { source: '\\]:a' } }, text(' b')))
    exact(paragraph(text('::'), date))
    exact(paragraph(text('($5'), { type: 'inlineMath', props: { source: 'x' } }))
    exact(paragraph(text('($5'), text('x$', { bold: true }), text(' and $')))
    exact(paragraph(text('a\\'), text('b', { italic: true })))
    exact({ type: 'image', props: { url: 'https://example.com/$a$', caption: '$5', name: 'b$ *' } })
  })

  it('keeps links at the start of a line that look like definitions', () => {
    const link = (...content: unknown[]) => ({ type: 'link', href: 'https://example.com', content })
    const code = (value: string) => text(value, { code: true })
    for (const parts of [
      [code(']:a')],
      [text('b'), code(']: a')],
      [text('^'), code(']:a')],
      [text('^a]: b')],
      [text('^]:a')],
      [text('^a\tb]:')],
    ])
      for (const type of ['paragraph', 'bulletListItem', 'quote', 'callout']) {
        exact({ type, content: [link(...parts)] })
        exact({ type, content: [text('x\n'), link(...parts)] })
      }
  })

  it('keeps the dollars, brackets and names of mentioned pages from reaching into the text', () => {
    const names = { page: () => ({ title: '$5 [x', url: '' }), user: () => 'a*b <c:' }
    const content = [
      { type: 'pageMention', props: { pageId: 'p1', blockId: '' } },
      text(' is 5$ and 2*3 > '),
      { type: 'userMention', props: { userId: 'u1' } },
      text(' > 1*2'),
    ]
    const markdown = blocksToMarkdown([paragraph(...content)] as never, { names })
    expect(normalise(markdownToBlocks(markdown)), markdown).toEqual(normalise([paragraph(...content)]))
  })
})
