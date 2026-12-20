import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { blocks, ids, type McpTestClient, mcpClient } from './client.ts'

/** What an agent reads after an edit, and after a refused one. */

let app: TestApp
let owner: TestUser
let mcp: McpTestClient
let spaceId: string

beforeAll(async () => {
  app = await createTestApp({ listen: true })
  owner = await app.user('Olivia Owner')
  spaceId = await app.space({ [owner.id]: 'full' })
  mcp = await mcpClient(app, await owner.token('write'))
}, 60_000)

afterAll(async () => {
  await mcp?.close()
  await app?.close()
})

const create = async (markdown: string, title = 'Page') =>
  ids(await mcp.ok('create_page', { spaceId, title, markdown }))[0]!

/** A page as the agent has read it: blocks by a part of their first line. */
async function read(pageId: string) {
  const text = await mcp.ok('get_page', { pageId })
  const block = (line: string) => {
    const found = blocks(text).find((candidate) => candidate.line.includes(line))
    if (!found) throw new Error(`No block "${line}" in:\n${text}`)
    return found
  }
  return {
    text,
    id: (line: string) => block(line).id,
    ref: (line: string) => ({ blockId: block(line).id, checksum: block(line).checksum }),
    markdown: () => mcp.ok('get_page', { pageId, format: 'markdown' }),
  }
}
const edit = (pageId: string, ...operations: unknown[]) => mcp.call('edit_page', { pageId, operations })
const applied = (pageId: string, ...operations: unknown[]) => mcp.ok('edit_page', { pageId, operations })

/** The part of `text` from a block's comment line to the next empty line. */
function passage(text: string, id: string): string {
  const start = text.indexOf(`<!-- block ${id} `)
  if (start === -1) throw new Error(`Block ${id} is not in:\n${text}`)
  return text.slice(start).split('\n\n')[0]!.trimEnd()
}

