import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '../harness.ts'
import { connect, createPage, paragraphs, setup, textOf, typeInto, until } from './helpers.ts'

describe('docs basics', () => {
  let app: TestApp
  beforeAll(async () => {
    app = await createTestApp({ listen: true })
  })
  afterAll(() => app.close())

  it('creates, reads and edits live', async () => {
    const { owner, space } = await setup(app)
    const pageId = await createPage(app, space, { blocks: paragraphs('Hello', 'World') })
    const blocks = await app.ctx.docs.blocks(pageId)
    expect(blocks.map((b) => b.id)).toEqual(['p0', 'p1'])
    const json = await owner.ok('GET', `/pages/${pageId}/content?format=json`)
    expect(json.json).toHaveLength(2)
    const client = connect(app, pageId, { user: owner })
    await client.synced
    expect(textOf(client.fragment)).toContain('Hello')
    typeInto(client, 0, 'Say ')
    await until(async () => JSON.stringify(await app.ctx.docs.blocks(pageId)).includes('Say Hello'))
    await app.ctx.docs.flush(pageId)
    const row = await app.ctx.db
      .selectFrom('page_docs')
      .select('revision')
      .where('page_id', '=', pageId)
      .executeTakeFirstOrThrow()
    expect(row.revision).toBeGreaterThan(1)
    client.destroy()
  })
})
