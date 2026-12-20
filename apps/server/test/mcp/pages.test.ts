import type { Database, Page } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { blocks, ids, type McpTestClient, mcpClient } from './client.ts'

/** What the page tools say about places, databases and search results. */

let app: TestApp
let owner: TestUser
let reader: TestUser
let spaceId: string
let mcp: McpTestClient
let readerMcp: McpTestClient

beforeAll(async () => {
  app = await createTestApp({ listen: true })
  owner = await app.user('Olivia Owner')
  reader = await app.user('Rita Reader')
  spaceId = await app.space({ [owner.id]: 'full', [reader.id]: 'view' }, 'Handbook')
  mcp = await mcpClient(app, await owner.token('write'))
  readerMcp = await mcpClient(app, await reader.token('read'))
}, 60_000)

afterAll(async () => {
  for (const client of [mcp, readerMcp]) await client?.close()
  await app?.close()
})

const create = async (args: Record<string, unknown>) => ids(await mcp.ok('create_page', args))[0]!
const fullAccess = (user: TestUser) => ({ subject: { kind: 'user', id: user.id }, role: 'full' })
const createTasks = (title: string) =>
  owner.ok<Database>('POST', '/databases', {
    spaceId,
    parentId: null,
    title,
    properties: [
      {
        name: 'Status',
        type: 'status',
        config: {
          options: [
            { id: 'done1', name: 'Done', group: 'done' },
            { id: 'open1', name: 'Open', group: 'todo' },
          ],
        },
      },
    ],
  })

describe('databases among the pages', () => {
  it('tells how many rows a database has, counting only those the caller may see', async () => {
    const tasks = await createTasks('Tasks')
    expect(await mcp.ok('list_pages', { pageId: tasks.id })).toContain('is a database with 0 rows')
    await create({ parentId: tasks.id, title: 'One' })
    expect(await mcp.ok('list_pages', { pageId: tasks.id })).toContain('with 1 row. query_database reads them')
    const secret = await create({ parentId: tasks.id, title: 'Two' })
    await owner.ok('PUT', `/pages/${secret}/grants`, { grants: [fullAccess(owner)] })
    expect(await mcp.ok('list_pages', { spaceId })).toContain(`Tasks (${tasks.id}) [database, 2 rows]`)
    expect(await readerMcp.ok('list_pages', { spaceId })).toContain(`Tasks (${tasks.id}) [database, 1 row]`)
    expect(await readerMcp.ok('list_pages', { pageId: tasks.id })).toContain('with 1 row.')
  })
})

describe('a shared row of a hidden database', () => {
  it('can be read, without the names of its properties', async () => {
    const closed = await app.space({ [owner.id]: 'full' }, 'Closed')
    const database = await owner.ok<Database>('POST', '/databases', {
      spaceId: closed,
      parentId: null,
      title: 'Secret plans',
      properties: [{ name: 'Salary', type: 'number', config: {} }],
    })
    const row = await create({ parentId: database.id, title: 'Shared', markdown: 'Text', properties: { Salary: 5 } })
    const edit = { subject: { kind: 'user', id: reader.id }, role: 'edit' }
    await owner.ok('PUT', `/pages/${row}/grants`, { grants: [fullAccess(owner), edit] })
    const text = await readerMcp.ok('get_page', { pageId: row })
    expect(text).toContain('Text')
    expect(text).toContain('a database that you cannot see')
    expect(text).not.toMatch(/Secret plans|Salary/)
    const writer = await mcpClient(app, await reader.token('write'))
    try {
      const { text: refused, isError } = await writer.call('update_properties', { pageId: row, set: { Salary: 9 } })
      expect(isError).toBe(true)
      expect(refused).toContain('not the database it belongs to')
    } finally {
      await writer.close()
    }
  })
})

