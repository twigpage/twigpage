import { describe, expect, test } from 'vitest'
import { inlineText } from '../../src/common/blocks.ts'
import type { PropertyValueObject } from '../../src/notion/types.ts'
import { sid } from './fake-api.ts'
import { newTarget, normalise, run } from './helpers.ts'
import { buildWorkspace, IDS, rt } from './workspace.ts'

describe('a repeated import', () => {
  test('changes nothing when nothing changed', async () => {
    const api = buildWorkspace()
    const target = newTarget()
    await run(api, target)
    const before = normalise(target)
    const writes = target.writes
    const pages = target.pages.size
    const second = await run(api, target)
    expect(target.writes).toBe(writes)
    expect(target.pages.size).toBe(pages)
    expect(normalise(target)).toEqual(before)
    expect(second.counts).toMatchObject({ pages: 0, databases: 0, rows: 0, blocks: 0, files: 0, relations: 0 })
    expect(second.problems.find((p) => p.kind === 'changed_on_both_sides')).toBeUndefined()
  })

  test('finds pages again that only the content showed, and reports pages deleted in the source', async () => {
    const api = buildWorkspace()
    const target = newTarget()
    await run(api, target)
    api.content.get(IDS.hidden)!.push({
      object: 'block',
      id: sid('block:late'),
      type: 'paragraph',
      paragraph: { rich_text: rt('Changed later'), color: 'default' },
      has_children: false,
    })
    api.touch(IDS.hidden)
    api.pages.get(IDS.orphan)!.in_trash = true
    const second = await run(api, target)
    expect(target.bySource(IDS.hidden)!.content.map((b) => inlineText(b.content))).toContain('Changed later')
    expect(target.bySource(IDS.orphan)).toBeDefined()
    const deleted = second.problems.find((p) => p.kind === 'deleted_in_source')!
    expect(deleted.examples.map((e) => e.pageId)).toEqual([target.bySource(IDS.orphan)!.id])
  })

  test('takes over changes of the source and keeps changes made here', async () => {
    const api = buildWorkspace()
    const target = newTarget()
    await run(api, target)
    const local = (sourceId: string) => target.bySource(sourceId)!

    // Changed only in the source: updated.
    api.content.get(IDS.guide)!.push({
      object: 'block',
      id: sid('block:new-in-guide'),
      type: 'paragraph',
      paragraph: { rich_text: rt('Added in the source'), color: 'default' },
      has_children: false,
    })
    api.touch(IDS.guide)
    const task5 = api.pages.get(sid('row:task:5'))!
    ;(task5.properties['Estimate'] as PropertyValueObject)['number'] = 42
    api.touch(task5.id)
    // Changed only here: kept, and not reported.
    target.localEdit(local(IDS.secrets).id, (p) => {
      p.title = 'Server notes (cleaned)'
    })
    // Changed on both sides: kept as it is here, and reported.
    target.localEdit(local(IDS.hidden).id, (p) => {
      p.content = [{ type: 'paragraph', content: [{ type: 'text', text: 'Edited here', styles: {} }] }]
    })
    api.touch(IDS.hidden)
    const task6 = target.bySource(sid('row:task:6'))!
    target.localEdit(task6.id, (p) => {
      p.title = 'Task 6, renamed here'
    })
    api.touch(task6.sourceId)
    // New in the source: created, with its relation to an existing row.
    const newTask = sid('row:task:new')
    api.pages.set(newTask, {
      ...structuredClone(api.pages.get(sid('row:task:3'))!),
      id: newTask,
      created_time: api.tick(),
      last_edited_time: api.tick(),
      properties: {
        ...structuredClone(api.pages.get(sid('row:task:3'))!.properties),
        Task: { id: 'title', type: 'title', title: rt('Task added later') },
      },
    })
    api.content.set(newTask, [])
    // The source changes both sides of a two-way relation, so the project counts as edited as well.
    const project3 = api.pages.get(sid('row:project:3'))!
    ;(project3.properties['Tasks']!['relation'] as { id: string }[]).push({ id: newTask })
    api.touch(project3.id)

    const pages = target.pages.size
    const second = await run(api, target)

    expect(target.pages.size).toBe(pages + 1)
    expect(target.bySource(IDS.guide)!.content.map((b) => inlineText(b.content))).toContain('Added in the source')
    const estimate = [...target.properties.values()].find((p) => p.sourceId === 'test')!
    expect(target.bySource(task5.id)!.values[estimate.id]).toBe(42)
    expect(local(IDS.secrets).title).toBe('Server notes (cleaned)')
    expect(inlineText(local(IDS.hidden).content[0]?.content)).toBe('Edited here')
    expect(target.bySource(task6.sourceId)!.title).toBe('Task 6, renamed here')
    const conflicts = second.problems.find((p) => p.kind === 'changed_on_both_sides')!
    expect(conflicts.count).toBe(2)
    expect(conflicts.examples.map((e) => e.pageId).sort()).toEqual([local(IDS.hidden).id, task6.id].sort())
    const added = target.bySource(newTask)!
    expect(added).toMatchObject({ title: 'Task added later', kind: 'row', parentId: local(IDS.tasks).id })
    const project = [...target.properties.values()].find(
      (p) => p.sourceId === 'tpr' && p.databaseId === local(IDS.tasks).id,
    )!
    const projectTasks = [...target.properties.values()].find((p) => p.sourceId === 'ptk')!
    expect(project.id).toBeTruthy()
    expect(target.relations.get(`${target.bySource(sid('row:project:3'))!.id} ${projectTasks.id}`)).toContain(added.id)
    expect(second.counts.pages).toBe(1)
    expect(second.counts.rows).toBe(3)

    // A third run sees the conflict again but changes nothing.
    const writes = target.writes
    const third = await run(api, target)
    expect(target.writes).toBe(writes)
    expect(third.problems.find((p) => p.kind === 'changed_on_both_sides')?.count).toBe(2)
  })
})
