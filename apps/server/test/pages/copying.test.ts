import type { Database, Page, Property, TreeNode } from '@twigpage/schema/api'
import { sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { png, upload } from '../files/support.ts'
import { type TreeTest, treeTest } from './helpers.ts'

/** A copy is prepared before it takes the lock of the tree. Others work meanwhile, also on the pages being copied. */
describe('copying while others work', () => {
  let t: TreeTest
  beforeAll(async () => {
    t = await treeTest({ real: true })
  })
  afterAll(() => t.close())

  /** Runs `meanwhile` each time a copy has read its originals and builds the new documents. */
  async function duringCopy<T>(meanwhile: (time: number) => Promise<unknown>, copy: () => Promise<T>): Promise<T> {
    const { docs } = t.app.ctx
    const prepare = docs.prepare.bind(docs)
    let times = 0
    docs.prepare = async (contents) => {
      await meanwhile(++times)
      return prepare(contents)
    }
    try {
      return await copy()
    } finally {
      docs.prepare = prepare
    }
  }
  const duplicate = (pageId: string) =>
    t.owner.request<Page>('POST', `/pages/${pageId}/duplicate`, { withChildren: true })
  const append = (pageId: string, text: string) =>
    t.owner.ok('POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'append', blocks: [{ type: 'paragraph', content: text }] }],
    })
  const textOf = async (pageId: string) => JSON.stringify(await t.app.ctx.docs.blocks(pageId))
  const children = (parentId: string) => t.owner.ok<TreeNode[]>('GET', `/spaces/${t.spaceId}/tree?parentId=${parentId}`)

  it('lets others create pages while it reads and builds', async () => {
    const top = await t.page('Read slowly', null, { markdown: 'Some text' })
    const { status } = await duringCopy(
      () => t.page('Meanwhile'),
      () => duplicate(top.id),
    )
    expect(status).toBe(200)
  })

  it('needs as many statements under the lock for 60 pages as for 10', async () => {
    const tree = async (count: number) => {
      const top = await t.page(`Tree of ${count}`, null, { markdown: 'Top' })
      for (let i = 1; i < count; i++) await t.page(`Page ${i}`, top.id, { markdown: `Text ${i} [[link]]` })
      return top.id
    }
    const statements = async (pageId: string) => {
      const query = vi.spyOn(pg.Client.prototype, 'query')
      try {
        expect((await duplicate(pageId)).status).toBe(200)
        const textAt = (i: number) => {
          const [first] = query.mock.calls[i] as unknown as [string | { text?: string }]
          return typeof first === 'string' ? first : (first?.text ?? '')
        }
        const locked = query.mock.calls.findIndex((_, i) => textAt(i).includes('pg_advisory_xact_lock(7318240002)'))
        const connection = query.mock.contexts[locked]
        const texts = query.mock.contexts.flatMap((context, i) =>
          i > locked && context === connection ? [textAt(i)] : [],
        )
        return texts.slice(0, texts.indexOf('commit') + 1)
      } finally {
        query.mockRestore()
      }
    }
    const [small, large] = [await statements(await tree(10)), await statements(await tree(60))]
    expect(small.at(-1)).toBe('commit')
    expect(large).toHaveLength(small.length)
  })

  it('copies what is there when it begins to write, not what it had read', async () => {
    const top = await t.page('Changing', null, { markdown: 'Old text' })
    const child = await t.page('Child', top.id)
    const { body: copy } = await duringCopy(
      async (time) => {
        if (time === 1) {
          await append(top.id, 'written meanwhile')
          await t.app.ctx.docs.flush()
        }
        if (time === 2) await t.page('Second child', top.id)
        if (time === 3) await t.owner.ok('PATCH', `/pages/${child.id}`, { icon: '🌿' })
      },
      () => duplicate(top.id),
    )
    expect(await textOf(copy.id)).toContain('written meanwhile')
    const copied = await children(copy.id)
    expect(copied.map((node) => [node.title, node.icon])).toEqual([
      ['Child', '🌿'],
      ['Second child', null],
    ])
  })

  it('copies a page on which somebody types without a pause', async () => {
    const top = await t.page('Busy', null, { markdown: 'Start' })
    const { status, body } = await duringCopy(
      async (time) => {
        await append(top.id, `word ${time}`)
        await t.app.ctx.docs.flush()
      },
      () => duplicate(top.id),
    )
    expect(status).toBe(200)
    expect(await textOf(body.id)).toContain('word 1')
  })

  it('gives up with a clear answer when the pages never stay the same, and leaves nothing behind', async () => {
    const top = await t.page('Restless')
    const reply = await upload(t.app, t.owner, top.id, { name: 'p.png', type: 'image/png', body: png(3, 3) })
    const ref = `tp-file:${(reply.body as { id: string }).id}`
    await t.owner.ok('PATCH', `/pages/${top.id}`, { icon: ref })
    const objects = (t.app.ctx.storage as unknown as { objects: Map<string, Buffer> }).objects
    const before = [...objects.keys()]
    const result = await duringCopy(
      (time) => t.page(`New ${time}`, top.id),
      () => duplicate(top.id),
    )
    expect(result.status).toBe(409)
    expect(result.body).toMatchObject({ error: { code: 'conflict', message: expect.stringContaining('try again') } })
    expect([...objects.keys()]).toEqual(before)
    expect(await t.level(t.owner)).not.toContain('Restless (copy)')
  })

  describe('of a database', () => {
    const table = async (title: string) => {
      const db = await t.owner.ok<Database>('POST', '/databases', {
        spaceId: t.spaceId,
        parentId: null,
        title,
        properties: [{ name: 'Count', type: 'text', config: {} }],
      })
      const prop = db.properties.find((p) => p.name === 'Count')!.id
      for (let i = 0; i < 3; i++)
        await t.owner.ok('POST', '/pages', {
          spaceId: t.spaceId,
          parentId: db.id,
          title: `Row ${i}`,
          properties: { set: { [prop]: String(i) } },
        })
      return { id: db.id, prop }
    }
    const convert = (databaseId: string, prop: string, type: 'number' | 'text') =>
      t.owner.ok<Property>('PATCH', `/databases/${databaseId}/properties/${prop}`, {
        definition: { type, config: {} },
      })
    const copied = async (databaseId: string) => {
      const { rows } = await sql<{ type: string; value: unknown }>`
        select pr.type, p.properties -> pr.id as value from properties pr join pages p on p.database_id = pr.database_id
        where pr.database_id = ${databaseId}::uuid and pr.name = 'Count' order by p.position`.execute(t.app.ctx.db)
      return rows
    }

    it('gives the copy values of the type its property has when the property is converted at that moment', async () => {
      const db = await table('Converted')
      const { status, body } = await duringCopy(
        async (time) => {
          if (time === 1) await convert(db.id, db.prop, 'number')
        },
        () => duplicate(db.id),
      )
      expect(status).toBe(200)
      expect(await copied(body.id)).toEqual([0, 1, 2].map((value) => ({ type: 'number', value })))
    })

    it('does so for any moment', async () => {
      const db = await table('Back and forth')
      for (let round = 0; round < 10; round++) {
        const type = round % 2 === 0 ? 'number' : 'text'
        const [{ status, body }] = await Promise.all([
          duplicate(db.id),
          new Promise((resolve) => setTimeout(resolve, round * 8)).then(() => convert(db.id, db.prop, type)),
        ])
        expect(status).toBe(200)
        const rows = await copied(body.id)
        expect(rows).toHaveLength(3)
        for (const row of rows) expect(typeof row.value).toBe(row.type === 'number' ? 'number' : 'string')
      }
    })
  })
})
