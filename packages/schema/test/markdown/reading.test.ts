import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { createTwigpageSchema } from '../../src/editor/index.ts'
import { blocksToMarkdown, blocksToText, blockToMarkdown, markdownToBlocks } from '../../src/markdown/index.ts'
import { BLOCK_DEFAULTS } from '../../src/markdown/model.ts'
import { markdownish } from './fuzz-arbitraries.ts'
import { normalise } from './normalise.ts'
import { randomRuns } from './seed.ts'

const { seed, runs } = randomRuns('reading.test.ts', 1500)

type Loose = { type: string; props: Record<string, unknown>; content?: unknown; children: Loose[] }
const read = (markdown: string) => markdownToBlocks(markdown) as unknown as Loose[]
const text = (block: Loose | undefined) =>
  ((block?.content as { type: string; text?: string; content?: { text: string }[] }[]) ?? [])
    .map((item) => item.text ?? item.content?.map((c) => c.text).join('') ?? '')
    .join('')

describe('Markdown written by people and language models', () => {
  it('reads common syntax', () => {
    const blocks = read(
      [
        'Title',
        '=====',
        '',
        'Text with *emphasis*, __strong__, ~~gone~~ and `code`,',
        'wrapped onto a second line.  ',
        'Hard break above.',
        '',
        '* loose',
        '',
        '* list',
        '',
        '3. three',
        '4. four',
        '',
        '- [x] done',
        '- [ ] open',
        '',
        'Before code:',
        '',
        '    indented code',
        '',
        '***',
      ].join('\n'),
    )
    expect(blocks.map((b) => b.type)).toEqual([
      'heading',
      'paragraph',
      'bulletListItem',
      'bulletListItem',
      'numberedListItem',
      'numberedListItem',
      'checkListItem',
      'checkListItem',
      'paragraph',
      'codeBlock',
      'divider',
    ])
    expect(text(blocks[1])).toBe(
      'Text with emphasis, strong, gone and code, wrapped onto a second line.\nHard break above.',
    )
    expect(blocks[4]!.props['start']).toBe(3)
    expect(blocks[5]!.props['start']).toBeUndefined()
    expect(blocks[6]!.props['checked']).toBe(true)
    expect(blocks[7]!.props['checked']).toBe(false)
  })

  it('resolves reference links and degrades footnotes to text', () => {
    const blocks = read('See [the docs][d] and a note[^n].\n\n[d]: https://example.com/docs\n[^n]: Footnote text.')
    const content = blocks[0]!.content as { type: string; href?: string }[]
    expect(content.find((c) => c.type === 'link')?.href).toBe('https://example.com/docs')
    expect(text(blocks[0])).toBe('See the docs and a note[n].')
    expect(text(blocks.at(-1))).toBe('[n] Footnote text.')
  })

  it('turns GitHub alerts and admonitions into callouts', () => {
    const blocks = read('> [!WARNING]\n> Be careful\n\n:::tip\nA tip\n:::')
    expect(blocks.map((b) => [b.type, b.props['backgroundColor'], text(b)])).toEqual([
      ['callout', 'yellow', 'Be careful'],
      ['callout', 'green', 'A tip'],
    ])
  })

  it('keeps raw HTML readable', () => {
    const blocks = read(
      '<div align="center">\n<b>Hello</b> &amp; welcome\n</div>\n\nUse <kbd>Ctrl</kbd> and <u>this</u> with List<String>.',
    )
    expect(text(blocks[0])).toBe('Hello & welcome')
    expect(text(blocks[1])).toBe('Use Ctrl and this with List<String>.')
    const styled = (blocks[1]!.content as { text: string; styles: Record<string, unknown> }[]).find(
      (c) => c.text === 'this',
    )
    expect(styled?.styles).toEqual({ underline: true })
  })

  it('keeps dollar amounts as text and reads math', () => {
    const blocks = read(
      'It costs $5 or $10.\n\n$$\nE = mc^2\n$$\n\nInline $$a^2$$ too.\n\n```mermaid\ngraph TD; A-->B\n```',
    )
    expect(text(blocks[0])).toBe('It costs $5 or $10.')
    expect(blocks[1]).toMatchObject({ type: 'math', content: [{ text: 'E = mc^2' }] })
    expect(blocks[2]!.content).toContainEqual({ type: 'inlineMath', props: { source: 'a^2' } })
    expect(blocks[3]!.type).toBe('mermaid')
  })

  it('reads our own syntax', () => {
    const blocks = read(
      [
        ':::callout{icon="⚠️" background=yellow}',
        'Careful',
        ':::',
        '',
        '::::columns',
        ':::column{width=2}',
        'Left',
        ':::',
        ':::column',
        'Right',
        ':::',
        '::::',
        '',
        ':::toggle[Details]',
        'Hidden',
        ':::',
        '',
        '::toc',
        '::database{id=d1 view=v1}',
        '',
        '{align=center text=red} See [Page](page:p1#b1), @[Ann](user:u1) on :date[2030-01-31]{end=2030-02-01}, :color[red]{text=red}.',
        '',
        '![A cat](tp-file:f1 "cat.png"){width=320}',
      ].join('\n'),
    )
    expect(blocks.map((b) => b.type)).toEqual([
      'callout',
      'columnList',
      'toggleListItem',
      'tableOfContents',
      'databaseView',
      'paragraph',
      'image',
    ])
    expect(blocks[1]!.children.map((c) => c.props['width'])).toEqual([2, 1])
    expect(blocks[4]!.props).toEqual({ databaseId: 'd1', viewId: 'v1' })
    expect(blocks[5]!.props).toMatchObject({ textAlignment: 'center', textColor: 'red' })
    expect(blocks[5]!.content).toEqual([
      { type: 'text', text: 'See ', styles: {} },
      { type: 'pageMention', props: { pageId: 'p1', blockId: 'b1' } },
      { type: 'text', text: ', ', styles: {} },
      { type: 'userMention', props: { userId: 'u1' } },
      { type: 'text', text: ' on ', styles: {} },
      { type: 'dateMention', props: { date: '2030-01-31', end: '2030-02-01' } },
      { type: 'text', text: ', ', styles: {} },
      { type: 'text', text: 'red', styles: { textColor: 'red' } },
      { type: 'text', text: '.', styles: {} },
    ])
    expect(blocks[6]!.props).toMatchObject({ url: 'tp-file:f1', caption: 'A cat', name: 'cat.png', previewWidth: 320 })
  })

  it('drops annotation comments', () => {
    const blocks = read('<!-- block a1 x -->\n# Title\n\n<!-- block b2 y -->\n1. one\n<!-- block c3 z -->\n2. two')
    expect(normalise(blocks)).toEqual(normalise(read('# Title\n\n1. one\n2. two')))
  })

  it('never throws and stays stable on arbitrary input', () => {
    fc.assert(
      fc.property(fc.oneof(markdownish, fc.string({ unit: 'binary', maxLength: 300 })), (markdown) => {
        const blocks = markdownToBlocks(markdown)
        expect(normalise(markdownToBlocks(blocksToMarkdown(blocks as never)))).toEqual(normalise(blocks))
      }),
      { seed, numRuns: runs },
    )
  })

  it('survives deep nesting', () => {
    expect(() => markdownToBlocks(`${'>'.repeat(5000)} x`)).not.toThrow()
    expect(() => markdownToBlocks(`${'- '.repeat(3000)}x`)).not.toThrow()
    expect(() => markdownToBlocks(':::callout\n'.repeat(2000))).not.toThrow()
    expect(() => markdownToBlocks('['.repeat(10000) + ']'.repeat(10000))).not.toThrow()
  })
})

