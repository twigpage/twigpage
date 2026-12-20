import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createExample } from '../../src/dev/example.ts'
import { createTestApp, type TestApp } from '../harness.ts'

/** The example workspace is what people see first when they try Twigpage, and it uses much of the API. */
describe('example workspace', () => {
  let app: TestApp
  beforeAll(async () => {
    app = await createTestApp({ config: { ADMIN_GROUPS: 'twigpage-admins' } })
  })
  afterAll(() => app.close())

  it('can be created and contains linked databases with every kind of view', async () => {
    await createExample(app)
    const { db } = app.ctx
    const pages = await db.selectFrom('pages').select(['id', 'title', 'kind', 'database_id', 'is_template']).execute()
    const id = (title: string) => pages.find((page) => page.title === title)!.id
    for (const title of ['Welcome', 'Block showcase', 'This week', 'Tasks', 'Project list', 'Bug report'])
      expect(pages.map((page) => page.title)).toContain(title)
    expect(pages.filter((page) => page.database_id === id('Tasks') && !page.is_template)).toHaveLength(8)
    const views = await db.selectFrom('views').select('type').execute()
    expect(new Set(views.map((view) => view.type))).toEqual(
      new Set(['table', 'board', 'list', 'gallery', 'calendar', 'timeline']),
    )
    expect((await db.selectFrom('relations').select('from_page').execute()).length).toBeGreaterThanOrEqual(10)
    // A second run changes nothing.
    await createExample(app)
    expect(await db.selectFrom('pages').select('id').execute()).toHaveLength(pages.length)
  })
})
