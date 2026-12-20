import type { Page } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { blocks, ids, type McpTestClient, mcpClient } from './client.ts'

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
  spaceId = await app.space({ [owner.id]: 'full', [reader.id]: 'comment' })
  mcp = await mcpClient(app, await owner.token('write'))
  readerMcp = await mcpClient(app, await reader.token('write'))
}, 60_000)

afterAll(async () => {
  for (const client of [mcp, readerMcp]) await client?.close()
  await app?.close()
})

const create = async (markdown: string) => {
  const pageId = ids(await mcp.ok('create_page', { spaceId, title: 'Page', markdown }))[0]!
  return { pageId, blocks: blocks(await mcp.ok('get_page', { pageId })) }
}
const threadIn = (text: string) => /thread ([0-9a-f-]{36})/i.exec(text)![1]!

describe('comments on a passage', () => {
  it('refuses a quote that is not in the block and shows the text it has', async () => {
    const { pageId, blocks: list } = await create('The **budget** is 100.\n\nOther block.')
    const blockId = list[0]!.id
    for (const [quote, occurrence] of [
      ['budget is 200', 0],
      ['**budget**', 0],
      ['Other', 0],
      ['budget', 1],
    ] as const) {
      const { text, isError } = await mcp.call('add_comment', { pageId, blockId, quote, occurrence, body: 'Hm' })
      expect(isError, quote).toBe(true)
      expect(text).toContain('The quote is not in the block')
      expect(text).toContain('The budget is 100.')
    }
    const unknown = await mcp.call('add_comment', { pageId, blockId: 'nope', body: 'Hm' })
    expect(unknown.text).toContain('no block nope')
    expect(await mcp.ok('list_comments', { pageId })).toMatch(/no open comments/)
    expect(await mcp.ok('add_comment', { pageId, blockId, quote: 'budget is', body: 'Hm' })).toContain(
      `on the quoted text in block ${blockId}`,
    )
    expect(await mcp.ok('add_comment', { pageId, blockId, body: 'Hm' })).toContain(`on the whole block ${blockId}`)
  })

  it('says that a quote in a table belongs to the whole table', async () => {
    const { pageId, blocks: list } = await create('| Item | Price |\n| --- | --- |\n| Tea | 3 euros |')
    const args = { pageId, blockId: list[0]!.id, body: 'Still right?' }
    const answer = await mcp.ok('add_comment', { ...args, quote: '3 euros' })
    expect(answer).toContain(`on the whole block ${list[0]!.id}. It is a table`)
    expect((await mcp.call('add_comment', { ...args, quote: '4 euros' })).text).toContain('Tea | 3 euros')
  })

  it('says when the quoted text has changed or its block is gone', async () => {
    const { pageId, blocks: list } = await create('The budget is 100.\n\nOld plan.\n\nStays.')
    for (const [i, quote] of ['budget is 100', 'Old plan', 'Stays'].entries())
      await mcp.ok('add_comment', { pageId, blockId: list[i]!.id, quote, body: `Comment ${i}` })
    await mcp.ok('edit_page', {
      pageId,
      operations: [
        { op: 'replace_text', blockId: list[0]!.id, find: '100', replace: '250' },
        { op: 'delete', blockId: list[1]!.id, checksum: list[1]!.checksum },
      ],
    })
    const threads = (await mcp.ok('list_comments', { pageId })).split('\n\n')
    expect(threads[0]).toMatch(/"budget is 100"\n.*has changed since.*"The budget is 250\."/)
    expect(threads[1]).toMatch(/"Old plan"\n.*no longer on the page/)
    expect(threads[2]!.split('\n')).toHaveLength(2)
  })
})

describe('replies', () => {
  it('return the thread with what others wrote meanwhile', async () => {
    const { pageId } = await create('Text')
    const threadId = threadIn(await mcp.ok('add_comment', { pageId, body: 'Which colour?' }))
    await readerMcp.ok('reply_comment', { threadId, body: 'Blue, please.' })
    const answer = await mcp.ok('reply_comment', { threadId, body: 'Then green.' })
    expect(answer).toMatch(/Which colour\?[\s\S]*Rita Reader \(agent\).*Blue, please\.[\s\S]*Then green\./)
  })

  it('shows a thread only to people who see its page', async () => {
    const hidden = await app.space({ [owner.id]: 'full' })
    const page = await owner.ok<Page>('POST', '/pages', { spaceId: hidden, parentId: null, title: 'Secret' })
    const thread = await owner.ok('POST', `/pages/${page.id}/threads`, { body: 'Secret' })
    expect((await owner.ok('GET', `/threads/${thread.id}`)).comments).toHaveLength(1)
    const refused = await reader.request('GET', `/threads/${thread.id}`)
    const missing = await reader.request('GET', `/threads/${page.id}`)
    expect([refused.status, refused.body]).toEqual([404, missing.body])
    const reply = await readerMcp.call('reply_comment', { threadId: thread.id, body: 'x' })
    expect(reply.isError).toBe(true)
    expect(reply.text).not.toContain('Secret')
  })
})