describe('places', () => {
  it('names the place a page is moved to, deleted from and restored to', async () => {
    const parent = await create({ spaceId, title: 'Guides' })
    const child = await create({ parentId: parent, title: 'Onboarding' })
    const place = 'below Guides (path: Handbook / Guides)'
    expect(await mcp.ok('delete_page', { pageId: child })).toContain(`It was ${place}`)
    expect(await mcp.ok('restore_page', { pageId: child })).toContain(`It is now ${place}`)
    expect(await mcp.ok('move_page', { pageId: child, parentId: null, spaceId })).toContain(
      'It is now at the top level of Handbook.',
    )
    expect(await mcp.ok('move_page', { pageId: child, parentId: parent })).toContain(`It is now ${place}`)
  })

  it('says why a page comes back at the top level', async () => {
    const parent = await create({ spaceId, title: 'Old guides' })
    const child = await create({ parentId: parent, title: 'Checklist' })
    await mcp.ok('delete_page', { pageId: child })
    await mcp.ok('delete_page', { pageId: parent })
    const text = await mcp.ok('restore_page', { pageId: child })
    expect(text).toContain('at the top level of Handbook')
    expect(text).toContain(`Old guides (${parent}), where it was before, is still in the trash`)
  })

  it('says that a page becomes a row, with its status, and that it is none any more', async () => {
    const tasks = await createTasks('Chores')
    const page = await create({ spaceId, title: 'Sweep' })
    expect(await mcp.ok('move_page', { pageId: page, parentId: tasks.id })).toContain(
      `It is now a row of the database Chores (${tasks.id}) with Status: Open.`,
    )
    await mcp.ok('update_properties', { pageId: page, set: { Status: 'Done' } })
    expect(await mcp.ok('move_page', { pageId: page, parentId: null, spaceId })).toContain('no longer a row')
    expect(await mcp.ok('move_page', { pageId: page, parentId: tasks.id })).toContain('with Status: Done.')
    await mcp.ok('delete_page', { pageId: page })
    await mcp.ok('delete_page', { pageId: tasks.id })
    const text = await mcp.ok('restore_page', { pageId: page })
    expect(text).toContain('Chores')
    expect(text).toContain('no longer a row')
  })

  it('does not name a hidden page above', async () => {
    const parent = await create({ spaceId, title: 'Hidden plans' })
    const child = await create({ parentId: parent, title: 'Shared part' })
    await owner.ok('PUT', `/pages/${parent}/grants`, { grants: [fullAccess(owner)] })
    await owner.ok('PUT', `/pages/${child}/grants`, { grants: [fullAccess(owner), fullAccess(reader)] })
    const writer = await mcpClient(app, await reader.token('write'))
    try {
      const deleted = await writer.ok('delete_page', { pageId: child })
      await owner.ok('DELETE', `/pages/${parent}`)
      const restored = await writer.call('restore_page', { pageId: child })
      expect(`${deleted} ${restored.text}`).not.toContain('Hidden plans')
    } finally {
      await writer.close()
    }
  })
})

describe('search', () => {
  it('separates pages with all words from those that only come close', async () => {
    const all = await create({ spaceId, title: 'Invoice archive', markdown: 'Where invoices of suppliers are kept.' })
    const some = await create({ spaceId, title: 'Suppliers', markdown: 'Who delivers what.' })
    await app.settle()
    const both = await mcp.ok('search', { query: 'invoice suppliers archive' })
    expect(both.indexOf(all)).toBeGreaterThan(0)
    expect(both).not.toContain('No page has all these words')
    const typing = await mcp.ok('search', { query: 'supliers' })
    expect(typing).toMatch(/No page has all these words as written. With similar words/)
    expect(ids(typing)).toEqual(expect.arrayContaining([some]))
    const page = await owner.ok<Page>('GET', `/pages/${all}`)
    expect(await mcp.ok('search', { query: `"${page.title}"` })).toContain(all)
  })

  it('marks pages that have only some words of a question, with the words they miss', async () => {
    const faq = await create({ spaceId, title: 'Planner help', markdown: 'The garden planner works offline.' })
    await app.settle()
    const answer = await mcp.ok('search', { query: 'Can I use the garden planner without internet?' })
    expect(answer).toContain('No page has all these words as written. With similar words, or only some of them:')
    expect(answer).toContain(`Planner help (${faq}) [not all words found, missing: use, without, internet]`)
  })
})

