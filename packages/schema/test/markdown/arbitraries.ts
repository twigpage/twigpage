import fc from 'fast-check'
import { CODE_LANGUAGES } from '../../src/editor/constants.ts'

/** Pieces that are meaningful somewhere in Markdown, HTML or our own syntax. */
const FRAGMENTS = [
  'a',
  'b',
  'Word',
  'x1',
  '0',
  '42',
  ' ',
  '  ',
  '\t',
  '\n',
  '\n\n',
  '*',
  '**',
  '_',
  '__',
  '~',
  '~~',
  '`',
  '```',
  '\\',
  '[',
  ']',
  '(',
  ')',
  '<',
  '>',
  '#',
  '-',
  '+',
  '=',
  '.',
  '!',
  '|',
  ':',
  ':::',
  '::',
  '{',
  '}',
  '$',
  '$$',
  '@',
  '&',
  '&amp;',
  '&#32;',
  ';',
  '/',
  '"',
  "'",
  '%',
  '^',
  '😀',
  '👍🏽',
  'שלום',
  'مرحبا',
  'é',
  ' ',
  '​',
  '<div>',
  '</b>',
  '<br>',
  'http://x.example.com',
  'www.example.com',
  'a@b.example',
  '<3@b>',
  'mailto:a@b',
  '1. ',
  '1) ',
  '- ',
  '+ ',
  '> ',
  '    ',
  '[x]',
  '[ ]',
  '---',
  '===',
  '![a](b)',
  '[^1]',
  '<!-- c -->',
  '{align=center}',
  ':color[x]',
  '\\\n',
  'a:b',
  'page:',
  '1.',
  '5)',
  '$x$',
  '$5',
  '10$',
  'US$',
  '\\(',
  '\\)',
  '\\[',
  '\\]',
  '\\cdot',
  '](',
  ']:',
  '[^a]:',
  '[!note]',
  ':math[',
  ':math{source="a"}',
  ':date[',
  'http:',
  '//',
  'snake_case',
  '<details>',
  '</details>',
  '<summary>',
]

/** Signs whose escapes depend on their neighbours, close together. */
const SIGNS = [...'[]():.$\\*_~`{}#-+=|<>!^@&"/', '[', ']', '$', '*', '_', '\\', ' ', ' ', ' ', ...'0123ab', 'x', '\n']
const signs = fc.array(fc.constantFrom(...SIGNS), { minLength: 1, maxLength: 12 }).map((parts) => parts.join(''))

export const nastyText = fc.array(fc.constantFrom(...FRAGMENTS), { maxLength: 7 }).map((parts) => parts.join(''))
export const nastyLine = nastyText.map((text) => text.replace(/\n/g, ' '))
/** Lines that would be blocks of their own, or turn the line above into one. */
const LINES = [
  ...['---', '-', '- a', '- - -', '===', '=', '***', '* * *', '*', '_ _ _', '+', '+ a', '# a', '#', '###### #', '> a'],
  ...['1.', '1. a', '12) a', '```', '~~~ a', '$$', ':::', ':::indent', '::toc', '| a | b |', '|---|:-:|', '--- | ---'],
  ...[
    '[a]: b',
    '[^a]: b',
    '[a\\]: b',
    '[ ] a',
    '[x]',
    '[!note]',
    '[!note]: a',
    '{align=center} a',
    '<div>',
    '<u>',
    '\\[',
    '\\]',
    'a',
    '**',
  ],
]
const lines = fc.array(fc.constantFrom(...LINES), { minLength: 1, maxLength: 4 }).map((parts) => parts.join('\n'))
const nonEmptyText = fc.oneof(
  fc.array(fc.constantFrom(...FRAGMENTS), { minLength: 1, maxLength: 6 }).map((parts) => parts.join('')),
  signs,
  lines,
  fc.constantFrom('{end=2030-03-03}', '{}', '{text=red} a', '(a)', '(b) c', '1', '$', '\\'),
)
/** Page titles and names, which stand in square brackets within the text of other blocks. */
export const title = fc.oneof(nastyText, signs)
const formula = fc.oneof(
  nastyText,
  signs,
  fc.constantFrom(
    '25\\,cm',
    '\\{1, 2\\}',
    '100\\,\\%',
    '8 \\cdot 4 = 32',
    '[0, 1)',
    '\\|x\\|',
    'a<b',
    'x_{1}',
    '\\\\',
    'n',
  ),
)

