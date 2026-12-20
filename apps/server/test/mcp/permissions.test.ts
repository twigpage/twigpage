import type { Database } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { buildWorld, describePermissionCases, type Subject, type Who } from '../permissions/cases.ts'
import { ids, type McpTestClient, mcpClient } from './client.ts'

/** The shared permission table, asked through MCP tools with a token of every person. */
let app: TestApp
const clients = new Map<Who, McpTestClient | null>()

async function clientFor(subject: Subject): Promise<McpTestClient | null> {
  if (!clients.has(subject.who)) {
    const token = await subject.user.token(subject.who === 'readToken' ? 'read' : 'write')
    // A disabled account cannot even connect.
    clients.set(subject.who, await mcpClient(app, token).catch(() => null))
  }
  return clients.get(subject.who)!
}

describePermissionCases(
  'MCP',
  {
    async canRead(subject, pageId) {
      const client = await clientFor(subject)
      if (!client) return false
      const { text, isError } = await client.call('get_page', { pageId })
      // Pages in the trash can be looked up for restoring, but not read.
      return !isError && !text.includes('is in the trash')
    },
    async canEdit(subject, pageId) {
      const client = await clientFor(subject)
      if (!client) return false
      const read = await client.call('get_page', { pageId })
      const title = /^# (.*)$/m.exec(read.text)?.[1]
      const { isError } = await client.call('update_page', { pageId, title: title ?? 'Unchanged' })
      return !isError
    },
    async listVisible(subject, world) {
      const client = await clientFor(subject)
      if (!client) return []
      return ids((await client.call('search', { query: world.marker, limit: 50 })).text)
    },
  },
  async () => {
    app = await createTestApp({ listen: true })
    return buildWorld(app)
  },
  {
    async close() {
      for (const client of clients.values()) await client?.close()
      await app?.close()
    },
  },
)

/** Tools that take several objects at once: one that the person may not see or change stops the whole call. */
describe('MCP tools for several rows and versions', () => {
  const MISSING = '01900000-0000-7000-8000-000000000000'
  let world: TestApp
  let owner: TestUser
  let database: Database
  let points: string
  const rows: Record<'open' | 'locked' | 'hidden', string> = { open: '', locked: '', hidden: '' }
  let editor: McpTestClient
  let readOnly: McpTestClient

  beforeAll(async () => {
    world = await createTestApp({ listen: true })
    owner = await world.user('Owner')
    const other = await world.user('Editor')
    const spaceId = await world.space({ [owner.id]: 'full', [other.id]: 'edit' })
    database = await owner.ok<Database>('POST', '/databases', {
      spaceId,
      parentId: null,
      title: 'Rows',
      properties: [{ name: 'Points', type: 'number', config: {} }],
    })
    points = database.properties[0]!.id
    const grant = (user: TestUser, role: string) => ({ subject: { kind: 'user', id: user.id }, role })
    for (const key of ['open', 'locked', 'hidden'] as const)
      rows[key] = (await owner.ok('POST', '/pages', { spaceId, parentId: database.id, title: `Row ${key}` })).id
    await owner.ok('PUT', `/pages/${rows.locked}/grants`, { grants: [grant(owner, 'full'), grant(other, 'view')] })
    await owner.ok('PUT', `/pages/${rows.hidden}/grants`, { grants: [grant(owner, 'full')] })
    editor = await mcpClient(world, await other.token('write'))
    readOnly = await mcpClient(world, await other.token('read'))
  }, 60_000)
  afterAll(async () => {
    for (const client of [editor, readOnly]) await client?.close()
    await world?.close()
  })

  const change = (client: McpTestClient, ids: string[]) =>
    client.call('update_properties', { rows: ids.map((pageId) => ({ pageId, set: { Points: 5 } })) })
  const pointsOf = async (pageId: string) => (await owner.ok('GET', `/pages/${pageId}`)).properties[points] ?? null

  it('changes no row if one of them may not be changed, and does not tell that a hidden one exists', async () => {
    const locked = await change(editor, [rows.open, rows.locked])
    expect(locked.isError).toBe(true)
    expect(locked.text).toContain(`Nothing was changed. ${rows.locked}: You do not have access`)
    // First and later rows take different ways; both must say the same for a hidden row as for none.
    for (const order of [(id: string) => [rows.open, id], (id: string) => [id, rows.open]]) {
      const hidden = await change(editor, order(rows.hidden))
      const missing = await change(editor, order(MISSING))
      expect(hidden.isError).toBe(true)
      expect(hidden.text.replaceAll(rows.hidden, MISSING)).toBe(missing.text)
    }
    expect((await change(readOnly, [rows.open])).isError).toBe(true)
    expect(await pointsOf(rows.open)).toBeNull()
    expect((await change(editor, [rows.open])).isError).toBe(false)
    expect(await pointsOf(rows.open)).toBe(5)
  })

  it('compares only versions the person may see', async () => {
    const save = async (pageId: string) => (await owner.ok('POST', `/pages/${pageId}/versions`, { name: 'x' })).id
    const [seen, hidden] = [await save(rows.open), await save(rows.hidden)]
    const compare = (versionId: string, compareTo: string) => readOnly.call('get_version', { versionId, compareTo })
    expect((await compare(seen, 'current')).isError).toBe(false)
    const missing = (await compare(seen, MISSING)).text
    expect((await compare(seen, hidden)).text).toBe(missing)
    expect((await compare(hidden, 'current')).text).toBe(missing)
  })

  it('does not count hidden rows or find them by title', async () => {
    expect(await readOnly.ok('list_pages', { pageId: database.id })).toContain('with 2 rows')
    const found = await readOnly.ok('query_database', {
      databaseId: database.id,
      where: [{ field: 'title', operator: 'contains', value: 'Row' }],
    })
    expect(found).toMatch(/^2 rows match/)
  })
})
