import type { Database, Page } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { blocks, ids, type McpTestClient, mcpClient } from './client.ts'

let app: TestApp
let owner: TestUser
let viewer: TestUser
let spaceId: string
let mcp: McpTestClient
let readOnly: McpTestClient
let viewerMcp: McpTestClient

const READ_TOOLS = [
  'search',
  'list_pages',
  'get_page',
  'get_database',
  'query_database',
  'list_comments',
  'list_versions',
  'get_version',
  'get_file',
  'list_users',
  'list_notifications',
]
const WRITE_TOOLS = [
  'create_page',
  'update_page',
  'edit_page',
  'move_page',
  'delete_page',
  'restore_page',
  'update_properties',
  'add_comment',
  'reply_comment',
  'resolve_comment',
  'upload_file',
  'mark_notifications_read',
]

beforeAll(async () => {
  app = await createTestApp({ listen: true })
  owner = await app.user('Olivia Owner')
  viewer = await app.user('Victor Viewer')
  spaceId = await app.space({ [owner.id]: 'full', [viewer.id]: 'view' }, 'Handbook')
  mcp = await mcpClient(app, await owner.token('write'))
  readOnly = await mcpClient(app, await owner.token('read'))
  viewerMcp = await mcpClient(app, await viewer.token('write'))
}, 60_000)

afterAll(async () => {
  for (const client of [mcp, readOnly, viewerMcp]) await client?.close()
  await app?.close()
})

const createPage = async (args: Record<string, unknown>) => {
  const text = await mcp.ok('create_page', args)
  return ids(text)[0]!
}

describe('tool list', () => {
  it('offers clear tools with annotations and strict inputs; read tokens only see reading tools', async () => {
    const { tools } = await mcp.client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort())
    for (const t of tools) {
      expect(t.description!.length, t.name).toBeGreaterThan(30)
      expect(t.inputSchema.additionalProperties, t.name).toBe(false)
      expect(t.annotations?.readOnlyHint, t.name).toBe(READ_TOOLS.includes(t.name))
    }
    expect(tools.find((t) => t.name === 'delete_page')!.annotations).toMatchObject({
      destructiveHint: true,
      idempotentHint: true,
    })
    expect(tools.find((t) => t.name === 'create_page')!.annotations).toMatchObject({ destructiveHint: false })
    const read = await readOnly.client.listTools()
    expect(read.tools.map((t) => t.name).sort()).toEqual([...READ_TOOLS].sort())
    // No tools for permanent deletion, permissions or administration.
    expect(tools.some((t) => /purge|permanent|grant|permission|admin|token/.test(t.name))).toBe(false)
    expect(mcp.client.getInstructions()).toContain('<!-- block <id> <checksum> -->')
  })

  it('refuses unknown arguments and wrong ids with a helpful text', async () => {
    const extra = await mcp.call('get_page', { pageId: spaceId, colour: 'red' })
    expect(extra.isError).toBe(true)
    expect(extra.text).toMatch(/colour|Unrecognized/i)
    const bad = await mcp.call('get_page', { pageId: 'the start page' })
    expect(bad.isError).toBe(true)
    expect(bad.text).toMatch(/must be an id/)
  })
})

