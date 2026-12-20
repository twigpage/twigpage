import { describe, expect, it } from 'vitest'
import { blocksToText, markdownToBlocks } from '../../src/markdown/index.ts'

type Loose = { type: string; props: Record<string, unknown>; content?: unknown; children: Loose[] }

const strict = {
  onError: (error: unknown) => {
    throw error
  },
}
const read = (markdown: string) => markdownToBlocks(markdown, strict) as unknown as Loose[]
const warnings = (markdown: string) => {
  const found: string[] = []
  markdownToBlocks(markdown, { ...strict, onWarning: (message) => found.push(message) })
  return found
}
const own = (block: Loose) => blocksToText([{ ...block, children: [] }] as never)
/** Type, own text and children of every block. */
const outline = (blocks: Loose[]): unknown[] =>
  blocks.map((block) => [block.type, own(block), ...(block.children.length ? [outline(block.children)] : [])])

describe('<details>', () => {
  it.each([
    ['in separate blocks', '<details>\n<summary>T</summary>\n\nBody\n\n</details>'],
    ['on one line', '<details><summary>T</summary>Body</details>'],
    ['without blank lines', '<details open>\n  <summary>T</summary>\n    Body\n</details>'],
    ['with the end tag in the last paragraph', '<details>\n<summary>T</summary>\n\nBody</details>'],
    ['without an end tag', '<details>\n<summary>T</summary>\n\nBody'],
    ['with comments', '<!-- a -->\n<details><!-- <summary>x</summary> -->\n<summary>T</summary>\n\nBody\n\n</details>'],
  ])('becomes a toggle: %s', (_, markdown) => {
    expect(outline(read(markdown))).toEqual([['toggleListItem', 'T', [['paragraph', 'Body']]]])
  })

  it('keeps Markdown in the summary and in the content, and what stands around it', () => {
    const blocks = read(
      'Before\n\n<details>\n<summary><b>Bold</b> and $1\\,m$</summary>\n\n- a\n- b\n\n```\n<code>\n```\n\n</details>\nAfter',
    )
    expect(outline(blocks)).toEqual([
      ['paragraph', 'Before'],
      [
        'toggleListItem',
        'Bold and 1\\,m',
        [
          ['bulletListItem', 'a'],
          ['bulletListItem', 'b'],
          ['codeBlock', '<code>'],
        ],
      ],
      ['paragraph', 'After'],
    ])
    expect(blocks[1]!.content).toEqual([
      { type: 'text', text: 'Bold', styles: { bold: true } },
      { type: 'text', text: ' and ', styles: {} },
      { type: 'inlineMath', props: { source: '1\\,m' } },
    ])
  })

  it('can be nested, stand in a list and hold a table', () => {
    const inner = '<details>\n<summary>Inner</summary>\n\nx\n\n</details>'
    expect(outline(read(`<details>\n<summary>Outer</summary>\n\n${inner}\n\ny\n</details>\n\nz`))).toEqual([
      [
        'toggleListItem',
        'Outer',
        [
          ['toggleListItem', 'Inner', [['paragraph', 'x']]],
          ['paragraph', 'y'],
        ],
      ],
      ['paragraph', 'z'],
    ])
    expect(outline(read(`- a\n\n${inner.replace(/^(?=.)/gm, '  ')}\n- b`))).toEqual([
      ['bulletListItem', 'a', [['toggleListItem', 'Inner', [['paragraph', 'x']]]]],
      ['bulletListItem', 'b'],
    ])
    const table = '<table><tr><td>c</td></tr></table>'
    expect(outline(read(`<details>\n<summary>T</summary>\n\n${table}\n</details>\nnext`))).toEqual([
      ['toggleListItem', 'T', [['table', 'c']]],
      ['paragraph', 'next'],
    ])
  })

  it('takes a heading in the summary for the level and needs no summary', () => {
    for (const summary of ['<h2>T</h2>', '\n\n## T\n\n']) {
      const [toggle] = read(`<details>\n<summary>${summary}</summary>\n\nBody\n\n</details>`)
      expect(toggle).toMatchObject({ type: 'heading', props: { level: 2, isToggleable: true } })
      expect(own(toggle!)).toBe('T')
    }
    expect(outline(read('<details>\n\nBody\n\n</details>'))).toEqual([
      ['toggleListItem', 'Details', [['paragraph', 'Body']]],
    ])
  })

  it('stays fast and complete when nested thousands of times', () => {
    const start = performance.now()
    const blocks = read(`${'<details>\n\n'.repeat(5000)}deep${'</details>'.repeat(5000)}\n\nafter`)
    expect(performance.now() - start).toBeLessThan(2000)
    expect(blocksToText(blocks as never)).toContain('deep')
    expect(outline(blocks).at(-1)).toEqual(['paragraph', 'after'])
  })
})