describe('versions', () => {
  it('says when versions are saved and what their kinds mean', async () => {
    const { pageId } = await create('Text')
    const none = await mcp.ok('list_versions', { pageId })
    expect(none).toContain('no saved versions yet')
    expect(none).toContain('10 minutes after the last change, every 60 minutes while editing goes on')
    await owner.ok('POST', `/pages/${pageId}/versions`, { name: 'First' })
    const listed = await mcp.ok('list_versions', { pageId })
    expect(listed).toContain('Kinds: named = saved by a person on purpose.')
  })

  it('compares a version with another one and with the page', async () => {
    const { pageId, blocks: list } = await create('Stays.\n\nOld words.\n\nGoes.')
    const save = async (name: string) =>
      (await owner.ok<{ id: string }>('POST', `/pages/${pageId}/versions`, { name })).id
    const first = await save('First')
    await mcp.ok('edit_page', {
      pageId,
      operations: [
        { op: 'replace_text', blockId: list[1]!.id, find: 'Old', replace: 'New' },
        { op: 'delete', blockId: list[2]!.id, checksum: list[2]!.checksum },
        { op: 'append', markdown: 'Added.' },
      ],
    })
    const second = await save('Second')
    for (const compareTo of ['current', second]) {
      const text = await mcp.ok('get_version', { versionId: first, compareTo })
      expect(text).toContain(`Changed block ${list[1]!.id}:\n- Old words.\n+ New words.`)
      expect(text).toContain(`Removed block ${list[2]!.id}:\n- Goes.`)
      expect(text).toMatch(/Added block \S+:\n\+ Added\./)
      expect(text).not.toContain('Stays.')
    }
    expect(await mcp.ok('get_version', { versionId: second, compareTo: 'current' })).toContain('no block was added')
    const other = await create('Other')
    const { id } = await owner.ok<{ id: string }>('POST', `/pages/${other.pageId}/versions`, { name: 'Other' })
    const { text, isError } = await mcp.call('get_version', { versionId: first, compareTo: id })
    expect(isError).toBe(true)
    expect(text).toContain('different pages')
  })
})

describe('notifications', () => {
  it('lists what is new for the person behind the token and marks it as read only when asked', async () => {
    const nina = await app.user('Nina New')
    const access = (who: TestUser[]) =>
      owner.ok('PUT', `/pages/${pageId}/grants`, {
        grants: who.map(({ id }) => ({ subject: { kind: 'user', id }, role: 'full' })),
      })
    const { pageId } = await create('Text')
    await access([owner, nina])
    const body = `Please look, @[Nina New](user:${nina.id})`
    const threadId = threadIn(await mcp.ok('add_comment', { pageId, body }))
    await app.settle()
    const readToken = await mcpClient(app, await nina.token('read'))
    const writeToken = await mcpClient(app, await nina.token('write'))
    try {
      const list = await readToken.ok('list_notifications')
      expect(list).toMatch(/^1 unread:/)
      expect(list).toContain(`[unread] Olivia Owner (agent) mentioned you on Page (${pageId}), thread ${threadId}`)
      expect(list).toContain('Please look')
      expect(await readToken.ok('list_notifications')).toBe(list)
      expect((await readToken.call('mark_notifications_read', { ids: [threadId] })).isError).toBe(true)
      // Nobody reads or marks those of somebody else.
      const id = /^- (\S+)/m.exec(list)![1]!
      expect(await mcp.ok('list_notifications', { includeRead: true })).not.toContain(id)
      const foreign = await mcp.ok('mark_notifications_read', { ids: [id] })
      expect(foreign).toBe('Marked 0 as read. 1 of the ids is no unread notification of yours.')
      expect(await readToken.ok('list_notifications')).toBe(list)

      const some = await writeToken.ok('mark_notifications_read', { ids: [id, threadId] })
      expect(some).toBe('Marked 1 as read. 1 of the ids is no unread notification of yours.')
      expect(await readToken.ok('list_notifications')).toBe('No unread notifications.')
      expect(await readToken.ok('list_notifications', { includeRead: true })).toContain(id)

      // Without access to the page its notifications are gone as well.
      await access([owner])
      expect(await readToken.ok('list_notifications', { includeRead: true })).toBe('No notifications.')
    } finally {
      await readToken.close()
      await writeToken.close()
    }
  })
})
