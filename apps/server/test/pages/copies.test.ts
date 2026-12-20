import type { Database, Page, Property, QueryResult, TreeNode } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { download, png, upload } from '../files/support.ts'
import type { TestUser } from '../harness.ts'
import { full, role, type TreeTest, treeTest } from './helpers.ts'

/** Copies must stand on their own: files, block mentions and relation links follow the copy. */
describe('copies of pages with the real services', () => {
  let t: TreeTest
  let reader: TestUser

  const fileOn = async (pageId: string, name = 'photo.png') => {
    const reply = await upload(t.app, t.owner, pageId, { name, type: 'image/png', body: png(4, 4) })
    expect(reply.status).toBe(201)
    return (reply.body as { id: string }).id
  }
  const append = (pageId: string, blocks: unknown[]) =>
    t.owner.ok('POST', `/pages/${pageId}/edits`, { operations: [{ op: 'append', blocks }] })
  const blocksOf = async (pageId: string) => {
    await t.app.ctx.docs.flush()
    return t.app.ctx.docs.blocks(pageId)
  }
  const filePage = async (fileId: string) =>
    (await t.app.ctx.db.selectFrom('files').select('page_id').where('id', '=', fileId).executeTakeFirst())?.page_id
  const children = (parentId: string) => t.owner.ok<TreeNode[]>('GET', `/spaces/${t.spaceId}/tree?parentId=${parentId}`)
  const values = async (databaseId: string, rowId: string, propertyId: string) => {
    const result = await t.owner.ok<QueryResult>('POST', `/databases/${databaseId}/query`, { limit: 500 })
    return result.rows.find((row) => row.id === rowId)?.properties[propertyId]
  }
  // Rows are not part of the tree.
  const rowsOf = (databaseId: string) =>
    t.app.ctx.db
      .selectFrom('pages')
      .select('id')
      .where('database_id', '=', databaseId)
      .where('is_template', '=', false)
      .execute()
  const database = (title: string, parentId: string | null, properties: unknown[] = []) =>
    t.owner.ok<Database>('POST', '/databases', { spaceId: t.spaceId, parentId, title, properties })
  const row = async (databaseId: string, title: string, set: Record<string, unknown> = {}) =>
    (await t.owner.ok<Page>('POST', '/pages', { spaceId: t.spaceId, parentId: databaseId, title, properties: { set } }))
      .id

  beforeAll(async () => {
    t = await treeTest({ real: true })
    reader = await t.app.user('Reader')
  })
  afterAll(() => t.close())

  it('copies files and points block mentions inside the copy to the new blocks', async () => {
    const top = await t.page('Files top')
    const child = await t.page('Files child', top.id)
    const image = await fileOn(top.id)
    const icon = await fileOn(top.id, 'icon.png')
    await t.owner.ok('PATCH', `/pages/${top.id}`, { icon: `tp-file:${icon}`, cover: `tp-file:${image}` })
    await append(child.id, [{ type: 'paragraph', content: [{ type: 'text', text: 'target block', styles: {} }] }])
    const [target] = await blocksOf(child.id)
    await append(top.id, [
      { type: 'image', props: { url: `tp-file:${image}`, name: 'photo.png' } },
      {
        type: 'paragraph',
        content: [{ type: 'pageMention', props: { pageId: child.id, blockId: target!.id } }],
      },
    ])

    const copy = await t.owner.ok<Page>('POST', `/pages/${top.id}/duplicate`, { withChildren: true })
    const [copiedChild] = await children(copy.id)
    const copiedBlocks = JSON.stringify(await blocksOf(copy.id))
    const [copiedTarget] = await blocksOf(copiedChild!.id)
    expect(copiedBlocks).not.toContain(image)
    expect(copiedBlocks).not.toContain(target!.id)
    expect(copiedBlocks).toContain(copiedTarget!.id)

    const copiedImage = /tp-file:([0-9a-f-]{36})/.exec(copiedBlocks)![1]!
    expect(await filePage(copiedImage)).toBe(copy.id)
    const page = await t.owner.ok<Page>('GET', `/pages/${copy.id}`)
    expect(page.icon).toMatch(/^tp-file:/)
    expect(page.icon).not.toContain(icon)
    expect(await filePage(page.icon!.slice('tp-file:'.length))).toBe(copy.id)
    expect(page.cover).toBe(`tp-file:${copiedImage}`)
    expect(await filePage(image)).toBe(top.id)

    // Somebody who sees only the copy can open its files.
    const other = await t.app.space({ [t.owner.id]: 'full', [reader.id]: 'view' }, 'Reader space')
    await t.owner.ok('POST', `/pages/${copy.id}/move`, { spaceId: other, parentId: null })
    expect((await download(t.app, reader, `/files/${copiedImage}/photo.png`)).statusCode).toBe(200)
    expect((await download(t.app, reader, `/files/${image}/photo.png`)).statusCode).toBe(404)
  })

  it('copies files of file properties and the links of copied rows', async () => {
    const holder = await t.page('Holder')
    const other = await database('Elsewhere', null)
    const outside = await row(other.id, 'Outside row')
    const projects = await database('Projects', holder.id)
    let tasks = await database('Tasks', holder.id, [{ name: 'Attachments', type: 'files', config: {} }])
    const project = await t.owner.ok<Property>('POST', `/databases/${tasks.id}/properties`, {
      name: 'Project',
      type: 'relation',
      config: { databaseId: projects.id },
      inverseName: 'Tasks',
    })
    const away = await t.owner.ok<Property>('POST', `/databases/${tasks.id}/properties`, {
      name: 'Elsewhere',
      type: 'relation',
      config: { databaseId: other.id },
    })
    tasks = await t.owner.ok<Database>('GET', `/databases/${tasks.id}`)
    const attachments = tasks.properties.find((p) => p.name === 'Attachments')!.id
    const alpha = await row(projects.id, 'Alpha')
    const task = await row(tasks.id, 'Write', { [project.id]: [alpha], [away.id]: [outside] })
    const file = await fileOn(task)
    await t.owner.ok('PATCH', `/pages/${task}/properties`, { set: { [attachments]: [file] } })

    const copy = await t.owner.ok<Page>('POST', `/pages/${holder.id}/duplicate`, { withChildren: true })
    const copied = await children(copy.id)
    const projectsCopy = copied.find((node) => node.title === 'Projects')!.id
    const tasksCopy = copied.find((node) => node.title === 'Tasks')!.id
    const [alphaCopy] = await rowsOf(projectsCopy)
    const [taskCopy] = await rowsOf(tasksCopy)

    const schema = await t.owner.ok<Database>('GET', `/databases/${tasksCopy}`)
    const relation = schema.properties.find((p) => p.id === project.id)!
    expect(relation.type === 'relation' && relation.config.databaseId).toBe(projectsCopy)
    expect(await values(tasksCopy, taskCopy!.id, project.id)).toEqual([alphaCopy!.id])
    const inverse = project.type === 'relation' ? project.config.inverseId! : ''
    expect(await values(projectsCopy, alphaCopy!.id, inverse)).toEqual([taskCopy!.id])
    expect(await values(tasksCopy, taskCopy!.id, away.id)).toEqual([outside])
    // The originals keep exactly their links.
    expect(await values(projects.id, alpha, inverse)).toEqual([task])

    const [copiedFile] = (await values(tasksCopy, taskCopy!.id, attachments)) as string[]
    expect(copiedFile).not.toBe(file)
    expect(await filePage(copiedFile!)).toBe(taskCopy!.id)

    // A single row copied in its own database: links to other pages stay, on both sides.
    const single = await t.owner.ok<Page>('POST', `/pages/${task}/duplicate`, { withChildren: false })
    expect(await values(tasks.id, single.id, project.id)).toEqual([alpha])
    expect(((await values(projects.id, alpha, inverse)) as string[]).sort()).toEqual([task, single.id].sort())
  })

  it('does the same for pages made from a template', async () => {
    const things = await database('Things', null)
    const self = await t.owner.ok<Property>('POST', `/databases/${things.id}/properties`, {
      name: 'Related',
      type: 'relation',
      config: { databaseId: things.id },
    })
    const anchor = await row(things.id, 'Anchor')
    const template = await t.owner.ok<{ id: string }>('POST', `/databases/${things.id}/templates`, { title: 'Tpl' })
    const image = await fileOn(template.id)
    await append(template.id, [
      { type: 'paragraph', content: [{ type: 'text', text: 'first', styles: {} }] },
      { type: 'image', props: { url: `tp-file:${image}`, name: 'photo.png' } },
    ])
    const [first] = await blocksOf(template.id)
    await append(template.id, [
      { type: 'paragraph', content: [{ type: 'pageMention', props: { pageId: template.id, blockId: first!.id } }] },
    ])
    await t.owner.ok('PATCH', `/pages/${template.id}/properties`, { set: { [self.id]: [anchor] } })

    const made = await t.owner.ok<Page>('POST', '/pages', {
      spaceId: t.spaceId,
      parentId: things.id,
      title: 'From template',
      templateId: template.id,
    })
    const blocks = await blocksOf(made.id)
    const text = JSON.stringify(blocks)
    expect(text).not.toContain(image)
    expect(text).not.toContain(template.id)
    expect(text).toContain(`"blockId":"${blocks[0]!.id}"`)
    expect(text).toContain(made.id)
    const copiedImage = /tp-file:([0-9a-f-]{36})/.exec(text)![1]!
    expect(await filePage(copiedImage)).toBe(made.id)
    expect(await values(things.id, made.id, self.id)).toEqual([anchor])
  })

  it('copies the templates of a database completely, with or without its rows', async () => {
    const things = await database('Equipment', null, [{ name: 'Manual', type: 'files', config: {} }])
    const manual = things.properties.find((p) => p.name === 'Manual')!.id
    const self = await t.owner.ok<Property>('POST', `/databases/${things.id}/properties`, {
      name: 'Part of',
      type: 'relation',
      config: { databaseId: things.id },
    })
    const anchor = await row(things.id, 'Anchor')
    const makeTemplate = (title: string) =>
      t.owner.ok<{ id: string }>('POST', `/databases/${things.id}/templates`, { title })
    const template = await makeTemplate('Device')
    const secret = await makeTemplate('Secret device')
    await t.owner.ok('PATCH', `/databases/${things.id}`, { defaultTemplateId: template.id })
    const image = await fileOn(template.id)
    await append(template.id, [
      { type: 'image', props: { url: `tp-file:${image}`, name: 'photo.png' } },
      { type: 'paragraph', content: [{ type: 'pageMention', props: { pageId: things.id } }] },
    ])
    await t.page('Checklist', template.id)
    await t.owner.ok('PATCH', `/pages/${template.id}/properties`, { set: { [manual]: [image], [self.id]: [anchor] } })

    const templatesOf = async (databaseId: string) =>
      await t.app.ctx.db
        .selectFrom('pages')
        .selectAll()
        .where('database_id', '=', databaseId)
        .where('is_template', '=', true)
        .orderBy('title')
        .execute()

    for (const withChildren of [true, false]) {
      const copy = await t.owner.ok<Page>('POST', `/pages/${things.id}/duplicate`, { withChildren })
      const rows = await rowsOf(copy.id)
      expect(rows).toHaveLength(withChildren ? 1 : 0)
      const [device, other] = await templatesOf(copy.id)
      expect([device!.title, other!.title]).toEqual(['Device', 'Secret device'])
      expect((await t.owner.ok<Database>('GET', `/databases/${copy.id}`)).defaultTemplateId).toBe(device!.id)

      const text = JSON.stringify(await blocksOf(device!.id))
      expect(text).not.toContain(image)
      expect(text).not.toContain(things.id)
      expect(text).toContain(copy.id)
      const copiedImage = /tp-file:([0-9a-f-]{36})/.exec(text)![1]!
      expect(await filePage(copiedImage)).toBe(device!.id)
      expect(device!.properties[manual]).toEqual([copiedImage])
      const below = await t.app.ctx.db.selectFrom('pages').select('title').where('parent_id', '=', device!.id).execute()
      expect(below).toEqual([{ title: 'Checklist' }])

      // A page made from the copied template links to the copied row when there is one.
      const made = await t.owner.ok<Page>('POST', '/pages', {
        spaceId: t.spaceId,
        parentId: copy.id,
        title: 'Printer',
        templateId: device!.id,
      })
      expect(await values(copy.id, made.id, self.id)).toEqual(withChildren ? [rows[0]!.id] : [])
    }

    // Somebody who may not see a template must not get its content through a copy.
    await t.owner.ok('PUT', `/spaces/${t.spaceId}/grants`, { grants: [full(t.owner.id), role(reader.id, 'edit')] })
    await t.owner.ok('PUT', `/pages/${secret.id}/grants`, { grants: [full(t.owner.id)] })
    const theirs = await reader.ok<Page>('POST', `/pages/${things.id}/duplicate`, { withChildren: true })
    expect((await templatesOf(theirs.id)).map((page) => page.title)).toEqual(['Device'])
  })
})