describe('the headings of a page', () => {
  /** Level, text, id and size of every heading in an answer. */
  const headings = (answer: string) =>
    [...answer.matchAll(/^(#{1,6}) (.*) \(([^\s()]+), ([\d,]+)\)$/gm)].map(([, level, text, id, chars]) => ({
      level: level!.length,
      text: text!,
      id: id!,
      chars: Number(chars!.replaceAll(',', '')),
    }))
  const contentOf = (answer: string) => answer.slice(answer.indexOf('<!-- block'))
  const MARKDOWN = [
    'Before the first heading.',
    '# Orders',
    'How orders work.',
    '## Create an *order*',
    `Text ${'about it '.repeat(80)}`,
    '::::columns\n:::column\n### In a column\n\nBeside.\n:::\n\n:::column\nText.\n:::\n::::',
    '## Cancel',
    '- one\n  - two',
    '# Invoices',
    'The end.',
  ].join('\n\n')

  it('lists them in order with ids and sizes, without the text', async () => {
    const pageId = await create({ spaceId, title: 'Manual', markdown: MARKDOWN })
    const answer = await readerMcp.ok('get_page', { pageId, format: 'outline' })
    const found = headings(answer)
    expect(found.map(({ level, text }) => `${level} ${text}`)).toEqual([
      '1 Orders',
      '2 Create an order',
      '3 In a column',
      '2 Cancel',
      '1 Invoices',
    ])
    expect(answer).toContain('# Manual')
    expect(answer).toContain('Headings (5)')
    for (const text of ['Before the first', 'How orders work', 'about it', 'Beside', 'The end']) {
      expect(answer).not.toContain(text)
    }
    // Every id reads its section, and the size says about how long that is.
    for (const { id, text, chars } of found) {
      const section = contentOf(await readerMcp.ok('get_page', { pageId, section: id }))
      expect(section.split('\n')[1]!.replace(/[#*]/g, '').trim(), text).toBe(text)
      expect(Math.abs(section.length - chars), `${text}: ${section.length}, announced ${chars}`).toBeLessThan(
        40 + section.length * 0.15,
      )
    }
    const whole = contentOf(await readerMcp.ok('get_page', { pageId })).length
    const announced = Number(/Everything together has about ([\d,]+)/.exec(answer)![1]!.replaceAll(',', ''))
    expect(Math.abs(whole - announced)).toBeLessThan(whole * 0.15)
  })

  it('lists those of one section', async () => {
    const pageId = await create({ spaceId, title: 'Manual', markdown: MARKDOWN })
    const answer = await readerMcp.ok('get_page', { pageId, format: 'outline', section: 'Orders' })
    expect(headings(answer).map(({ text }) => text)).toEqual(['Orders', 'Create an order', 'In a column', 'Cancel'])
  })

  it('comes in parts on a page with very many headings, and starts again when one was added', async () => {
    const pageId = await create({
      spaceId,
      title: 'Many',
      markdown: Array.from({ length: 120 }, (_, i) => `## Part ${i + 1}\n\nText.`).join('\n\n'),
    })
    const read = (cursor?: string) => mcp.call('get_page', { pageId, format: 'outline', maxChars: 2000, cursor })
    const next = (text: string) => /cursor "([^"]+)"/.exec(text)?.[1]
    const first = await read()
    const seen = [first.text]
    while (next(seen.at(-1)!)) seen.push((await read(next(seen.at(-1)!))).text)
    expect(seen.length).toBeGreaterThan(2)
    expect(seen.flatMap(headings).map(({ text }) => text)).toEqual(
      Array.from({ length: 120 }, (_, i) => `Part ${i + 1}`),
    )
    // Text below a heading changes sizes only; the parts still fit together.
    await mcp.ok('edit_page', { pageId, operations: [{ op: 'append', markdown: 'More text.' }] })
    expect((await read(next(first.text))).isError).toBe(false)
    await mcp.ok('edit_page', { pageId, operations: [{ op: 'append', markdown: '## One more' }] })
    const changed = await read(next(first.text))
    expect(changed).toMatchObject({ isError: true })
    expect(changed.text).toContain('The content changed')
  })

  it('says so when there are none, or nothing at all', async () => {
    const plain = await create({ spaceId, title: 'Plain', markdown: 'Only text.' })
    expect(await mcp.ok('get_page', { pageId: plain, format: 'outline' })).toMatch(
      /There are no headings\. Everything together has about \d+ characters\./,
    )
    const empty = await create({ spaceId, title: 'Empty' })
    expect(headings(await mcp.ok('get_page', { pageId: empty, format: 'outline' }))).toEqual([])
  })

  it('tells nothing about a page the caller cannot see', async () => {
    const pageId = await create({ spaceId, title: 'Closed', markdown: '# Secret plan' })
    await owner.ok('PUT', `/pages/${pageId}/grants`, { grants: [fullAccess(owner)] })
    const hidden = await readerMcp.call('get_page', { pageId, format: 'outline' })
    expect(hidden).toMatchObject({ isError: true })
    expect(hidden.text).toMatch(/^Page not found/)
  })

  it('is in the HTTP API, for versions too', async () => {
    const pageId = await create({ spaceId, title: 'Api', markdown: '# First\n\nText.\n\n## Second' })
    const { outline, markdown } = await owner.ok('GET', `/pages/${pageId}/content?format=outline`)
    expect(markdown).toBeUndefined()
    expect(outline.headings).toMatchObject([
      { level: 1, text: 'First' },
      { level: 2, text: 'Second' },
    ])
    expect(outline.headings[0].chars).toBe(outline.chars)
    const version = await owner.ok('POST', `/pages/${pageId}/versions`, { name: 'kept' })
    const kept = await owner.ok('GET', `/versions/${version.id}/content?format=outline`)
    expect(kept.outline).toEqual(outline)
  })
})

describe('one section of a page', () => {
  const MARKDOWN = [
    '# One',
    'First text.',
    '## Part of one',
    '- item\n  - nested item',
    '# Two',
    'Second text.',
    '## Deep',
    '### Deeper',
    'Deep text.',
    '## Next',
    'Last text.',
  ].join('\n\n')
  let pageId: string
  let full: string
  const id = (line: string) => blocks(full).find((block) => block.line === line)!.id
  /** The blocks of the whole page from one line up to another one. */
  const between = (from: string, to: string | null) => {
    const at = (line: string) => full.indexOf(`<!-- block ${id(line)} `)
    return full.slice(at(from), to === null ? undefined : at(to)).trimEnd()
  }

  beforeAll(async () => {
    pageId = await create({ spaceId, title: 'Sections', markdown: MARKDOWN })
    full = await readerMcp.ok('get_page', { pageId })
  })

  it('reads a heading with everything up to the next one of its level, as in the whole page', async () => {
    for (const [from, to] of [
      ['# One', '# Two'],
      ['## Part of one', '# Two'],
      ['# Two', null],
      ['## Deep', '## Next'],
      ['### Deeper', '## Next'],
    ] as const) {
      const text = await readerMcp.ok('get_page', { pageId, section: id(from) })
      expect(text).toContain('# Sections')
      expect(text.slice(text.indexOf('<!-- block')), from).toBe(between(from, to))
    }
    const plain = await readerMcp.ok('get_page', { pageId, section: id('## Next'), format: 'markdown' })
    expect(plain.endsWith('Content:\n## Next\n\nLast text.')).toBe(true)
  })

  it('reads a long section in parts', async () => {
    const long = [
      '# Start',
      'Before.',
      '# Long',
      ...Array.from({ length: 60 }, (_, i) => `Line ${i} ${'x'.repeat(80)}`),
    ]
    const page = await create({ spaceId, title: 'Long', markdown: [...long, '# End', 'After.'].join('\n\n') })
    const section = blocks(await mcp.ok('get_page', { pageId: page })).find((block) => block.line === '# Long')!.id
    let text = await mcp.ok('get_page', { pageId: page, section, maxChars: 4000 })
    const seen = [text]
    while (text.includes('[More content follows')) {
      expect(text).toContain(`section "${section}"`)
      const cursor = /cursor "([^"]+)"/.exec(text)![1]!
      text = await mcp.ok('get_page', { pageId: page, section, maxChars: 4000, cursor })
      seen.push(text)
    }
    const lines = seen.flatMap((part) => blocks(part).map((block) => block.line.split(' x')[0]))
    expect(seen.length).toBeGreaterThan(1)
    expect(lines).toEqual(['# Long', ...Array.from({ length: 60 }, (_, i) => `Line ${i}`)])
  })

  it('refuses a block that is no heading or does not exist', async () => {
    const text = await mcp.call('get_page', { pageId, section: id('First text.') })
    expect(text).toMatchObject({ isError: true })
    expect(text.text).toContain('is not a heading, so it has no section')
    const missing = await mcp.call('get_page', { pageId, section: 'nope' })
    expect(missing).toMatchObject({ isError: true })
    expect(missing.text).toContain('There is no block with the id "nope" and no heading with this text.')
  })

  it('tells nothing about a page the caller cannot see', async () => {
    const page = await create({ spaceId, title: 'Closed', markdown: '# Secret' })
    const section = blocks(await mcp.ok('get_page', { pageId: page }))[0]!.id
    await owner.ok('PUT', `/pages/${page}/grants`, { grants: [fullAccess(owner)] })
    const hidden = await readerMcp.call('get_page', { pageId: page, section })
    expect(hidden).toMatchObject({ isError: true })
    expect(hidden.text).toMatch(/^Page not found/)
  })
})