describe('pages', () => {
  it('creates, reads, lists, searches, renames, moves, deletes and restores', async () => {
    const parent = await createPage({ spaceId, title: 'Guides', markdown: 'All our guides.' })
    const child = await createPage({
      parentId: parent,
      title: 'Onboarding',
      markdown: '# Welcome\n\nFirst steps for zebrafish keepers.\n\n- [ ] Read this',
    })
    // Accepts page addresses as well.
    const page = await mcp.ok('get_page', { pageId: `http://localhost:3000/p/${child}` })
    expect(page).toContain('# Onboarding')
    // The address it names carries the title, and comes back as the same page: with this title, an older one, and
    // one that holds the id of another page. What follows the path does not count either.
    expect(page).toContain(`id: ${child} | address: http://localhost:3000/p/onboarding-${child}\n`)
    for (const address of [
      `http://localhost:3000/p/onboarding-${child}`,
      `http://localhost:3000/p/first-steps-${child}#${parent}`,
      `http://localhost:3000/p/copy-of-${parent}-${child}?view=${parent}`,
    ])
      expect(await mcp.ok('get_page', { pageId: address }), address).toContain(`id: ${child} |`)
    expect(page).toContain(`path: Handbook / Guides (space ${spaceId})`)
    expect(page).toMatch(/<!-- block \S+ [a-f0-9]{10} -->\n# Welcome/)
    const plain = await mcp.ok('get_page', { pageId: child, format: 'markdown' })
    expect(plain).not.toContain('<!-- block')
    expect(plain).toContain('- [ ] Read this')

    expect(await mcp.ok('list_pages', {})).toContain(`Handbook (space ${spaceId})`)
    const tree = await mcp.ok('list_pages', { spaceId, depth: 2 })
    expect(tree).toContain(`- Guides (${parent})`)
    expect(tree).toContain(`  - Onboarding (${child})`)
    expect(await mcp.ok('list_pages', { pageId: parent })).toContain(`Onboarding (${child})`)

    await app.settle()
    const found = await mcp.ok('search', { query: 'zebrafish' })
    expect(found).toContain(`Onboarding (${child})`)
    expect(found).toContain('<<')
    expect(await mcp.ok('search', { query: 'zebrafish', underPageId: child })).toContain(child)
    expect(await mcp.ok('search', { query: 'nonexistingwordxyz' })).toMatch(/No pages match/)

    expect(await mcp.ok('update_page', { pageId: child, title: 'Getting started', icon: '🚀' })).toContain(
      '🚀 Getting started',
    )
    expect(await mcp.ok('move_page', { pageId: child, parentId: null, spaceId })).toContain('top level')
    expect(await mcp.ok('move_page', { pageId: child, parentId: parent })).toContain('below Guides')
    expect(await mcp.ok('delete_page', { pageId: child })).toContain('trash')
    expect((await mcp.call('get_page', { pageId: child })).text).toContain('in the trash')
    expect(await mcp.ok('restore_page', { pageId: child })).toContain('Restored')

    // Every change is marked as made by an agent.
    const view = await owner.ok<Page>('GET', `/pages/${child}`)
    expect(view.createdBy).toMatchObject({ agent: true, user: { id: owner.id } })
    expect(view.updatedBy.agent).toBe(true)
  })

  it('refuses what the token may not do, with the next step', async () => {
    const page = await createPage({ spaceId, title: 'Locked' })
    const missing = await mcp.call('get_page', { pageId: '01900000-0000-7000-8000-000000000000' })
    expect(missing).toMatchObject({ isError: true })
    expect(missing.text).toMatch(/not found[\s\S]*search or list_pages/)
    const denied = await viewerMcp.call('update_page', { pageId: page, title: 'Mine' })
    expect(denied.isError).toBe(true)
    expect(denied.text).toMatch(/do not have access|role/)
    expect(
      (await viewerMcp.call('edit_page', { pageId: page, operations: [{ op: 'append', markdown: 'x' }] })).isError,
    ).toBe(true)
    expect((await viewerMcp.call('delete_page', { pageId: page })).isError).toBe(true)
    // A read token has no writing tools at all, also when it calls one by name.
    const write = await readOnly.call('create_page', { spaceId, title: 'Nope' })
    expect(write.isError).toBe(true)
    expect(write.text).toMatch(/not found/i)
    expect(await readOnly.ok('get_page', { pageId: page })).toContain('# Locked')
    expect((await mcp.call('create_page', { title: 'Nowhere' })).text).toMatch(/parentId or a spaceId/)
    const hidden = await app.space({ [viewer.id]: 'full' })
    expect((await mcp.call('create_page', { spaceId: hidden, title: 'Hidden' })).isError).toBe(true)
  })
})

describe('content', () => {
  it('edits blocks, refuses outdated checksums with the current blocks, and accepts the repeat', async () => {
    const id = await createPage({ spaceId, title: 'Edit me', markdown: 'First paragraph.\n\nSecond paragraph.' })
    const [first, second] = blocks(await mcp.ok('get_page', { pageId: id }))
    const result = await mcp.ok('edit_page', {
      pageId: id,
      operations: [
        { op: 'replace', blockId: first!.id, checksum: first!.checksum, markdown: 'First, changed.' },
        { op: 'append', markdown: '## Added\n\n- [ ] task' },
        { op: 'replace_text', blockId: second!.id, find: 'Second', replace: 'Zweiter' },
      ],
    })
    expect(result).toMatch(/Applied 3 operations/)
    expect(result).toContain('First, changed.')

    // The old checksum of the first block is outdated now.
    const stale = await mcp.call('edit_page', {
      pageId: id,
      operations: [{ op: 'delete', blockId: first!.id, checksum: first!.checksum }],
    })
    expect(stale.isError).toBe(true)
    expect(stale.text).toContain('Nothing was changed')
    const current = blocks(stale.text)
    expect(current[0]).toMatchObject({ id: first!.id, line: 'First, changed.' })
    expect(current[0]!.checksum).not.toBe(first!.checksum)
    await mcp.ok('edit_page', {
      pageId: id,
      operations: [{ op: 'delete', blockId: first!.id, checksum: current[0]!.checksum }],
    })

    const after = await mcp.ok('get_page', { pageId: id, format: 'markdown' })
    expect(after).not.toContain('First')
    expect(after).toContain('Zweiter paragraph.')
    expect(after).toContain('## Added')
    const todo = blocks(await mcp.ok('get_page', { pageId: id })).find((b) => b.line.startsWith('- [ ]'))!
    await mcp.ok('edit_page', {
      pageId: id,
      operations: [{ op: 'set_props', blockId: todo.id, props: { checked: true } }],
    })
    expect(await mcp.ok('get_page', { pageId: id, format: 'markdown' })).toContain('- [x] task')
    const wrong = await mcp.call('edit_page', {
      pageId: id,
      operations: [{ op: 'replace', blockId: todo.id, checksum: 'nope', markdown: 'x' }],
    })
    expect(wrong.text).toMatch(/10 characters/)
  })

  it('reads large pages in parts and notices changes between parts', async () => {
    const markdown = Array.from({ length: 300 }, (_, i) => `Paragraph number ${i} ${'lorem ipsum '.repeat(20)}`).join(
      '\n\n',
    )
    const id = await createPage({ spaceId, title: 'Large', markdown })
    let cursor: string | undefined
    const seen: number[] = []
    let parts = 0
    do {
      const text = await mcp.ok('get_page', { pageId: id, maxChars: 10_000, ...(cursor ? { cursor } : {}) })
      parts++
      seen.push(...[...text.matchAll(/Paragraph number (\d+)/g)].map((m) => Number(m[1])))
      cursor = /cursor "([^"]+)"/.exec(text)?.[1]
    } while (cursor)
    expect(parts).toBeGreaterThan(3)
    expect(seen).toEqual(Array.from({ length: 300 }, (_, i) => i))

    const firstPart = await mcp.ok('get_page', { pageId: id, maxChars: 10_000 })
    const next = /cursor "([^"]+)"/.exec(firstPart)![1]
    await mcp.ok('edit_page', { pageId: id, operations: [{ op: 'append', markdown: 'A late addition.' }] })
    const changed = await mcp.call('get_page', { pageId: id, maxChars: 10_000, cursor: next })
    expect(changed.isError).toBe(true)
    expect(changed.text).toMatch(/changed after you read the previous part/)
  })
})

