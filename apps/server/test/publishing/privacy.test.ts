import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Database, PagePublishing, PublishRun } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TestUser } from '../harness.ts'
import { findWord, type PublishTest, paragraph, publishTest, readTree, searchable } from './support.ts'

/**
 * Nothing that must stay inside the wiki reaches the site: restricted pages and their titles, comments, editors,
 * internal properties and people in them. Each comes with a marker word that the test looks for in every output file,
 * the search index and sitemap included.
 */
const HIDDEN = {
  restrictedTitle: 'Walrustitle',
  restrictedBody: 'Walrusbody',
  restrictedChild: 'Narwhalchild',
  outsideTitle: 'Ospreyoutside',
  comment: 'Zebracomment',
  editor: 'Quokkaeditor',
  internalValue: 'Pelicannote',
  internalPerson: 'Ibisinternal',
  restrictedRow: 'Lynxrow',
  rootOwnGrants: 'Badgerabove',
  templateTitle: 'Templatemoth',
}

describe('what a site leaves out', () => {
  let t: PublishTest
  let editor: TestUser
  let visiblePerson: TestUser
  let internalPerson: TestUser
  let siteId: string
  let rootId: string
  let restrictedId: string
  let files: Map<string, string>

  beforeAll(async () => {
    t = await publishTest()
    editor = await t.app.user(HIDDEN.editor)
    visiblePerson = await t.app.user('Heron Visible')
    internalPerson = await t.app.user(HIDDEN.internalPerson)
    await t.app.ctx.db
      .insertInto('grants')
      .values({ target_id: t.spaceId, subject_kind: 'user', subject_id: editor.id, role: 'edit' })
      .execute()

    const outside = await t.page(HIDDEN.outsideTitle, null, [paragraph('Not on the site.')])
    const root = await t.page('Handbook', null, [paragraph('Start here.')])
    rootId = root.id
    const restricted = await t.page(HIDDEN.restrictedTitle, rootId, [paragraph(HIDDEN.restrictedBody)])
    restrictedId = restricted.id
    await t.page(HIDDEN.restrictedChild, restrictedId, [paragraph('Below the restricted page.')])
    await t.admin.ok('PUT', `/pages/${restrictedId}/grants`, {
      grants: [{ subject: { kind: 'user', id: t.admin.id }, role: 'full' }],
    })

    const mentions = await t.page('Links', rootId, [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'See ', styles: {} },
          { type: 'pageMention', props: { pageId: restrictedId, blockId: '' } },
          { type: 'text', text: ' and ', styles: {} },
          { type: 'pageMention', props: { pageId: outside.id, blockId: '' } },
          { type: 'text', text: ' and ', styles: {} },
          { type: 'link', href: `page:${restrictedId}`, content: [{ type: 'text', text: 'this link', styles: {} }] },
          { type: 'text', text: ', asked by ', styles: {} },
          { type: 'userMention', props: { userId: visiblePerson.id } },
        ],
      },
    ])
    // An editor changes the page: the name must not appear as "last edited by".
    await editor.ok('POST', `/pages/${mentions.id}/edits`, {
      operations: [{ op: 'append', blocks: [paragraph('Edited by somebody.')] }],
    })
    await t.admin.ok('POST', `/pages/${mentions.id}/threads`, { body: `A remark: ${HIDDEN.comment}` })

    const db = await t.admin.ok<Database>('POST', '/databases', {
      spaceId: t.spaceId,
      parentId: rootId,
      title: 'Tasks',
      properties: [
        { type: 'text', name: 'Summary', config: {} },
        { type: 'text', name: 'Internal note', config: {}, internal: true },
        { type: 'person', name: 'Owner', config: {} },
        { type: 'person', name: 'Reviewer', config: {}, internal: true },
        { type: 'created_by', name: 'Created by', config: {} },
      ],
    })
    const prop = (name: string) => db.properties.find((p) => p.name === name)!.id
    const row = async (title: string, set: Record<string, unknown>) =>
      (
        await t.admin.ok<{ id: string }>('POST', '/pages', {
          spaceId: t.spaceId,
          parentId: db.id,
          title,
          properties: { set },
        })
      ).id
    await row('First task', {
      [prop('Summary')]: 'Public summary',
      [prop('Internal note')]: HIDDEN.internalValue,
      [prop('Owner')]: [visiblePerson.id],
      [prop('Reviewer')]: [internalPerson.id],
    })
    const hiddenRow = await row(HIDDEN.restrictedRow, { [prop('Summary')]: 'Secret row' })
    await t.admin.ok('PUT', `/pages/${hiddenRow}/grants`, {
      grants: [{ subject: { kind: 'user', id: t.admin.id }, role: 'full' }],
    })
    // A view for "me" shows nobody's rows on a site: the reader is nobody.
    const mine = await t.admin.ok<{ id: string }>('POST', `/databases/${db.id}/views`, {
      name: 'Mine',
      type: 'table',
      config: { filter: { kind: 'condition', field: prop('Owner'), operator: 'any_of', value: ['me'] } },
    })
    // Asks for every column: the internal ones and the editors are left out all the same.
    const all = await t.admin.ok<{ id: string }>('POST', `/databases/${db.id}/views`, {
      name: 'All tasks',
      type: 'table',
      config: {
        columns: ['title', 'Summary', 'Internal note', 'Owner', 'Reviewer', 'Created by'].map((name) => ({
          field: name === 'title' ? 'title' : prop(name),
        })),
      },
    })
    await t.page('Overview', rootId, [
      { type: 'databaseView', props: { databaseId: db.id, viewId: all.id } },
      { type: 'databaseView', props: { databaseId: db.id, viewId: mine.id } },
      paragraph('Overview text.'),
    ])
    await t.app.ctx.db
      .updateTable('pages')
      .set({ is_template: true })
      .where('id', '=', (await t.page(HIDDEN.templateTitle, rootId)).id)
      .execute()

    siteId = (await t.site(rootId)).id
    await t.publish()
    files = await searchable(await readTree(join(t.folder, 'site')))
  })
  afterAll(() => t.close())

  it('publishes the rest', async () => {
    const run = (await t.runs(siteId))[0]!
    expect(run.status).toBe('succeeded')
    expect(findWord(files, 'Public summary').length).toBeGreaterThan(0)
    expect(findWord(files, 'Heron Visible').length).toBeGreaterThan(0)
    expect(findWord(files, 'Start here.').length).toBeGreaterThan(0)
  })

  it('leaves out every hidden word, everywhere', () => {
    for (const [what, word] of Object.entries(HIDDEN)) expect(findWord(files, word), what).toEqual([])
  })

  it('turns mentions of unpublished pages into neutral text and links into plain text', async () => {
    const html = await readFile(join(t.folder, 'site', 'links.html'), 'utf8')
    expect(html).toContain('See a page that is not published and a page that is not published')
    expect(html).toContain('this link')
    expect(html).not.toContain(restrictedId)
  })

  it('shows a filter for "me" as a view without rows', async () => {
    const html = await readFile(join(t.folder, 'site', 'overview.html'), 'utf8')
    expect(html).toContain('Overview text.')
    expect(html).toMatch(/<caption[^>]*>Mine<\/caption><thead>.*?<\/thead><tbody><tr><td colspan="3">No entries/s)
    expect(html).toMatch(/<caption[^>]*>All tasks<\/caption>.*First task.*Public summary.*Heron Visible/s)
    expect(html).not.toContain('Secret row')
  })

  it('tells why a restricted page is not published, and warns without its title', async () => {
    const info = await t.admin.ok<PagePublishing>('GET', `/pages/${restrictedId}/publishing`)
    expect(info.sites[0]).toMatchObject({ url: null })
    expect(info.sites[0]!.reason).toMatch(/own permissions/)
    const run: PublishRun = (await t.runs(siteId))[0]!
    expect(run.warnings.join(' ')).toMatch(/own permissions/)
    expect(run.warnings.join(' ')).not.toContain(HIDDEN.restrictedTitle)
  })

  it('takes a page out when it gets own permissions and back when it inherits again', async () => {
    const page = await t.page('Moving rights', rootId, [paragraph('Rights change.')])
    await t.publish()
    expect(findWord(await readTree(join(t.folder, 'site')), 'Rights change.').length).toBeGreaterThan(0)
    await t.admin.ok('PUT', `/pages/${page.id}/grants`, {
      grants: [{ subject: { kind: 'user', id: t.admin.id }, role: 'full' }],
    })
    await t.publish()
    expect(findWord(await searchable(await readTree(join(t.folder, 'site'))), 'Moving rights')).toEqual([])
    await t.admin.ok('DELETE', `/pages/${page.id}/grants`)
    await t.publish()
    expect(findWord(await readTree(join(t.folder, 'site')), 'Rights change.').length).toBeGreaterThan(0)
  })

  it('publishes a start page with own grants, but nothing above or beside it', async () => {
    const above = await t.page(HIDDEN.rootOwnGrants, null, [paragraph('Above.')])
    const inner = await t.page('Inner root', above.id, [paragraph('Inner content.')])
    await t.page('Inner child', inner.id, [paragraph('Child content.')])
    await t.admin.ok('PUT', `/pages/${inner.id}/grants`, {
      grants: [{ subject: { kind: 'user', id: t.admin.id }, role: 'full' }],
    })
    const site = await t.site(inner.id, { name: 'Inner', target: { kind: 'folder', path: 'inner' } })
    await t.publish()
    expect((await t.runs(site.id))[0]!.status).toBe('succeeded')
    const inner2 = await searchable(await readTree(join(t.folder, 'inner')))
    expect(findWord(inner2, 'Child content.').length).toBeGreaterThan(0)
    expect(findWord(inner2, HIDDEN.rootOwnGrants)).toEqual([])
  })
})
