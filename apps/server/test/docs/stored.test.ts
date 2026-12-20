import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { describeSchema, SCHEMA_VERSION, type TwigpageBlock } from '@twigpage/schema/editor'
import { describe, expect, it } from 'vitest'
import {
  applyOperations,
  blocksToState,
  checksum,
  editor,
  markCommentUpdate,
  mergeUpdates,
  pmSchema,
  repairUpdate,
  Stamper,
  stateToBlocks,
} from '../../src/docs/ydoc.ts'

/*
 * Documents as earlier versions stored them. They must stay readable and editable for ever: after an upgrade of the
 * editor, Yjs or our own block types, these tests show whether the pages people have would change or break.
 *
 * After a change of the block schema: raise SCHEMA_VERSION, then run this file once with WRITE_STORED=1. That adds the
 * folder of the new version. Never change or delete the folder of a version that was released.
 */
const ROOT = new URL('./stored/', import.meta.url)
const folder = (version: number | string) => new URL(`v${version}/`, ROOT)
const text = (value: string, styles: Record<string, unknown> = {}) => ({ type: 'text', text: value, styles })
const PAGE = '01a00000-0000-7000-8000-000000000001'
const PERSON = '01a00000-0000-7000-8000-000000000002'
const FILE = 'tp-file:01a00000-0000-7000-8000-000000000003'

/** A page with every block type, inline type and style, changed a few times like a real one. */
function examplePage(): Uint8Array {
  const all = [
    { id: 'heading', type: 'heading', props: { level: 2, textColor: 'red' }, content: 'Heading' },
    {
      id: 'styles',
      type: 'paragraph',
      props: { textAlignment: 'center', backgroundColor: 'blue' },
      content: [
        text('bold', { bold: true }),
        text('italic', { italic: true }),
        text('under', { underline: true }),
        text('strike', { strike: true }),
        text('code', { code: true }),
        text('colour', { textColor: 'green', backgroundColor: 'yellow' }),
        { type: 'link', href: 'https://example.com/a?b=c', content: [text('link', { bold: true })] },
      ],
    },
    {
      id: 'inline',
      type: 'paragraph',
      content: [
        { type: 'pageMention', props: { pageId: PAGE, blockId: 'heading' } },
        { type: 'userMention', props: { userId: PERSON } },
        { type: 'dateMention', props: { date: '2030-01-31', end: '2030-02-02' } },
        { type: 'inlineMath', props: { source: 'x^2' } },
        text(' emoji 🌿 and ümlaut'),
      ],
    },
    {
      id: 'bullet',
      type: 'bulletListItem',
      content: 'One',
      children: [
        {
          id: 'bullet-2',
          type: 'bulletListItem',
          content: 'Two',
          children: [{ id: 'deep', type: 'paragraph', content: 'Three' }],
        },
      ],
    },
    { id: 'number', type: 'numberedListItem', props: { start: 4 }, content: 'Four' },
    { id: 'check', type: 'checkListItem', props: { checked: true }, content: 'Done' },
    {
      id: 'toggle',
      type: 'toggleListItem',
      content: 'More',
      children: [{ id: 'hidden', type: 'paragraph', content: 'Inside' }],
    },
    { id: 'quote', type: 'quote', content: 'Quote' },
    { id: 'divider', type: 'divider' },
    { id: 'code', type: 'codeBlock', props: { language: 'typescript' }, content: 'const a = 1\n\tlet b' },
    { id: 'callout', type: 'callout', props: { icon: '💡' }, content: [text('Note', { bold: true })] },
    { id: 'mermaid', type: 'mermaid', content: 'graph TD\n  A-->B' },
    { id: 'math', type: 'math', content: 'e = mc^2' },
    { id: 'image', type: 'image', props: { url: FILE, name: 'a.png', caption: 'Caption', previewWidth: 300 } },
    { id: 'video', type: 'video', props: { url: FILE, name: 'a.mp4' } },
    { id: 'audio', type: 'audio', props: { url: FILE, name: 'a.mp3' } },
    { id: 'file', type: 'file', props: { url: FILE, name: 'a.pdf' } },
    {
      id: 'table',
      type: 'table',
      content: {
        type: 'tableContent',
        columnWidths: [120, undefined],
        headerRows: 1,
        rows: [{ cells: [[text('Name')], [text('Value')]] }, { cells: [[text('a', { bold: true })], [text('1')]] }],
      },
    },
    { id: 'database', type: 'databaseView', props: { databaseId: PAGE, viewId: PERSON } },
    { id: 'bookmark', type: 'bookmark', props: { url: 'https://example.com', title: 'Example', description: 'Text' } },
    { id: 'toc', type: 'tableOfContents' },
    { id: 'children', type: 'childPages' },
    { id: 'unknown', type: 'unknown', props: { source: 'other', kind: 'widget', text: 'Text', data: '{"a":1}' } },
    {
      id: 'columns',
      type: 'columnList',
      children: [
        {
          id: 'left',
          type: 'column',
          props: { width: 1.5 },
          children: [{ id: 'l', type: 'paragraph', content: 'Left' }],
        },
        { id: 'right', type: 'column', children: [{ id: 'r', type: 'paragraph', content: 'Right' }] },
      ],
    },
    { id: 'removed', type: 'paragraph', content: 'Removed later' },
  ]
  let state = blocksToState(all as never)
  const add = (update: Uint8Array | null) => {
    if (update) state = mergeUpdates([state, update])
  }
  add(new Stamper().next(1))
  add(markCommentUpdate(state, PERSON, 'quote', { text: 'Quote', occurrence: 0 })!.update)
  const removed = stateToBlocks(state).at(-1)!
  add(
    applyOperations(state, {
      operations: [
        { op: 'delete', blockId: 'removed', checksum: checksum(removed) },
        { op: 'append', blocks: [{ id: 'added', type: 'paragraph', content: 'Added later' }] },
      ] as never,
      markdownToBlocks: () => [],
    }).update,
  )
  return state
}