describe('databases', () => {
  let database: Database
  beforeAll(async () => {
    database = await owner.ok<Database>('POST', '/databases', {
      spaceId,
      parentId: null,
      title: 'Tasks',
      properties: [
        {
          name: 'Status',
          type: 'status',
          config: {
            options: [
              { id: 'todo1', name: 'To do', group: 'todo' },
              { id: 'doing1', name: 'Doing', group: 'in_progress' },
              { id: 'done1', name: 'Done', group: 'done' },
            ],
          },
        },
        {
          name: 'Tags',
          type: 'multi_select',
          config: {
            options: [
              { id: 'red1', name: 'Urgent' },
              { id: 'blu1', name: 'Later' },
            ],
          },
        },
        { name: 'Owner', type: 'person', config: {} },
        { name: 'Due', type: 'date', config: {} },
        { name: 'Points', type: 'number', config: {} },
      ],
    })
  })

  it('shows the schema, creates rows with names, queries and changes values', async () => {
    const schema = await mcp.ok('get_database', { databaseId: database.id })
    expect(schema).toMatch(/- Status \(id \w+, status\); options: To do \[todo\], Doing \[in_progress\], Done \[done\]/)
    const a = await createPage({
      parentId: database.id,
      title: 'Write docs',
      properties: { Status: 'Doing', Tags: ['Urgent'], Owner: ['me'], Points: 3 },
    })
    const b = await createPage({
      parentId: database.id,
      title: 'Plan release',
      properties: { Status: 'to do', Due: '2030-01-31', Points: 5 },
    })
    const row = await mcp.ok('get_page', { pageId: a })
    expect(row).toContain('- Status: Doing')
    expect(row).toContain(`- Owner: Olivia Owner (${owner.id})`)

    const doing = await mcp.ok('query_database', {
      databaseId: database.id,
      where: [{ field: 'status', operator: 'equals', value: 'Doing' }],
    })
    expect(doing).toMatch(/^1 row match/)
    expect(doing).toContain(`Write docs (${a}) | Status: Doing | Tags: Urgent`)
    const sorted = await mcp.ok('query_database', {
      databaseId: database.id,
      sorts: [{ field: 'Points', direction: 'desc' }],
    })
    expect(ids(sorted).filter((x) => x === a || x === b)).toEqual([b, a])
    const either = await mcp.ok('query_database', {
      databaseId: database.id,
      match: 'any',
      where: [
        { field: 'Tags', operator: 'any_of', value: ['urgent'] },
        { field: 'Due', operator: 'is_not_empty' },
      ],
    })
    expect(
      ids(either)
        .filter((x) => x !== owner.id)
        .sort(),
    ).toEqual([a, b].sort())
    const paged = await mcp.ok('query_database', { databaseId: database.id, limit: 1 })
    expect(paged).toMatch(/cursor "/)

    const updated = await mcp.ok('update_properties', {
      pageId: b,
      set: { Status: 'Done' },
      add: { Tags: ['Later', 'Urgent'] },
    })
    expect(updated).toContain('Status: Done')
    expect(updated).toContain('Tags: Later, Urgent')
    expect(await mcp.ok('update_properties', { pageId: b, remove: { Tags: ['Later'] } })).toContain('Tags: Urgent |')

    const wrongOption = await mcp.call('update_properties', { pageId: b, set: { Status: 'Finished' } })
    expect(wrongOption.text).toContain('Options: To do, Doing, Done')
    const wrongProperty = await mcp.call('query_database', {
      databaseId: database.id,
      where: [{ field: 'Colour', operator: 'is_empty' }],
    })
    expect(wrongProperty.text).toMatch(/no property "Colour". Properties: Status, Tags/)
    expect((await mcp.call('update_properties', { pageId: b, add: { Status: ['Done'] } })).text).toMatch(
      /set Status with "set"/,
    )
    const notRow = await createPage({ spaceId, title: 'Plain' })
    expect(await mcp.ok('update_properties', { pageId: notRow, set: { Status: 'Done' } })).toMatch(/not a row/)
    expect((await viewerMcp.call('update_properties', { pageId: a, set: { Points: 1 } })).isError).toBe(true)
  })
})

describe('comments, versions, files and people', () => {
  it('comments, replies and resolves', async () => {
    const id = await createPage({ spaceId, title: 'Discussed', markdown: 'The budget is 100.' })
    const [block] = blocks(await mcp.ok('get_page', { pageId: id }))
    const started = await mcp.ok('add_comment', {
      pageId: id,
      blockId: block!.id,
      quote: 'budget',
      body: 'Is this current?',
    })
    const threadId = /thread ([0-9a-f-]{36})/.exec(started)![1]!
    // Viewers may read comments but not write them.
    expect((await viewerMcp.call('reply_comment', { threadId, body: 'Me too' })).isError).toBe(true)
    await mcp.ok('reply_comment', { threadId, body: `Yes, @[Victor Viewer](user:${viewer.id})` })
    const listed = await mcp.ok('list_comments', { pageId: id })
    expect(listed).toContain(`Thread ${threadId} on block ${block!.id} "budget"`)
    expect(listed).toContain('Olivia Owner (agent)')
    expect(listed).toContain('Yes, @[Victor Viewer]')
    expect(await viewerMcp.ok('list_comments', { pageId: id })).toContain('Is this current?')
    expect(await mcp.ok('resolve_comment', { threadId })).toContain('resolved')
    expect(await mcp.ok('list_comments', { pageId: id })).toMatch(/no open comments/)
    expect(await mcp.ok('list_comments', { pageId: id, includeResolved: true })).toContain('[resolved by Olivia Owner]')
    expect(await mcp.ok('resolve_comment', { threadId, resolved: false })).toContain('open')
    expect((await mcp.call('add_comment', { pageId: id, quote: 'budget', body: 'x' })).text).toMatch(
      /needs the blockId/,
    )
  })

  it('lists and reads versions', async () => {
    const id = await createPage({ spaceId, title: 'Versioned', markdown: 'Old text.' })
    await owner.ok('POST', `/pages/${id}/versions`, { name: 'Before rewrite' })
    const [block] = blocks(await mcp.ok('get_page', { pageId: id }))
    await mcp.ok('edit_page', {
      pageId: id,
      operations: [{ op: 'replace', blockId: block!.id, checksum: block!.checksum, markdown: 'New text.' }],
    })
    const list = await mcp.ok('list_versions', { pageId: id })
    expect(list).toContain('"Before rewrite"')
    const versionId = /- ([0-9a-f-]{36}) \S+ named/.exec(list)![1]!
    const old = await mcp.ok('get_version', { versionId, format: 'markdown' })
    expect(old).toContain('Old text.')
    expect(old).not.toContain('New text.')
  })

  it('uploads and reads files', async () => {
    const id = await createPage({ spaceId, title: 'With files' })
    const stored = await mcp.ok('upload_file', {
      pageId: id,
      name: 'notes.txt',
      contentBase64: Buffer.from('hello from a file').toString('base64'),
    })
    const ref = /tp-file:([0-9a-f-]{36})/.exec(stored)![1]!
    expect(stored).toContain('::file{src="tp-file:')
    const read = await mcp.ok('get_file', { fileId: `tp-file:${ref}` })
    expect(read).toContain('hello from a file')
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    const image = await mcp.ok('upload_file', { pageId: id, name: 'dot.png', contentBase64: png.toString('base64') })
    expect(image).toContain('![dot.png](tp-file:')
    const imageId = /tp-file:([0-9a-f-]{36})/.exec(image)![1]!
    const shown = await mcp.call('get_file', { fileId: imageId })
    expect(shown.result.content.some((part) => part.type === 'image')).toBe(true)
    // Files of pages one cannot see do not exist.
    const hidden = await app.space({ [owner.id]: 'full' })
    const secret = await createPage({ spaceId: hidden, title: 'Secret' })
    const secretFile = ids(
      (await mcp.ok('upload_file', { pageId: secret, name: 's.txt', contentBase64: 'c2VjcmV0' })).replace(
        /tp-file:([0-9a-f-]{36})/,
        '($1)',
      ),
    )[0]!
    expect((await viewerMcp.call('get_file', { fileId: secretFile })).isError).toBe(true)
    expect((await viewerMcp.call('upload_file', { pageId: id, name: 'x.txt', contentBase64: 'eA==' })).isError).toBe(
      true,
    )
  })

  it('finds people', async () => {
    const found = await mcp.ok('list_users', { query: 'Victor' })
    expect(found).toBe(`- Victor Viewer (${viewer.id})`)
  })
})

describe('a call that changes nothing because its input is not enough', () => {
  it('is an error, not an answer: an agent that only looks whether a call worked must not take it for done', async () => {
    const pageId = await createPage({ spaceId, title: 'Not enough' })
    const calls: [string, Record<string, unknown>, RegExp][] = [
      ['create_page', { title: 'Nowhere' }, /parentId or a spaceId/],
      ['create_page', { parentId: pageId, title: 'No row', properties: { Status: 'Open' } }, /rows of a database/],
      ['update_page', { pageId }, /Nothing to change/],
      ['move_page', { pageId, parentId: null }, /spaceId/],
      ['update_properties', { pageId }, /Nothing to change/],
      ['add_comment', { pageId, quote: 'text', body: 'Where?' }, /needs the blockId/],
      ['upload_file', { pageId, name: 'a.txt', contentBase64: '=' }, /empty or not valid/],
    ]
    for (const [name, args, message] of calls) {
      const { text, isError } = await mcp.call(name, args)
      expect(isError, `${name}: ${text}`).toBe(true)
      expect(text).toMatch(message)
    }
  })
})