describe('Markdown helpers', () => {
  it('uses the defaults of the editor schema', () => {
    const schema = createTwigpageSchema()
    for (const [type, config] of Object.entries(schema.blockSchema)) {
      const defaults = Object.fromEntries(
        Object.entries(config.propSchema as Record<string, { default?: unknown }>)
          .filter(([, spec]) => spec.default !== undefined)
          .map(([key, spec]) => [key, spec.default]),
      )
      expect(BLOCK_DEFAULTS[type], type).toEqual(defaults)
    }
  })

  it('writes names, annotations and single blocks', () => {
    const blocks = [
      {
        id: 'b1',
        type: 'paragraph',
        props: {},
        content: [
          { type: 'pageMention', props: { pageId: 'p1', blockId: '' } },
          { type: 'userMention', props: { userId: 'u1' } },
        ],
        children: [{ id: 'b2', type: 'paragraph', props: {}, content: 'child', children: [] }],
      },
    ]
    const names = { page: () => ({ title: 'Home', url: '/p/home' }), user: () => 'Ann' }
    expect(blocksToMarkdown(blocks as never, { names, annotate: (b) => `<!-- block ${b.id} -->` })).toBe(
      '<!-- block b1 -->\n[Home](page:p1)@[Ann](user:u1)\n\n:::indent\n<!-- block b2 -->\nchild\n:::\n',
    )
    expect(blockToMarkdown(blocks[0] as never, { names })).toBe('[Home](page:p1)@[Ann](user:u1)\n')
  })

  it('extracts text for search', () => {
    const blocks = read(
      '# Title\n\nSome **bold** [link](https://example.com)\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```js\nlet x\n```',
    )
    expect(blocksToText(blocks as never)).toBe('Title\nSome bold link\na\tb\n1\t2\nlet x')
  })
})
