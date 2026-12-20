import { describe, expect, it } from 'vitest'
import { blocksToMarkdown, markdownToBlocks } from '../../src/markdown/index.ts'
import { normalise } from './normalise.ts'

type Item = { type: string; text?: string; href?: string; props?: Record<string, string>; content?: Item[] }
type Loose = { type: string; props: Record<string, unknown>; content?: unknown; children: Loose[] }

const read = (markdown: string) => markdownToBlocks(markdown) as unknown as Loose[]
const write = (blocks: unknown[]) => blocksToMarkdown(blocks as never)
const inline = (markdown: string) => (read(markdown)[0]?.content as Item[] | undefined) ?? []
const formulas = (items: Item[]) =>
  items.filter((item) => item.type === 'inlineMath').map((item) => item.props!['source'])
const formula = (source: string): Item => ({ type: 'inlineMath', props: { source } })
const text = (value: string) => ({ type: 'text', text: value, styles: {} })

/** Sources people and language models write, every backslash a single one. */
const SOURCES = [
  '25\\,cm',
  '\\{1, 2\\}',
  '100\\,\\%',
  '8 \\cdot 4 = 32',
  'x',
  '\\frac{a}{b}',
  'a_1 * b_2 * c_3',
  '[0, 1)',
  '\\sqrt[3]{x}',
  'a < b > c',
  '\\text{costs \\$5}',
  '\\|x\\|',
  "f'(x) \\\\ y",
  '50\\,€',
]

describe('formulas within a line', () => {
  it.each(SOURCES)('reads $%s$ with every backslash and writes it the same way', (source) => {
    expect(inline(`$${source}$`)).toEqual([formula(source)])
    expect(inline(`Before $${source}$, after.`)).toEqual([text('Before '), formula(source), text(', after.')])
    expect(write(read(`Before $${source}$, after.`))).toBe(`Before $${source}$, after.\n`)
  })

  it.each(SOURCES)('keeps %s in headings, lists, quotes, titles, cells and beside marks', (source) => {
    const content = [text('a '), formula(source), text(' b')]
    const cells = [
      { type: 'tableCell', content },
      { type: 'tableCell', props: { colspan: 1 }, content },
    ]
    const wide = [{ type: 'tableCell', props: { colspan: 2 }, content }]
    const blocks = [
      ...['paragraph', 'heading', 'bulletListItem', 'numberedListItem', 'checkListItem', 'toggleListItem', 'quote'].map(
        (type) => ({ type, props: {}, content }),
      ),
      { type: 'callout', content },
      { type: 'heading', props: { isToggleable: true, level: 2 }, content },
      { type: 'table', content: { type: 'tableContent', rows: [{ cells }, { cells }] } },
      { type: 'table', content: { type: 'tableContent', rows: [{ cells: wide }, { cells }] } },
      { type: 'paragraph', content: [{ ...text('x'), styles: { bold: true } }, formula(source), text('1')] },
      { type: 'paragraph', content: [formula(source), formula(source)] },
    ]
    const markdown = write(blocks)
    expect(normalise(read(markdown)), markdown).toEqual(normalise(blocks))
  })

  it('reads formulas in headings, list items, cells and titles', () => {
    for (const markdown of ['# a $1\\,m$', '- a $1\\,m$', '> a $1\\,m$', ':::toggle[a $1\\,m$]\nx\n:::'])
      expect(inline(markdown), markdown).toEqual([text('a '), formula('1\\,m')])
    const table = read('| a |\n| - |\n| $1\\,m$ |')[0]!.content as { rows: { cells: { content: Item[] }[] }[] }
    expect(table.rows[1]!.cells[0]!.content).toEqual([formula('1\\,m')])
    expect(inline(':::toggle[Interval $[0, 1)$]{level=2}\nx\n:::')).toEqual([text('Interval '), formula('[0, 1)')])
  })

  it('keeps a formula in the text of a link or a caption as it was written', () => {
    const [link] = inline('[about $1\\,m$](https://example.com)')
    expect(link).toMatchObject({ type: 'link', content: [{ text: 'about $1\\,m$' }] })
    expect(read('![about $1\\,m$](https://example.com/a.png)')[0]!.props['caption']).toBe('about $1\\,m$')
    expect(read('::file[about $$1\\,m$$]{src=tp-file:f}')[0]!.props['caption']).toBe('about $$1\\,m$$')
  })

  it.each([
    '$5 and $10',
    'It costs $5 or $10.',
    'between $5 and 10$',
    '5$, later 10$',
    'US$5 and US$6',
    '$1,000-$2,000',
    '$5/$10',
    'a single $',
    '$ 5 $',
    '$HOME/$USER',
    '$PATH:$HOME',
    `$\{A}$\{B}`,
  ])('leaves the dollars of %s alone', (value) => {
    expect(inline(value)).toEqual([text(value)])
    expect(write(read(value))).toBe(`${value}\n`)
  })

  it('tells formulas from dollars around them', () => {
    expect(formulas(inline('For $5 you get $n$ pieces, the $k$th and $m$-th free: ($x$).'))).toEqual([
      'n',
      'k',
      'm',
      'x',
    ])
    expect(inline('\\$a$')).toEqual([text('$a$')])
    const both = [{ type: 'paragraph', content: [text('$a$ or '), formula('a'), text(' or $b $c$d$')] }]
    expect(normalise(read(write(both)))).toEqual(normalise(both))
  })

  it('reads \\(…\\), unless it is prose in escaped brackets', () => {
    expect(inline('With \\(x^2\\) and \\( n \\).')).toEqual([
      text('With '),
      formula('x^2'),
      text(' and '),
      formula('n'),
      text('.'),
    ])
    expect(inline('As usual \\(see below\\).')).toEqual([text('As usual (see below).')])
    expect(inline('\\[a\\]\\(b\\)')).toEqual([text('[a](b)')])
    expect(inline('open \\(x')).toEqual([text('open (x')])
  })

  it('reads \\[ and \\] on lines of their own as a block', () => {
    expect(read('Text\n\\[\n25\\,cm\n\\]\nmore').map((block) => [block.type, block.content])).toEqual([
      ['paragraph', [text('Text')]],
      ['math', [text('25\\,cm')]],
      ['paragraph', [text('more')]],
    ])
    expect(read('\\[\n\na\n\n\\]').map((block) => block.type)).toEqual(['paragraph', 'paragraph', 'paragraph'])
  })

  it('reads :math with its source as it is', () => {
    expect(inline(':math[25\\,cm \\{a_1 * b_1\\}]')).toEqual([formula('25\\,cm \\{a_1 * b_1\\}')])
    expect(inline(':math[\\[0, 1)]')).toEqual([formula('[0, 1)')])
    expect(inline(':math{source="a&#10;b \\, &quot;"}')).toEqual([formula('a\nb \\, "')])
    expect(inline(':math{other=1}')).toEqual([text(':math{other=1}')])
  })
})