describe('the answer of edit_page', () => {
  it('shows changed blocks as get_page does: titles of links, numbers, and what is inside a toggle', async () => {
    const target = await create('x', 'Target page')
    const pageId = await create(
      `1. first\n2. second\n3. third [old title](page:${target})\n\n:::toggle[Summary]\ninside\n:::`,
    )
    const page = await read(pageId)
    const third = await applied(pageId, {
      op: 'replace_text',
      blockId: page.id('third'),
      find: 'third',
      replace: '3rd',
    })
    expect(third).toContain(`\n3. 3rd [Target page](page:${target})`)
    const toggle = await applied(pageId, {
      op: 'replace_text',
      blockId: page.id('inside'),
      find: 'inside',
      replace: 'within',
    })
    expect(toggle).toMatch(/:::toggle\[Summary\]\n<!-- block \S+ [a-f0-9]{10} -->\nwithin\n:::/)
    // The toggle is only shown as the place, so nothing vouches for the rest of it.
    expect(toggle).toContain(`<!-- block ${page.id('Summary')} -->`)

    const after = await read(pageId)
    expect(passage(third, page.id('third'))).toBe(passage(after.text, page.id('third')))
    expect(toggle).toContain(passage(after.text, page.id('inside')))
  })

  it('shows a refused edit the same way, so that it can be repeated from the answer alone', async () => {
    const target = await create('x', 'Target page')
    const pageId = await create(
      `1. first\n2. second [t](page:${target})\n   - nested\n\n:::toggle[Summary]\ninside\n:::`,
    )
    const page = await read(pageId)
    await applied(
      pageId,
      { op: 'replace_text', blockId: page.id('nested'), find: 'nested', replace: 'deeper' },
      { op: 'replace_text', blockId: page.id('inside'), find: 'inside', replace: 'within' },
    )
    const refused = await edit(
      pageId,
      { op: 'replace', ...page.ref('second'), markdown: '2. new' },
      { op: 'delete', ...page.ref('Summary') },
    )
    expect(refused.isError).toBe(true)
    expect(refused.text).toMatch(/^Nothing was changed: these blocks changed after you read them/)
    expect(refused.text).toMatch(/\n2\. second \[Target page\]\(page:.*\n\n {3}<!-- block .* -->\n {3}- deeper\n/)
    expect(refused.text).toMatch(/:::toggle\[Summary\]\n<!-- block .* -->\nwithin\n:::/)
    const again = blocks(refused.text).find(({ line }) => line.includes('second'))!
    await applied(pageId, { op: 'replace', blockId: again.id, checksum: again.checksum, markdown: '2. new' })
    expect(await page.markdown()).toMatch(/2\. new\n\s*- deeper/)
  })

  it('has every checksum but not all the content', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => `| row ${i} | x |`).join('\n')
    const pageId = await create(`| Name | State |\n| --- | --- |\n${rows}\n\nend`)
    const page = await read(pageId)
    const long = 'A long paragraph. '.repeat(200).trim()
    const added = await applied(pageId, { op: 'append', markdown: `${long}\n\nshort` })
    expect(added.length).toBeLessThan(800)
    expect(added).toContain('left out here')
    const cell = await applied(pageId, {
      op: 'set_cell',
      blockId: page.id('Name'),
      row: 'row 7',
      column: 'State',
      markdown: 'done',
      old: 'x',
    })
    expect(cell).toMatch(/\| Name \| State \|\n\| --- \| --- \|\n\| row 7 \| done \|\n/)
    expect(cell).not.toContain('row 8')
    const now = await read(pageId)
    for (const [text, line] of [
      [added, 'A long'],
      [added, 'short'],
      [cell, 'Name'],
    ] as const)
      expect(blocks(text)).toContainEqual(expect.objectContaining(renamed(now.ref(line))))
    // Nothing is left out of a short change, and it says nothing about that.
    const short = await applied(pageId, { op: 'replace_text', blockId: page.id('end'), find: 'end', replace: 'END' })
    expect(short).not.toContain('left out')
  })

  it('names every block that is gone', async () => {
    const pageId = await create('- fruit\n  - apple\n  - pear\n- other\n\nlast')
    const page = await read(pageId)
    const kept = await applied(pageId, { op: 'replace', ...page.ref('fruit'), markdown: '- Fruit' })
    expect(kept).not.toContain('Removed')
    const { ref } = await read(pageId)
    const less = await applied(pageId, { op: 'replace', ...ref('Fruit'), markdown: '- Fruit\n  - apple' })
    expect(less).toContain(`Removed 1 block:\n- ${page.id('pear')} (bulletListItem): pear\n`)
    const gone = await applied(pageId, { op: 'delete', ...(await read(pageId)).ref('Fruit') })
    expect(gone).toContain('Removed 2 blocks:')
    expect(gone).toContain(`- ${page.id('apple')} (bulletListItem): apple`)
  })

  it('says where a moved block or section is now', async () => {
    const pageId = await create('# One\n\na\n\n# Two\n\n- item\n  - nested')
    const page = await read(pageId)
    const inside = await applied(pageId, { op: 'move', blockId: page.id('a'), after: page.id('nested') })
    expect(inside).toContain(`Block ${page.id('a')} is now inside block ${page.id('item')}.`)
    const outside = await applied(pageId, { op: 'move', blockId: page.id('a'), after: page.id('# One') })
    expect(outside).toContain(`Block ${page.id('a')} is now at the top level of the page.`)
    const section = await applied(pageId, {
      op: 'move',
      blockId: page.id('# One'),
      after: page.id('item'),
      section: true,
    })
    expect(section).toContain(`Section ${page.id('# One')} (2 blocks) is now at the top level of the page.`)
    expect(await page.markdown()).toMatch(/# Two.*item.*nested.*# One.*\ba\b/s)
    const heading = await edit(pageId, { op: 'move', blockId: page.id('# One'), after: page.id('nested') })
    expect(heading.isError).toBe(true)
    expect(heading.text).toContain('would become part of that item')
  })
})

