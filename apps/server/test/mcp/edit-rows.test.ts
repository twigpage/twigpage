import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Docs } from '../../src/docs/service.ts'
import { connect, textOf, typeInBlock, until } from '../docs/helpers.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { blocks, ids, type McpTestClient, mcpClient } from './client.ts'

/** What agents stumbled over: headings named by their text, rows of tables, moves to the top, simultaneous edits. */

let app: TestApp
let owner: TestUser
let mcp: McpTestClient
let other: McpTestClient
let spaceId: string

beforeAll(async () => {
  app = await createTestApp({ listen: true })
  owner = await app.user('Olivia Owner')
  const second = await app.user('Sam Second')
  spaceId = await app.space({ [owner.id]: 'full', [second.id]: 'edit' })
  mcp = await mcpClient(app, await owner.token('write'))
  other = await mcpClient(app, await second.token('write'))
}, 60_000)

afterAll(async () => {
  await mcp?.close()
  await other?.close()
  await app?.close()
})

const create = async (markdown: string) => ids(await mcp.ok('create_page', { spaceId, title: 'Page', markdown }))[0]!
const edit = (pageId: string, ...operations: unknown[]) => mcp.call('edit_page', { pageId, operations })
const applied = (pageId: string, ...operations: unknown[]) => mcp.ok('edit_page', { pageId, operations })
const markdown = async (pageId: string) =>
  (await mcp.ok('get_page', { pageId, format: 'markdown' })).split('Content:\n')[1]!
const idOf = async (pageId: string, line: string) =>
  blocks(await mcp.ok('get_page', { pageId })).find((block) => block.line.includes(line))!.id