const COLOURS = ['default', 'red', 'blue', 'yellow', 'gray', 'purple']
const colour = fc.constantFrom(...COLOURS)
const alignment = fc.constantFrom('left', 'center', 'right', 'justify')
const id = fc.constantFrom('a1', 'b-2', '0f3c9e1a', 'x_y')

const someStyles = fc
  .record({
    bold: fc.boolean(),
    italic: fc.boolean(),
    strike: fc.boolean(),
    underline: fc.boolean(),
    code: fc.boolean(),
    textColor: colour,
    backgroundColor: colour,
  })
  .map((s) => {
    const out: Record<string, boolean | string> = {}
    for (const [k, v] of Object.entries(s)) if (v !== false && v !== 'default') out[k] = v
    return out
  })

/** Half of the text is plain: with marks or colours around it, hardly any would start a line or touch its neighbours. */
const styles = fc.oneof(fc.constant<Record<string, boolean | string>>({}), someStyles)

const textItem = fc.record({ type: fc.constant('text' as const), text: nonEmptyText, styles })
const href = fc.constantFrom(
  'https://example.com/a?b=1&c=2',
  'https://example.com/with space',
  'https://example.com/(paren)',
  'mailto:someone@example.com',
  'tp-file:abc',
  '/relative/path',
  '#anchor',
  'https://example.com/&amp;',
  'https://example.com/[1',
  'https://example.com/$a$b]',
  'https://example.com/*_~`',
)
const linkItem = fc.record({
  type: fc.constant('link' as const),
  href,
  content: fc.array(textItem, { minLength: 1, maxLength: 3 }),
})
const mention = fc.oneof(
  fc.record({
    type: fc.constant('pageMention' as const),
    props: fc.record({ pageId: id, blockId: fc.constantFrom('', 'blk1') }),
  }),
  fc.record({ type: fc.constant('userMention' as const), props: fc.record({ userId: id }) }),
  fc.record({
    type: fc.constant('dateMention' as const),
    props: fc.record({
      date: fc.constantFrom('2030-01-31', '2030-01-31T10:00'),
      end: fc.constantFrom('', '2030-02-02'),
    }),
  }),
  fc.record({ type: fc.constant('inlineMath' as const), props: fc.record({ source: formula }) }),
)
export const inline = fc.array(
  fc.oneof({ weight: 6, arbitrary: textItem }, { weight: 1, arbitrary: linkItem }, { weight: 1, arbitrary: mention }),
  {
    maxLength: 5,
  },
)
const plainProps = { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' }
const textProps = fc.oneof(
  fc.constant(plainProps),
  fc.record({ textColor: colour, backgroundColor: colour, textAlignment: alignment }),
)

const cell = fc.record({
  type: fc.constant('tableCell' as const),
  props: textProps.map((props) => ({ ...props, colspan: 1, rowspan: 1 })),
  content: inline,
})

const table = fc
  .record({
    rows: fc.integer({ min: 1, max: 3 }),
    cols: fc.integer({ min: 1, max: 3 }),
    span: fc.constantFrom('none', 'none', 'col', 'row'),
    headerRows: fc.integer({ min: 0, max: 2 }),
    headerCols: fc.integer({ min: 0, max: 1 }),
    widths: fc.array(fc.option(fc.integer({ min: 40, max: 400 }), { nil: undefined }), { minLength: 3, maxLength: 3 }),
    cells: fc.array(cell, { minLength: 9, maxLength: 9 }),
    textColor: colour,
  })
  .map((t) => {
    let next = 0
    const take = () => structuredClone(t.cells[next++ % t.cells.length]!)
    const rows = Array.from({ length: t.rows }, () => ({ cells: Array.from({ length: t.cols }, take) }))
    if (t.span === 'col' && t.cols >= 2) {
      rows[0]!.cells.splice(1, 1)
      rows[0]!.cells[0]!.props.colspan = 2
    }
    if (t.span === 'row' && t.rows >= 2) {
      rows[1]!.cells.splice(0, 1)
      rows[0]!.cells[0]!.props.rowspan = 2
    }
    const content: Record<string, unknown> = {
      type: 'tableContent',
      columnWidths: t.widths.slice(0, t.cols),
      rows,
    }
    if (t.headerRows) content['headerRows'] = Math.min(t.headerRows, t.rows)
    if (t.headerCols) content['headerCols'] = t.headerCols
    return { type: 'table', props: { textColor: t.textColor }, content }
  })

const mediaUrl = fc.constantFrom(
  'tp-file:f1',
  'https://example.com/a b.png',
  'https://example.com/x(1).png',
  '',
  'https://example.com/a?b=1&c=2',
)
const leafBlocks = fc.oneof(
  fc.record({
    type: fc.constant('codeBlock'),
    props: fc.record({ language: fc.constantFrom(...Object.keys(CODE_LANGUAGES)) }),
    content: nastyText,
  }),
  fc.record({ type: fc.constant('mermaid'), props: fc.constant({}), content: nastyText }),
  fc.record({ type: fc.constant('math'), props: fc.constant({}), content: nastyText }),
  table,
  fc.record({
    type: fc.constantFrom('image', 'video'),
    props: fc.record({
      url: mediaUrl,
      caption: title,
      name: title,
      textAlignment: alignment,
      backgroundColor: colour,
      previewWidth: fc.option(fc.integer({ min: 10, max: 900 }), { nil: undefined }),
    }),
  }),
  fc.record({
    type: fc.constantFrom('audio', 'file'),
    props: fc.record({ url: mediaUrl, caption: title, name: title, backgroundColor: colour }),
  }),
  fc.record({ type: fc.constant('divider'), props: fc.constant({}) }),
  fc.record({
    type: fc.constant('databaseView'),
    props: fc.record({ databaseId: id, viewId: fc.constantFrom('', 'v1') }),
  }),
  fc.record({
    type: fc.constant('bookmark'),
    props: fc.record({ url: href, title, description: title }),
  }),
  fc.record({ type: fc.constantFrom('tableOfContents', 'childPages'), props: fc.constant({}) }),
  fc.record({
    type: fc.constant('unknown'),
    props: fc.record({
      source: nastyLine,
      kind: nastyLine,
      text: nastyText,
      data: fc.constantFrom('', '{"a":"b \\"c\\""}'),
    }),
  }),
)

type Gen = { block: unknown; blocks: unknown[]; column: unknown }

export const document = fc.letrec<Gen>((tie) => ({
  blocks: fc.array(tie('block'), { maxLength: 4 }),
  block: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.record({ type: fc.constant('paragraph'), props: textProps, content: inline, children: fc.constant([]) }),
    fc.record({ type: fc.constant('paragraph'), props: textProps, content: inline, children: tie('blocks') }),
    fc.record({
      type: fc.constant('heading'),
      props: fc.record({
        textColor: colour,
        backgroundColor: colour,
        textAlignment: alignment,
        level: fc.integer({ min: 1, max: 6 }),
        isToggleable: fc.boolean(),
      }),
      content: inline,
      children: tie('blocks'),
    }),
    fc.record({
      type: fc.constantFrom('bulletListItem', 'toggleListItem'),
      props: textProps,
      content: inline,
      children: tie('blocks'),
    }),
    fc.record({
      type: fc.constant('numberedListItem'),
      props: fc.record({
        textColor: colour,
        backgroundColor: colour,
        textAlignment: alignment,
        start: fc.option(fc.integer({ min: 0, max: 12 }), { nil: undefined }),
      }),
      content: inline,
      children: tie('blocks'),
    }),
    fc.record({
      type: fc.constant('checkListItem'),
      props: fc.record({ textColor: colour, backgroundColor: colour, textAlignment: alignment, checked: fc.boolean() }),
      content: inline,
      children: tie('blocks'),
    }),
    fc.record({
      type: fc.constant('quote'),
      props: fc.record({ textColor: colour, backgroundColor: colour }),
      content: inline,
      children: tie('blocks'),
    }),
    fc.record({
      type: fc.constant('callout'),
      props: fc.record({
        textColor: colour,
        backgroundColor: colour,
        icon: fc.constantFrom('💡', '⚠️', 'two words', '"'),
      }),
      content: inline,
      children: tie('blocks'),
    }),
    fc.record({
      type: fc.constant('columnList'),
      props: fc.constant({}),
      children: fc.array(tie('column'), { minLength: 2, maxLength: 3 }),
    }),
    leafBlocks.map((block) => ({ ...block, children: [] })),
  ),
  column: fc.record({
    type: fc.constant('column'),
    props: fc.record({ width: fc.constantFrom(1, 2, 0.5) }),
    children: fc
      .array(tie('block'), { maxLength: 3 })
      .map((blocks) => (blocks as { type: string }[]).filter((b) => b.type !== 'columnList')),
  }),
})).blocks