describe('refused operations of edit_page', () => {
  it('tells why a text was not found, with the block as it is', async () => {
    const target = await create('x', 'Target page')
    const pageId = await create(`See [t](page:${target}) first.`)
    const { id, markdown } = await read(pageId)
    const replace = { op: 'replace_text', blockId: id('See'), replace: 'this' }
    const missing = await edit(pageId, { ...replace, find: 'elsewhere' })
    expect(missing.isError).toBe(true)
    expect(missing.text).toMatch(/^Nothing was changed: .*not found in block/)
    expect(missing.text).not.toMatch(/changed after you read|page link/)
    expect(missing.text).toContain(`See [Target page](page:${target}) first.`)
    const title = await edit(pageId, { ...replace, find: 'Target page' })
    expect(title.text).toMatch(/not found.*title of a page link/)
    await applied(pageId, { ...replace, find: `[Target page](page:${target})` })
    expect(await markdown()).toContain('See this first.')
  })

  it('names the valid properties', async () => {
    const pageId = await create('- [ ] task')
    const { id } = await read(pageId)
    const refused = await edit(pageId, { op: 'set_props', blockId: id('task'), props: { done: true } })
    expect(refused.text).toMatch(/unknown property "done".*checked/)
    await applied(pageId, { op: 'set_props', blockId: id('task'), props: { checked: true, background: 'yellow' } })
  })
})

it('accepts code in bold text and in links, in a new page and in an edit', async () => {
  const markdown = 'Run **`npm install`** as in [`the guide`](https://example.com).'
  const shown = 'Run `npm install` as in [the guide](https://example.com).'
  const pageId = await create(markdown)
  expect(await applied(pageId, { op: 'append', markdown })).toContain(shown)
  expect((await (await read(pageId)).markdown()).split(shown)).toHaveLength(3)
})

it('writes to a new page without an empty line at its start', async () => {
  const pageId = ids(await mcp.ok('create_page', { spaceId, title: 'Empty' }))[0]!
  await applied(pageId, { op: 'append', markdown: '# Start\n\ntext' })
  const { text } = await read(pageId)
  expect(blocks(text).map(({ line }) => line)).toEqual(['# Start', 'text'])
})

/** `blockId` is how operations name what a comment line calls the id. */
function renamed({ blockId, checksum }: { blockId: string; checksum: string }) {
  return { id: blockId, checksum }
}

describe('Markdown that a page cannot hold', () => {
  const lost = /Not everything in your Markdown could be taken over:\n- .*sparkle/

  it('is named in the answers of create_page and edit_page, and nothing is said without a reason', async () => {
    const markdown = ':::callout{sparkle=9}\nText\n:::'
    const created = await mcp.ok('create_page', { spaceId, title: 'Notes', markdown })
    expect(created).toMatch(lost)
    const pageId = ids(created)[0]!
    expect(await applied(pageId, { op: 'append', markdown })).toMatch(lost)
    expect(await applied(pageId, { op: 'append', markdown: 'Plain, with $x^2$ and :::nothing' })).not.toContain(
      'Not everything',
    )
    // The same holds for pages that mention people, which are read in another place.
    const mentioning = `${markdown}\n\n@[Olivia](user:${owner.id})`
    expect(await mcp.ok('create_page', { spaceId, title: 'Notes', markdown: mentioning })).toMatch(lost)
  })
})