const types = (blocks: readonly TwigpageBlock[]): string[] =>
  blocks.flatMap((block) => [
    block.type,
    ...(Array.isArray(block.content) ? block.content.map((item) => (item as { type: string }).type) : []),
    ...types(block.children),
  ])

if (process.env['WRITE_STORED'] && !existsSync(folder(SCHEMA_VERSION))) {
  mkdirSync(folder(SCHEMA_VERSION), { recursive: true })
  const write = (name: string, content: string | Uint8Array) =>
    writeFileSync(new URL(name, folder(SCHEMA_VERSION)), content)
  const state = examplePage()
  write('page.ydoc', state)
  write('blocks.json', `${JSON.stringify(stateToBlocks(state), null, 2)}\n`)
  write('schema.json', `${JSON.stringify(JSON.parse(describeSchema(pmSchema())), null, 2)}\n`)
}

describe('documents stored by earlier versions', () => {
  it('has an example of the current block schema', () => {
    const hint =
      'The block schema changed: raise SCHEMA_VERSION and run this file with WRITE_STORED=1 (see its comment).'
    expect(existsSync(folder(SCHEMA_VERSION)), hint).toBe(true)
    const stored = JSON.parse(readFileSync(new URL('schema.json', folder(SCHEMA_VERSION)), 'utf8'))
    expect(JSON.parse(describeSchema(pmSchema())), hint).toEqual(stored)
    const used = new Set(types(JSON.parse(readFileSync(new URL('blocks.json', folder(SCHEMA_VERSION)), 'utf8'))))
    const { blockSpecs, inlineContentSpecs } = editor().schema
    expect([...Object.keys(blockSpecs), ...Object.keys(inlineContentSpecs)].filter((type) => !used.has(type))).toEqual(
      [],
    )
  })

  for (const version of readdirSync(ROOT)) {
    const state = new Uint8Array(readFileSync(new URL(`${version}/page.ydoc`, ROOT)))
    const blocks = JSON.parse(readFileSync(new URL(`${version}/blocks.json`, ROOT), 'utf8')) as TwigpageBlock[]

    it(`reads ${version} unchanged`, () => {
      expect(repairUpdate(state)).toBeNull()
      const read = stateToBlocks(state)
      // Later versions may add properties with a default, but nothing may be missing or different.
      if (version === `v${SCHEMA_VERSION}`) expect(JSON.parse(JSON.stringify(read))).toEqual(blocks)
      else expect(read).toMatchObject(blocks)
    })

    it(`edits ${version} without touching the other blocks`, () => {
      const before = stateToBlocks(state)
      const edited = applyOperations(state, {
        operations: [
          { op: 'replace_text', blockId: 'heading', find: 'Heading', replace: 'New heading' },
          { op: 'append', blocks: [{ type: 'paragraph', content: 'End' }] },
        ] as never,
        markdownToBlocks: () => [],
      })
      const after = stateToBlocks(mergeUpdates([state, edited.update!]))
      expect(after).toHaveLength(before.length + 1)
      expect(JSON.stringify(after[0])).toContain('New heading')
      expect(after.slice(1, -1)).toEqual(before.slice(1))
      expect(edited.update!.length).toBeLessThan(1000)
    })
  }
})
