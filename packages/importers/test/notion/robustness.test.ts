import { describe, expect, test } from 'vitest'
import { inlineText } from '../../src/common/blocks.ts'
import type { MemoryTarget } from '../../src/common/memory-target.ts'
import type { ImportTarget } from '../../src/common/target.ts'
import { cleanDeep, cleanText, hasRefusedCharacters } from '../../src/common/text.ts'
import type { Page, PropertySchema } from '../../src/notion/types.ts'
import { type FakeApi, sid } from './fake-api.ts'
import { newTarget, normalise, run } from './helpers.ts'
import { buildWorkspace, IDS, rt } from './workspace.ts'

const NUL = String.fromCharCode(0)
const HALF = String.fromCharCode(0xd83d)

describe('characters the database refuses', () => {
  test('NUL goes, halves of surrogate pairs become the replacement character, the rest stays', () => {
    expect(cleanText(`a${NUL}b`)).toBe('ab')
    expect(cleanText(`x${HALF}y`)).toBe('x�y')
    expect(cleanText(`${String.fromCharCode(0xdc00)}z`)).toBe('�z')
    expect(cleanText('ok 😀 ok')).toBe('ok 😀 ok')
    expect(cleanText('tab\tline\nend')).toBe('tab\tline\nend')
  })

  test('nested values are cleaned without touching clean ones or binary data', () => {
    const clean = { a: ['x', { b: 'y' }], n: 1, f: null }
    expect(cleanDeep(clean)).toBe(clean)
    const body = new Uint8Array([0, 1, 2])
    const dirty = { title: `T${NUL}`, list: [{ text: `x${HALF}` }], body, [`k${NUL}`]: 1 }
    const out = cleanDeep(dirty)
    expect(out).toEqual({ title: 'T', list: [{ text: 'x�' }], body, k: 1 })
    expect(out.body).toBe(body)
    expect(hasRefusedCharacters(dirty)).toBe(true)
    expect(hasRefusedCharacters(out)).toBe(false)
  })

  test('titles, property names, option names and texts from the source arrive clean', async () => {
    const api = buildWorkspace()
    const guide = api.pages.get(IDS.guide)!
    guide.properties['title'] = { id: 'title', type: 'title', title: rt(`Guide${NUL} with ${HALF}half`) }
    api.content.get(IDS.guide)!.push({
      object: 'block',
      id: sid('block:dirty'),
      type: 'paragraph',
      paragraph: { rich_text: rt(`Pasted${NUL}binary`), color: 'default' },
      has_children: false,
    })
    const tasks = api.dataSources.get(IDS.tasks)!
    renameProperty(api, tasks.properties, 'Status', `Sta${NUL}tus`)
    const status = tasks.properties[`Sta${NUL}tus`] as PropertySchema & { status: { options: { name: string }[] } }
    status.status.options[0]!.name = `Not${NUL} started`
    const target = newTarget()
    const result = await run(api, target)
    expect(result.problems.find((p) => p.kind === 'item_failed')).toBeUndefined()
    const local = target.bySource(IDS.guide)!
    expect(local.title).toBe('Guide with �half')
    expect(local.content.map((b) => inlineText(b.content))).toContain('Pastedbinary')
    const property = target.propertiesOf(target.bySource(IDS.tasks)!.id).find((p) => p.sourceId === status.id)!
    expect(property.name).toBe('Status')
    const options = property.definition.type === 'status' ? property.definition.config.options : []
    expect(options.map((o) => o.name)).toContain('Not started')
  })
})

/** Renames a property in the schema and in every row, as the source does it. */
function renameProperty(api: FakeApi, schema: Record<string, PropertySchema>, from: string, to: string): void {
  const property = schema[from]!
  delete schema[from]
  schema[to] = { ...property, name: to }
  for (const page of api.pages.values()) {
    const value = page.properties[from]
    if (value && page.parent.type === 'data_source_id') {
      delete page.properties[from]
      page.properties[to] = value
    }
  }
}

/** Reading calls and the bookkeeping never fail here; every write fails with the given chance. */
const READS = new Set(['find', 'importedPages', 'readContent', 'findUser', 'report', 'setReporter'])