describe('links to pages that do not lead anywhere', () => {
  const note = (...targets: string[]) =>
    `These page links lead nowhere, because the page does not exist or you cannot open it: ${targets.join(', ')}.`

  it('are stored, and named alike whether the page does not exist or is hidden from the caller', async () => {
    const other = await app.user('Hidden Hank')
    const hiddenSpace = await app.space({ [other.id]: 'full' })
    const client = await mcpClient(app, await other.token('write'))
    const hidden = ids(await client.ok('create_page', { spaceId: hiddenSpace, title: 'Secret' }))[0]!
    await client.close()
    const missing = '0b6a8a52-8ce4-4f3b-9e7f-1e1f6a6c4f00'
    const target = await create('x', 'Visible target')

    const markdown = `See [a](page:) and [b](page:${hidden}), [c](page:${missing}) and [d](page:${target}).`
    const created = await mcp.ok('create_page', { spaceId, title: 'Links', markdown })
    expect(created).toContain(note('page:', `page:${hidden}`, `page:${missing}`))
    const pageId = ids(created)[0]!
    expect(await read(pageId).then((page) => page.markdown())).toContain(`(page:${hidden})`)

    const { id } = await read(pageId)
    const appended = await applied(pageId, { op: 'append', markdown: `[e](page:${missing})` })
    expect(appended).toContain(note(`page:${missing}`))
    const replaced = await applied(pageId, {
      op: 'replace_text',
      blockId: id('See'),
      find: 'See',
      replace: `[f](page:nothing)`,
    })
    expect(replaced).toContain(note('page:nothing'))
    expect(await applied(pageId, { op: 'append', markdown: `[g](page:${target})` })).not.toContain('lead nowhere')

    const comment = await mcp.ok('add_comment', { pageId, body: `Compare [h](page:${hidden})` })
    expect(comment).toContain(note(`page:${hidden}`))
    const threadId = /thread (\S+) on/.exec(comment)![1]!
    expect(await mcp.ok('reply_comment', { threadId, body: `and [i](page:${missing})` })).toContain(
      note(`page:${missing}`),
    )
  })
})

describe('edits that change less than they seem to', () => {
  it('say that nothing changed, and that Markdown for a block stays text in replace_text', async () => {
    const pageId = await create('same text\n\nother')
    const { id } = await read(pageId)
    const same = await applied(pageId, { op: 'replace_text', blockId: id('same'), find: 'same', replace: 'same' })
    expect(same).toMatch(/^Nothing changed: the page already was as the operations say\./)
    const mixed = await applied(
      pageId,
      { op: 'replace_text', blockId: id('same'), find: 'same', replace: 'same' },
      { op: 'replace_text', blockId: id('other'), find: 'other', replace: '### Heading?' },
    )
    expect(mixed).toMatch(/^Applied 2 operations\.\noperations\[0\] \(replace_text\) changed nothing\./m)
    expect(mixed).toContain(
      'operations[1]: "###" at the start is text in this block, not Markdown for a heading, list or the like. `replace` with the checksum changes the type of a block.',
    )
  })

  it('show all rows of a new table, which the next call needs', async () => {
    const pageId = await create('start')
    const table = '| Week | Owner |\n| --- | --- |\n| 1 | Anna |\n| 2 | Ben |'
    const answer = await applied(pageId, { op: 'append', markdown: table })
    expect(answer).toMatch(/\| 1 +\| Anna +\|\n\| 2 +\| Ben +\|/)
    const { id } = await read(pageId)
    const cell = await applied(pageId, {
      op: 'set_cell',
      blockId: id('Week'),
      row: 3,
      column: 2,
      old: 'Ben',
      markdown: 'Carl',
    })
    expect(cell).toMatch(/\| 2 +\| Carl +\|/)
    expect(cell).not.toMatch(/Anna/)
  })

  it('refuse an id that is not a block id as such', async () => {
    const pageId = await create('text')
    const { ref } = await read(pageId)
    const refused = await edit(pageId, { op: 'delete', blockId: ref('text').checksum, checksum: ref('text').checksum })
    expect(refused.text).toMatch(/^Nothing was changed\.\n/)
    expect(refused.text).toContain(
      `"${ref('text').checksum}" is not on the page: the block was removed after you read it, or this is not a block id`,
    )
    expect(refused.text).not.toMatch(/changed after you read/)
  })

  it('append at the end of a section with `section`', async () => {
    const pageId = await create('## Teams\n\nanswer\n\n## Later\n\nmore')
    const { id } = await read(pageId)
    await applied(pageId, { op: 'append', section: id('Teams'), markdown: 'Another answer' })
    expect(await (await read(pageId)).markdown()).toMatch(/## Teams\n\nanswer\n\nAnother answer\n\n## Later/)
  })
})