describe('titles of directives', () => {
  it.each([
    ':::toggle[T $x$]\nBody\n:::',
    ':::toggle{title="T $x$"}\nBody\n:::',
    ':::toggle{label="T $x$"}\nBody\n:::',
    ':::toggle[]{title="T $x$"}\nBody\n:::',
    ':::details[T $x$]\nBody\n:::',
  ])('reads %s', (markdown) => {
    expect(outline(read(markdown))).toEqual([['toggleListItem', 'T x', [['paragraph', 'Body']]]])
    expect(warnings(markdown)).toEqual([])
  })

  it('reads them for toggle headings, callouts and containers it does not know', () => {
    expect(read(':::toggle{title="T" level=2}\nBody\n:::')[0]).toMatchObject({ type: 'heading', props: { level: 2 } })
    for (const markdown of [':::note{title="T"}\nBody\n:::', ':::callout{title="T"}\nBody\n:::'])
      expect(outline(read(markdown))).toEqual([['callout', 'T', [['paragraph', 'Body']]]])
    expect(outline(read(':::panel{title="T"}\nBody\n:::'))).toEqual([
      ['paragraph', 'T'],
      ['paragraph', 'Body'],
    ])
  })
})

describe('what cannot be taken over', () => {
  it('is named in a warning', () => {
    expect(warnings(':::toggle[A]{title=B colour=red align=middle level=9}\nx\n:::')).toEqual([
      ':::toggle: the attribute "colour" is not known and was left out.',
      'align="middle" is not known and was left out; use left, center, right or justify.',
      ':::toggle: title="B" was left out, because there is another title.',
      ':::toggle: level="9" was left out; it is a number from 1 to 6.',
    ])
    expect(warnings('::video{src=tp-file:f caption=c width=50%}')).toEqual([
      '::video: the attribute "caption" is not known and was left out.',
      '::video: width="50%" was left out; it is a number of pixels.',
    ])
    expect(warnings('![a](b){size=3}')).toEqual(['Image: the attribute "size" is not known and was left out.'])
    expect(warnings(':date[2030-01-31]{format=long} :color[a]{color=red}')).toEqual([
      ':date: the attribute "format" is not known and was left out.',
      ':color: the attribute "color" is not known and was left out.',
    ])
    expect(warnings(':::panel\nx\n:::')).toEqual([':::panel is not known here; its content was kept without it.'])
    expect(warnings('<img src="a.png">')).toEqual([
      'The HTML <img src="a.png"> was left out; use ![caption](address) for images.',
    ])
  })

  it('warns about link definitions without a link, which look like a note', () => {
    expect(warnings('[TODO]: fix')).toEqual([
      '[TODO]: is the address for a link, but no link uses it, so it was left out.',
    ])
    expect(warnings('[a]\n\n[a]: https://example.com\n[//]: # (comment)')).toEqual([])
  })

  it('says everything once and not endlessly', () => {
    expect(warnings(':date[a]{x=1} :date[b]{x=2}')).toHaveLength(1)
    const many = Array.from({ length: 100 }, (_, i) => `::toc{a${i}=1}`).join('\n')
    expect(warnings(many)).toHaveLength(20)
  })

  it('has no warnings for what Twigpage writes', () => {
    const markdown = [
      ':::callout{icon="⚠️" background=yellow text=red}\na\n:::',
      ':::toggle[a]{level=2 align=center text=red background=blue}\na\n:::',
      '::::columns\n:::column{width=2}\na\n:::\n:::column\nb\n:::\n::::',
      '::toc\n::child-pages\n::database[T]{id=a view=b}\n::bookmark{url="https://example.com" title=a description=b}',
      '::video[a]{src=tp-file:a name=b width=480 align=center background=red}\n::file[a]{src=tp-file:a name=b}',
      '::table{header-rows=0 header-cols=1 widths=100,200 text=red}\n| a | b |\n|---|---|',
      ':date[2030-01-31]{end=2030-02-02} :color[a]{text=red background=blue}',
      '![a](tp-file:a "b"){width=320 align=center background=red}',
    ].join('\n\n')
    expect(warnings(markdown)).toEqual([])
  })

  it('keeps footnotes nothing refers to, and text below an HTML table', () => {
    expect(outline(read('a\n\n[^n]: Note.'))).toEqual([
      ['paragraph', 'a'],
      ['paragraph', '[n] Note.'],
    ])
    expect(outline(read('<table><tr><td>a</td></tr></table>\nbelow'))).toEqual([
      ['table', 'a'],
      ['paragraph', 'below'],
    ])
  })
})
