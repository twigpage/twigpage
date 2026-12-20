import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { expect, type SignedIn, SLOWER_BY, test, unique } from '../support/fixtures.ts'
import { barriers, sideways, watchProblems } from '../support/screen-checks.ts'
import { addRow, call, createDatabase, type Db, option, prop } from './databases/support.ts'

/**
 * Opens every screen of the app, light and dark, at the width of a desktop and of a phone. Each one has to show without
 * an uncaught error, a failed request, barriers of level serious or critical, and sideways scrolling on the phone.
 */

const DESKTOP = { width: 1440, height: 900 }
const PHONE = { width: 390, height: 844 }

interface Data {
  space: string
  empty: string
  page: string
  deleted: string
  row: string
  db: Db
  views: Record<string, string>
}

interface Screen {
  name: string
  path: string
  /** What to open on the screen: a menu, a dialog, a panel. */
  open?: (page: Page) => Promise<void>
  /** Answers with an error status that belong to the screen. */
  expected?: RegExp
}

/** Shown in every view, after the title. */
const COLUMNS = ['Status', 'Tags', 'Owner', 'Link', 'Due']

const MARKDOWN = `# First

Some **bold** and *italic* text with a [link](https://example.com) and \`code\`.

- One
- Two

1. First
2. Second

- [x] Done
- [ ] Open

> A quote

| Name | Value |
| ---- | ----- |
| A    | 1     |

\`\`\`typescript
const answer = 42
\`\`\`

---

The end.
`

async function prepare(ada: SignedIn): Promise<Data> {
  const space = await ada.api.createSpace(unique('Screens'))
  const empty = await ada.api.createSpace(unique('Nothing here'))
  const page = await ada.api.createPage(space.id, 'Every kind of text', { markdown: MARKDOWN })
  await ada.api.createPage(space.id, 'Übersicht über alles, was unter einer Seite mit langem Titel liegt', {
    parentId: page.id,
  })
  await ada.api.call('PATCH', `/pages/${page.id}`, { cover: 'gradient:2', icon: '📗' })
  await ada.api.call('POST', `/pages/${page.id}/threads`, { body: 'Could we **add** an example?' })
  await ada.api.call('PUT', `/pages/${page.id}/verification`, {
    ownerId: ada.userId,
    verified: true,
    expiresInDays: 90,
  })
  const deleted = await ada.api.createPage(space.id, 'Thrown away')
  await ada.api.call('DELETE', `/pages/${deleted.id}`)
  const gone = await ada.api.createSpace(unique('Given up'))
  await ada.api.createPage(gone.id, 'Old plan')
  await ada.api.call('DELETE', `/spaces/${gone.id}?confirm=${encodeURIComponent(gone.name)}`)
  const db = await createDatabase(ada, space.id, 'Plan')
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
  for (const [index, title] of ['Search', 'Templates', 'Printing'].entries())
    await addRow(ada, space.id, db, title, {
      Status: option(db, 'Status', 'In progress'),
      Priority: option(db, 'Priority', 'High'),
      Tags: [option(db, 'Tags', 'Frontend'), option(db, 'Tags', 'Docs')],
      Owner: [ada.userId],
      Due: { start: day(index), end: day(index + 4) },
      Estimate: 3,
      Done: index === 0,
      Link: 'https://example.com/plan',
      Notes: 'A short note',
    })
  const shown = ['title', ...COLUMNS.map((name) => prop(db, name).id)]
  const columns = shown.map((field) => ({ field }))
  const views: Record<string, string> = { table: db.views[0]!.id }
  await call(ada, 'PATCH', `/views/${views.table}`, { config: { columns } })
  for (const [type, config] of Object.entries({
    board: { groupBy: prop(db, 'Status').id },
    list: {},
    gallery: { cover: 'page_cover' },
    calendar: { dateField: prop(db, 'Due').id },
    timeline: { dateField: prop(db, 'Due').id },
  })) {
    const view = await call<{ id: string }>(ada, 'POST', `/databases/${db.id}/views`, {
      name: type,
      type,
      config: { columns, ...config },
    })
    views[type] = view.id
  }
  const rows = await call<{ rows: { id: string }[] }>(ada, 'POST', `/databases/${db.id}/query`, { limit: 1 })
  return { space: space.id, empty: empty.id, page: page.id, deleted: deleted.id, row: rows.rows[0]!.id, db, views }
}

const click = (testId: string) => (page: Page) => page.getByTestId(testId).first().click()

/** Opens the editor of a value in the table. */
const edit = (column: string) => async (page: Page) => {
  await page
    .getByTestId('row')
    .first()
    .locator(`[data-col="${COLUMNS.indexOf(column) + 1}"]`)
    .click()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog', { name: column })).toBeVisible()
}