describe('a section named by the text of its heading', () => {
  it('takes the heading if exactly one has the text, also with capitals or "##" in front', async () => {
    const pageId = await create('# Plan\n\n## Goals\n\nfirst\n\n## Before buying\n\ncheck')
    await applied(pageId, { op: 'append', section: 'Goals', markdown: 'second' })
    await applied(pageId, { op: 'append', section: '## before  BUYING', markdown: 'compare' })
    expect(await markdown(pageId)).toBe('# Plan\n\n## Goals\n\nfirst\n\nsecond\n\n## Before buying\n\ncheck\n\ncompare')
    const section = await mcp.ok('get_page', { pageId, section: 'Goals' })
    expect(section).toContain('first')
    expect(section).not.toContain('check')
    // The id still works, and wins over a heading with the same text.
    const id = await idOf(pageId, 'Goals')
    await applied(pageId, { op: 'append', section: id, markdown: 'third' })
    expect(await markdown(pageId)).toContain('second\n\nthird\n\n## Before buying')
  })

  it('is refused if several headings or none have it, with the headings and their ids', async () => {
    const pageId = await create('## Notes\n\na\n\n### Notes\n\nb\n\n## Other\n\nc')
    const several = await edit(pageId, { op: 'append', section: 'Notes', markdown: 'x' })
    expect(several.isError).toBe(true)
    const notes = blocks(await mcp.ok('get_page', { pageId })).filter((block) => block.line.endsWith('Notes'))
    expect(several.text).toContain('2 headings are "Notes"')
    for (const { id } of notes) expect(several.text).toContain(id)
    const none = await edit(pageId, { op: 'append', section: 'Goals', markdown: 'x' })
    expect(none.text).toContain('no heading with this text')
    expect(none.text).toMatch(/## Other \([0-9a-f-]{36}\)/)
    const read = await mcp.call('get_page', { pageId, section: 'Missing' })
    expect(read.isError).toBe(true)
    expect(read.text).toContain('### Notes (')
    expect(await markdown(pageId)).not.toContain('x')
  })

  it('names only some headings of a long page', async () => {
    const pageId = await create(Array.from({ length: 40 }, (_, i) => `## Part ${i}\n\ntext ${i}`).join('\n\n'))
    const refused = await edit(pageId, { op: 'append', section: 'Part 99', markdown: 'x' })
    expect(refused.text).toContain('and 25 more (get_page with format "outline" shows them)')
    expect(refused.text.length).toBeLessThan(1500)
  })
})

describe('moving a nested block', () => {
  it('to the top level with parentId null, also after a top-level block', async () => {
    const pageId = await create('- item\n  - nested\n  - deeper\n\nend')
    const nested = await idOf(pageId, 'nested')
    const answer = await applied(pageId, { op: 'move', blockId: nested, after: null, parentId: null })
    expect(answer).toContain(`Block ${nested} is now at the top level of the page.`)
    const deeper = await idOf(pageId, 'deeper')
    await applied(pageId, { op: 'move', blockId: deeper, after: await idOf(pageId, 'end'), parentId: null })
    expect(await markdown(pageId)).toBe('- nested\n- item\n\nend\n\n- deeper')
  })

  it('refuses parentId null with an `after` that is nested', async () => {
    const pageId = await create('- item\n  - nested\n\nend')
    const refused = await edit(pageId, {
      op: 'move',
      blockId: await idOf(pageId, 'end'),
      after: await idOf(pageId, 'nested'),
      parentId: null,
    })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain('not at the top level of the page')
  })
})

describe('rows of a table', () => {
  const table = '| Fruit | Count |\n| --- | --- |\n| Apples | 3 |\n| Pears | 5 |'

  it('are added at the end or after a row, with inline Markdown in the cells', async () => {
    const pageId = await create(table)
    const id = await idOf(pageId, 'Fruit')
    const answer = await applied(pageId, { op: 'add_row', blockId: id, cells: ['**Plums**', '7'] })
    expect(answer).toMatch(/\| \*\*Plums\*\* +\| 7 +\|/)
    expect(answer).not.toContain('Apples')
    await applied(pageId, { op: 'add_row', blockId: id, after: 'Apples', cells: ['Cherries'] })
    await applied(pageId, { op: 'add_row', blockId: id, after: 1, cells: ['{background=yellow} Figs', '1'] })
    expect(await markdown(pageId)).toMatch(
      /\| Fruit +\| Count +\|\n\| -+ \| -+ \|\n\| \{background=yellow\} Figs \| 1 +\|\n\| Apples +\| 3 +\|\n\| Cherries +\| +\|\n\| Pears +\| 5 +\|\n\| \*\*Plums\*\* +\| 7 +\|/,
    )
  })

  it('are refused with more cells than columns, after a row that is not there, and outside tables', async () => {
    const pageId = await create(table)
    const id = await idOf(pageId, 'Fruit')
    const wide = await edit(pageId, { op: 'add_row', blockId: id, cells: ['a', 'b', 'c'] })
    expect(wide.text).toContain('has 2 columns, but 3 cells were given')
    const nothing = await edit(pageId, { op: 'add_row', blockId: id, after: 'Kiwis', cells: [] })
    expect(nothing.text).toContain('No row has "Kiwis"')
    const text = await create('just text')
    const paragraph = await edit(text, { op: 'add_row', blockId: await idOf(text, 'just'), cells: [] })
    expect(paragraph.text).toContain('is not a table')
  })

  it('are deleted only with the present text of every cell', async () => {
    const pageId = await create(table)
    const id = await idOf(pageId, 'Fruit')
    const few = await edit(pageId, { op: 'delete_row', blockId: id, row: 'Apples', old: ['Apples'] })
    expect(few.text).toContain('has 2 cells, but `old` has 1 texts')
    // Somebody changed a cell after the agent read it.
    await other.ok('edit_page', {
      pageId,
      operations: [{ op: 'set_cell', blockId: id, row: 'Apples', column: 'Count', old: '3', markdown: '4' }],
    })
    const stale = await edit(pageId, { op: 'delete_row', blockId: id, row: 'Apples', old: ['Apples', '3'] })
    expect(stale.isError).toBe(true)
    expect(stale.text).toContain('does not hold the text given as `old[1]`')
    expect(stale.text).toContain('The cell holds now: "4".')
    expect(await markdown(pageId)).toContain('Apples')
    const answer = await applied(pageId, { op: 'delete_row', blockId: id, row: 2, old: ['Apples', '4'] })
    expect(answer).toMatch(/^Applied 1 operation\./)
    expect(await markdown(pageId)).not.toContain('Apples')
    const last = await create('| Only |\n| --- |\n| row |')
    const lastId = await idOf(last, 'Only')
    await applied(last, { op: 'delete_row', blockId: lastId, row: 'row', old: ['row'] })
    const only = await edit(last, { op: 'delete_row', blockId: lastId, row: 1, old: ['Only'] })
    expect(only.text).toContain('`delete` removes the table')
  })
})

describe('a refused set_cell', () => {
  it('says what the cell holds now, with or without `old`', async () => {
    const target = ids(await mcp.ok('create_page', { spaceId, title: 'Target', markdown: 'x' }))[0]!
    const pageId = await create(
      `| Task | Owner |\n| --- | --- |\n| Plan | [Target](page:${target}) and *Ann* |\n| Buy |  |`,
    )
    const id = await idOf(pageId, 'Task')
    const without = await edit(pageId, { op: 'set_cell', blockId: id, row: 'Plan', column: 'Owner', markdown: 'Ben' })
    expect(without.text).toContain('is not empty. To change it, give its present text as `old`.')
    expect(without.text).toContain('The cell holds now: "[Target](page:')
    expect(without.text).toContain(') and *Ann*".')
    const wrong = await edit(pageId, {
      op: 'set_cell',
      blockId: id,
      row: 'Plan',
      column: 'Owner',
      markdown: 'Ben',
      old: 'Ann',
    })
    expect(wrong.text).toContain('does not hold the text given as `old`. The cell holds now:')
    const empty = await edit(pageId, {
      op: 'set_cell',
      blockId: id,
      row: 'Buy',
      column: 'Owner',
      markdown: 'B',
      old: 'A',
    })
    expect(empty.text).toContain('The cell is empty now.')
  })
})

describe('the answers of simultaneous edits of one block', () => {
  it('each show the block as stored after their own change', async () => {
    const pageId = await create('w0 w1 w2 w3 w4')
    const id = await idOf(pageId, 'w0')
    const agents = [mcp, other, mcp, other, mcp]
    const answers = await Promise.all(
      agents.map((agent, i) =>
        agent.ok('edit_page', {
          pageId,
          operations: [{ op: 'replace_text', blockId: id, find: `w${i}`, replace: `W${i}` }],
        }),
      ),
    )
    // The edits are made one after the other: each answer has the changes made before it, the last one all of them.
    const counts = answers.map((answer) => answer.match(/W\d/g)?.length ?? 0).sort()
    expect(counts).toEqual([1, 2, 3, 4, 5])
    const last = answers.find((answer) => answer.match(/W\d/g)!.length === 5)!
    expect(blocks(last)[0]!.checksum).toBe(blocks(await mcp.ok('get_page', { pageId }))[0]!.checksum)
  })

  it('show what a person typed into the block while the edit was made, with the checksum that fits', async () => {
    const pageId = await create('alpha beta')
    const id = await idOf(pageId, 'alpha')
    const browser = connect(app, pageId, { user: owner })
    await browser.synced
    const docs = app.ctx.docs as Docs
    const { pool } = docs
    const run = pool.run.bind(pool)
    // The person types exactly while the server computes the edit.
    pool.run = (async (task: Parameters<typeof pool.run>[0]) => {
      const result = await run(task)
      if (task.kind === 'edit') {
        pool.run = run
        typeInBlock(browser, id, 'typed ', 0)
        const live = docs.live.open(pageId)!
        await until(() => textOf(live.getXmlFragment('document')).includes('typed'))
      }
      return result
    }) as typeof pool.run
    try {
      const answer = await applied(pageId, { op: 'replace_text', blockId: id, find: 'beta', replace: 'BETA' })
      expect(answer).toContain('typed alpha BETA')
      const now = await mcp.ok('get_page', { pageId })
      expect(now).toContain('typed alpha BETA')
      expect(blocks(answer)[0]!.checksum).toBe(blocks(now)[0]!.checksum)
    } finally {
      pool.run = run
      browser.destroy()
    }
  })
})