function flaky(target: MemoryTarget, chance: number, seed: number): { target: ImportTarget; failures: () => number } {
  let state = seed * 0x9e3779b9
  let failures = 0
  // A small fixed generator (mulberry32), so that a failing run can be repeated.
  const random = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
  const proxy = new Proxy(target, {
    get(object, key, receiver) {
      const member: unknown = Reflect.get(object, key, receiver)
      if (typeof member !== 'function') return member
      if (typeof key !== 'string' || READS.has(key)) return member.bind(object)
      return async (...args: unknown[]) => {
        if (random() < chance) {
          failures++
          throw new Error(`${key} failed by chance`)
        }
        return member.apply(object, args)
      }
    },
  })
  return { target: proxy, failures: () => failures }
}

describe('failures of single writes', () => {
  test.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])(
    'never stop the run, are reported, and the next run repairs them (seed %i)',
    async (seed) => {
      const api = buildWorkspace()
      const clean = newTarget()
      await run(api, clean)

      const target = newTarget()
      const broken = flaky(target, 0.08, seed)
      const first = await run(api, target, { target: broken.target, checkpoints: target }).catch((error: Error) => {
        // When every page at the top failed, nothing below could follow: the run ends as failed, and that is right.
        expect(error.message).toMatch(/Nothing could be imported/)
        return null
      })
      expect(broken.failures()).toBeGreaterThan(0)
      if (first) {
        const failed = first.problems.find((p) => p.kind === 'item_failed')
        expect(failed?.count).toBeGreaterThan(0)
        expect(failed!.examples[0]!.text).toMatch(/failed by chance/)
      }

      const second = await run(api, target)
      expect(second.problems.find((p) => p.kind === 'item_failed')).toBeUndefined()
      const third = await run(api, target)
      expect(third.counts).toMatchObject({ pages: 0, rows: 0, databases: 0 })
      const repaired = normalise(target) as Record<string, unknown[]>
      const expected = normalise(clean) as Record<string, unknown[]>
      for (const key of ['properties', 'relations'] as const) expect(repaired[key]).toEqual(expected[key])
      // The order of children and the creation times depend on when a page finally got through.
      const withoutOrder = (pages: unknown[]) =>
        pages
          .map((p): Record<string, unknown> => ({ ...(p as Record<string, unknown>), siblings: null, createdAt: null }))
          .sort((a, b) => String(a['source']).localeCompare(String(b['source'])))
      expect(withoutOrder(repaired['pages']!)).toEqual(withoutOrder(expected['pages']!))
    },
    60_000,
  )

  test('a long series of failures in a row stops the run: then something general is broken', async () => {
    const api = buildWorkspace()
    const target = newTarget()
    const broken = flaky(target, 1, 1)
    await expect(run(api, target, { target: broken.target, checkpoints: target })).rejects.toThrow(
      /failures in a row|Nothing could be imported/,
    )
  })
})

describe('pages in the trash here', () => {
  test('new pages go to the nearest place outside the trash; trashed databases get no rows', async () => {
    const api = buildWorkspace()
    const target = newTarget()
    await run(api, target)
    const handbook = target.bySource(IDS.handbook)!
    const tasks = target.bySource(IDS.tasks)!
    const rowsBefore = target.children(tasks.id).length
    target.trash(handbook.id)

    const fresh = sid('page:new-under-handbook')
    const template = api.pages.get(IDS.secrets)!
    api.pages.set(fresh, {
      ...structuredClone(template),
      id: fresh,
      parent: { type: 'page_id', page_id: IDS.handbook },
      properties: { title: { id: 'title', type: 'title', title: rt('Written later') } },
      last_edited_time: api.tick(),
    } satisfies Page)
    api.content.set(fresh, [])
    api.touch(IDS.handbook)
    const newRow = sid('row:task:late')
    api.pages.set(newRow, {
      ...structuredClone(api.pages.get(sid('row:task:3'))!),
      id: newRow,
      last_edited_time: api.tick(),
    })
    api.content.set(newRow, [])

    const second = await run(api, target)
    expect(second.problems.find((p) => p.kind === 'item_failed')).toBeUndefined()
    const placed = target.bySource(fresh)!
    expect(placed.parentId).toBeNull()
    expect(second.problems.find((p) => p.kind === 'placed_elsewhere')?.count).toBe(1)
    expect(second.problems.find((p) => p.kind === 'deleted_here')?.examples.map((e) => e.pageId)).toContain(handbook.id)
    expect(target.bySource(newRow)).toBeUndefined()
    expect(target.children(tasks.id)).toHaveLength(rowsBefore)
    expect(handbook.deleted).toBe(true)
  })
})
