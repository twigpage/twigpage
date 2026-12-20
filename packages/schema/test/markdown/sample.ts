/** A realistic page with `count` blocks of every common kind, for speed measurements. */
export function samplePage(count: number): unknown[] {
  const text = (t: string, styles: Record<string, unknown> = {}) => ({ type: 'text', text: t, styles })
  const kinds = [
    () => ({
      type: 'paragraph',
      content: [
        text('Some text with '),
        text('bold', { bold: true }),
        text(' and a '),
        { type: 'link', href: 'https://example.com/page', content: [text('link')] },
        text(' plus `code` and *stars* in a fairly long sentence that goes on for a while.'),
      ],
    }),
    () => ({ type: 'heading', props: { level: 2 }, content: [text('A heading')] }),
    () => ({ type: 'bulletListItem', content: [text('List item with '), text('italic', { italic: true })] }),
    () => ({ type: 'numberedListItem', content: [text('Numbered item')] }),
    () => ({ type: 'checkListItem', props: { checked: true }, content: [text('Done item')] }),
    () => ({ type: 'codeBlock', props: { language: 'typescript' }, content: [text('const a = 1\nconsole.log(a)')] }),
    () => ({ type: 'quote', content: [text('A quote')] }),
    () => ({
      type: 'table',
      content: {
        type: 'tableContent',
        columnWidths: [undefined, undefined],
        headerRows: 1,
        rows: [{ cells: [[text('a')], [text('b')]] }, { cells: [[text('1')], [text('2')]] }],
      },
    }),
  ]
  return Array.from({ length: count }, (_, i) => ({
    id: `b${i}`,
    props: {},
    children: [],
    ...kinds[i % kinds.length]!(),
  }))
}