function screens(data: Data): Screen[] {
  const page = `/p/${data.page}`
  const view = (type: string) => `/p/${data.db.id}?view=${data.views[type]}`
  return [
    { name: 'start', path: '/' },
    { name: 'space', path: `/s/${data.space}` },
    { name: 'empty space', path: `/s/${data.empty}` },
    { name: 'page', path: page },
    { name: 'page menu', path: page, open: click('page-more') },
    {
      name: 'share dialog',
      path: page,
      open: (p) => p.getByRole('button', { name: 'Share', exact: true }).click(),
    },
    { name: 'comments', path: page, open: click('open-comments') },
    { name: 'versions', path: page, open: click('open-versions') },
    {
      name: 'search',
      path: page,
      open: async (p) => {
        await p.keyboard.press('ControlOrMeta+k')
        await p.getByTestId('search-input').fill('every')
        await expect(p.getByTestId('search-result').first()).toBeVisible()
      },
    },
    { name: 'verification', path: page, open: click('verification-badge') },
    { name: 'icons', path: page, open: (p) => p.locator('.tp-page-icon').click() },
    { name: 'trash', path: page, open: click('open-trash') },
    { name: 'page in the trash', path: `/p/${data.deleted}` },
    { name: 'notifications', path: page, open: click('open-notifications') },
    { name: 'table', path: view('table') },
    { name: 'board', path: view('board') },
    { name: 'list', path: view('list') },
    { name: 'gallery', path: view('gallery') },
    { name: 'calendar', path: view('calendar') },
    { name: 'timeline', path: view('timeline') },
    { name: 'row', path: `/p/${data.row}` },
    { name: 'row in the side panel', path: view('board'), open: click('card') },
    {
      name: 'column menu',
      path: view('table'),
      open: (p) => p.getByTestId('column-header').nth(1).getByRole('button').first().click(),
    },
    { name: 'choosing a status', path: view('table'), open: edit('Status') },
    { name: 'choosing people', path: view('table'), open: edit('Owner') },
    { name: 'choosing a date', path: view('table'), open: edit('Due') },
    { name: 'filter', path: view('table'), open: click('toolbar-filter') },
    { name: 'shown properties', path: view('table'), open: click('toolbar-properties') },
    {
      name: 'all properties',
      path: view('table'),
      open: async (p) => {
        await p.getByTestId('toolbar-more').click()
        await p.getByTestId('manage-properties').click()
      },
    },
    { name: 'profile', path: '/settings/profile' },
    { name: 'appearance and language', path: '/settings/preferences' },
    { name: 'notification settings', path: '/settings/notifications' },
    { name: 'access tokens', path: '/settings/tokens' },
    { name: 'new access token', path: '/settings/tokens', open: click('new-token') },
    { name: 'users', path: '/admin/users' },
    { name: 'groups', path: '/admin/groups' },
    { name: 'new group', path: '/admin/groups', open: click('new-group') },
    { name: 'service accounts', path: '/admin/service-accounts' },
    { name: 'spaces', path: '/admin/spaces' },
    { name: 'new space', path: '/admin/spaces?new=1' },
    {
      name: 'deleting a space permanently',
      path: '/admin/spaces',
      open: (p) =>
        p
          .getByRole('button', { name: /^Delete permanently: Given up/ })
          .first()
          .click(),
    },
    { name: 'webhooks', path: '/admin/webhooks' },
    {
      name: 'new webhook',
      path: '/admin/webhooks',
      open: (p) => p.getByRole('button', { name: 'New webhook' }).click(),
    },
    { name: 'publishing', path: '/admin/publishing' },
    { name: 'new website', path: '/admin/publishing', open: click('new-site') },
    { name: 'imports', path: '/admin/imports' },
    { name: 'audit log', path: '/admin/audit' },
    { name: 'page not found', path: '/p/01a280af-0000-7000-8000-000000000000', expected: /^404 \/api\/v1\/pages\// },
  ]
}

/** Waits until the screen stands still: nothing is loading, and what opens has opened. */
async function settled(page: Page) {
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0)
  await page.evaluate(async () => {
    await document.fonts.ready
    const ending = () => document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
    await Promise.allSettled(ending().map((a) => a.finished))
  })
}

/** With a folder in `E2E_PICTURES`, every screen is saved there as a picture, for a look at all of them. */
const PICTURES = process.env.E2E_PICTURES

for (const scheme of ['light', 'dark'] as const) {
  test(`every screen works, ${scheme}`, async ({ as, browser, baseURL }) => {
    test.setTimeout(1_200_000 * SLOWER_BY)
    const ada = await as('Ada Admin')
    const { page } = ada
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' })
    const data = await prepare(ada)
    const problems = watchProblems(page)
    const found: Record<string, string[]> = {}
    const check = async (name: string, expected?: RegExp) => {
      if (PICTURES) await page.screenshot({ path: join(PICTURES, `${name}, ${scheme}.png`) })
      const list = [...problems(expected), ...(await barriers(page))]
      if (list.length) found[name] = list
    }

    for (const screen of screens(data)) {
      await page.setViewportSize(DESKTOP)
      await page.goto(screen.path)
      await settled(page)
      await screen.open?.(page)
      await settled(page)
      await check(screen.name, screen.expected)
      await page.setViewportSize(PHONE)
      await settled(page)
      await check(`${screen.name}, phone`, screen.expected)
      const pushed = await sideways(page)
      if (pushed > 0) found[`${screen.name}, phone, sideways`] = [`${pushed} px`]
    }

    // Without an account.
    const context = await browser.newContext({
      baseURL: baseURL!,
      colorScheme: scheme,
      locale: 'de-DE',
      viewport: PHONE,
    })
    const signIn = await context.newPage()
    const signInProblems = watchProblems(signIn)
    await signIn.goto('/sign-in?error=login_expired')
    await expect(signIn.getByText('Die Anmeldung hat zu lange gedauert')).toBeVisible()
    await settled(signIn)
    const list = [...signInProblems(/^401 \/api\/v1\/me$/), ...(await barriers(signIn))]
    if (list.length || (await sideways(signIn)) > 0) found['sign in'] = list
    await context.close()

    expect(found).toEqual({})
  })
}
