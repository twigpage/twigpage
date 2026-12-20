import type { Locator, Page, TestInfo } from '@playwright/test'
import { expect, type SignedIn, test, unique } from '../support/fixtures.ts'
import { sideways } from '../support/screen-checks.ts'
import { addRow, createDatabase, option } from './databases/support.ts'

/**
 * The main tasks of a person, from signing in to sharing: in English and German, with a mouse on a desktop and with a
 * finger on a phone (see the projects in `playwright.config.ts`). Everything is found by its role and its visible text,
 * written out here and not read from the translations: a text that is missing or still English has to fail.
 */

const TEXT = {
  en: {
    welcome: /^Welcome to /,
    signOut: 'Sign out',
    account: 'Account',
    openMenu: 'Open menu',
    pagesOf: (space: string) => `Pages of ${space}`,
    newPage: 'New page',
    pageTitle: 'Page title',
    document: 'Page content',
    bold: 'Bold',
    saved: 'Saved',
    search: 'Search',
    comments: 'Comments',
    commentPage: 'Comment on this page…',
    comment: 'Comment',
    resolve: 'Resolve',
    versions: 'Version history',
    closeVersions: 'Close version history',
    open: 'Open',
    close: 'Close',
    share: 'Share',
    ownPermissions: 'Set own permissions',
    addPeople: 'Add people or groups',
    save: 'Save',
    sharedWith: 'Permissions saved',
  },
  de: {
    welcome: /^Willkommen bei /,
    signOut: 'Abmelden',
    account: 'Konto',
    openMenu: 'Menü öffnen',
    pagesOf: (space: string) => `Seiten von ${space}`,
    newPage: 'Neue Seite',
    pageTitle: 'Seitentitel',
    document: 'Seiteninhalt',
    bold: 'Fett',
    saved: 'Gespeichert',
    search: 'Suche',
    comments: 'Kommentare',
    commentPage: 'Diese Seite kommentieren …',
    comment: 'Kommentieren',
    resolve: 'Erledigt',
    versions: 'Versionsverlauf',
    closeVersions: 'Versionsverlauf schließen',
    open: 'Öffnen',
    close: 'Schließen',
    share: 'Teilen',
    ownPermissions: 'Eigene Berechtigungen festlegen',
    addPeople: 'Personen oder Gruppen hinzufügen',
    save: 'Speichern',
    sharedWith: 'Berechtigungen gespeichert',
  },
} as const

// A missing element should say so before the whole test has run out of time.
test.use({ actionTimeout: 15_000 })

interface Way {
  text: (typeof TEXT)[keyof typeof TEXT]
  phone: boolean
  /** A click, or a touch on the phone. */
  press(target: Locator): Promise<void>
  /** Shows the sidebar, which a phone keeps behind a button. */
  openSidebar(page: Page): Promise<void>
}

/** How the person of this project does things. */
function wayOf(testInfo: TestInfo): Way {
  const { locale, hasTouch } = testInfo.project.use
  const text = TEXT[locale?.startsWith('de') ? 'de' : 'en']
  const phone = Boolean(hasTouch)
  const press = (target: Locator) => (phone ? target.tap() : target.click())
  return {
    text,
    phone,
    press,
    async openSidebar(page) {
      if (phone) await press(page.getByRole('button', { name: text.openMenu, exact: true }))
    },
  }
}

/** A space in which Ben may do everything, and Ben himself. Ada prepares it, so that Ben's sidebar stays short. */
async function prepared(as: (person: 'Ada Admin' | 'Ben Editor') => Promise<SignedIn>, name: string) {
  const ben = await as('Ben Editor')
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique(name), [{ subject: { kind: 'user', id: ben.userId }, role: 'full' }])
  return { ben, ada, space }
}

const title = (page: Page, way: Way) => page.getByRole('textbox', { name: way.text.pageTitle, exact: true })
const document_ = (page: Page, way: Way) => page.getByRole('textbox', { name: way.text.document, exact: true })
/** On a phone only the sign is drawn, with the word for screen readers. */
const saved = (page: Page, way: Way) => expect(page.getByTestId('save-state')).toHaveText(way.text.saved)

/** Nothing sticks out to the side, which on a phone makes the whole page slide. */
const fits = async (page: Page) => expect(await sideways(page)).toBe(0)

test('signs in and out', async ({ page }, testInfo) => {
  const way = wayOf(testInfo)
  await page.goto('/')
  await expect(page.getByRole('heading', { name: way.text.welcome })).toBeVisible()
  await fits(page)
  // The button carries the words of the operator, and the sign-in provider of the tests speaks only English.
  await way.press(page.getByRole('link', { name: 'Sign in with the test provider' }))
  await way.press(page.getByRole('button', { name: /Cleo Reader/ }))
  if (way.phone) await expect(page.getByRole('button', { name: way.text.openMenu })).toBeVisible()
  await way.openSidebar(page)
  await way.press(page.getByRole('button', { name: way.text.account }))
  await way.press(page.getByRole('menuitem', { name: way.text.signOut, exact: true }))
  // The provider asks whether its own session should end as well, and comes back.
  await way.press(page.getByRole('button', { name: 'Yes, sign me out' }))
  await expect(page.getByRole('heading', { name: way.text.welcome })).toBeVisible()
})

test('opens a page through the sidebar', async ({ as }, testInfo) => {
  const way = wayOf(testInfo)
  const { ben, ada, space } = await prepared(as, 'Sidebar')
  const guide = await ada.api.createPage(space.id, 'Guide')
  await ada.api.createPage(space.id, 'Travel', { parentId: guide.id, markdown: 'Book early.' })
  const { page } = ben
  await page.goto(`/s/${space.id}`)
  await way.openSidebar(page)
  const tree = page.getByRole('tree', { name: way.text.pagesOf(space.name) })
  const row = tree.getByRole('treeitem', { name: 'Guide', exact: true })
  await way.press(row.locator('.tp-tree-chevron'))
  await expect(row).toHaveAttribute('aria-expanded', 'true')
  await way.press(tree.getByRole('treeitem', { name: 'Travel', exact: true }))
  await expect(title(page, way)).toHaveValue('Travel')
  await expect(page.getByText('Book early.')).toBeVisible()
  // On a phone the sidebar makes room for the page.
  if (way.phone) await expect(tree).toBeHidden()
  await fits(page)
})

test('creates a page, writes and formats text', async ({ as }, testInfo) => {
  const way = wayOf(testInfo)
  const { ben, space } = await prepared(as, 'Writing')
  const { page } = ben
  await page.goto(`/s/${space.id}`)
  await way.openSidebar(page)
  await way.press(page.getByRole('button', { name: `${way.text.newPage} (${space.name})`, exact: true }))
  await expect(title(page, way)).toBeFocused()
  await page.keyboard.type('Minutes')
  await page.keyboard.press('Enter')
  const body = document_(page, way)
  await expect(body).toBeFocused()
  await page.keyboard.type('## Decisions')
  await page.keyboard.press('Enter')
  await page.keyboard.type('We start on Monday')
  await expect(body.getByRole('heading', { name: 'Decisions', level: 2 })).toBeVisible()

  // Two touches on a word select it, as with a mouse.
  const sentence = body.getByText('We start on Monday')
  const box = (await sentence.boundingBox())!
  const monday = { x: Math.min(box.width - 4, 120), y: box.height / 2 }
  await sentence.dblclick({ position: monday })
  await way.press(page.getByRole('button', { name: way.text.bold, exact: true }))
  await expect(body.locator('strong')).toHaveText(/^(on|Monday)$/)
  await saved(page, way)
  await fits(page)

  await page.reload()
  await expect(title(page, way)).toHaveValue('Minutes')
  await expect(body.getByRole('heading', { name: 'Decisions', level: 2 })).toBeVisible()
  await expect(body.locator('strong')).toHaveText(/^(on|Monday)$/)
})

test('finds a page with the search', async ({ as }, testInfo) => {
  const way = wayOf(testInfo)
  const { ben, ada, space } = await prepared(as, 'Search')
  const word = unique('Lighthouse')
  await ada.api.createPage(space.id, word, { markdown: 'Seen from the sea.' })
  const { page } = ben
  await page.goto(`/s/${space.id}`)
  await way.openSidebar(page)
  await way.press(page.getByRole('button', { name: new RegExp(`^${way.text.search}`) }))
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('combobox', { name: way.text.search, exact: true }).fill(word)
  await way.press(dialog.getByRole('option', { name: new RegExp(word) }).first())
  await expect(title(page, way)).toHaveValue(word)
  await expect(dialog).toBeHidden()
})

test('comments on a page', async ({ as }, testInfo) => {
  const way = wayOf(testInfo)
  const { ben, ada, space } = await prepared(as, 'Comments')
  const { id } = await ada.api.createPage(space.id, 'Plan', { markdown: 'First draft.' })
  const { page } = ben
  await page.goto(`/p/${id}`)
  await expect(page.getByText('First draft.')).toBeVisible()
  await way.press(page.getByRole('button', { name: way.text.comments, exact: true }))
  const panel = page.getByRole('complementary', { name: way.text.comments })
  await way.press(panel.getByRole('textbox', { name: way.text.commentPage }))
  await page.keyboard.type('Looks good to me')
  await way.press(panel.getByRole('button', { name: way.text.comment, exact: true }))
  await expect(panel.getByText('Looks good to me')).toBeVisible()
  await way.press(panel.getByRole('button', { name: way.text.resolve, exact: true }))
  await expect(panel.getByText('Looks good to me')).toBeHidden()
  await fits(page)
})

test('changes a property of a database row', async ({ as }, testInfo) => {
  const way = wayOf(testInfo)
  const { ben, ada, space } = await prepared(as, 'Tasks')
  const db = await createDatabase(ada, space.id, 'Tasks')
  await addRow(ada, space.id, db, 'Paint the fence', { Status: option(db, 'Status', 'Not started') })
  const { page } = ben
  await page.goto(`/p/${db.id}`)
  const row = page.getByRole('row', { name: /Paint the fence/ })
  await way.press(row.getByText('Paint the fence'))
  await fits(page)
  await way.press(row.getByRole('button', { name: way.text.open, exact: true }))
  await way.press(page.getByRole('button', { name: 'Status: Not started' }))
  await way.press(page.getByRole('dialog', { name: 'Status' }).getByRole('option', { name: 'In progress' }))
  await expect(page.getByRole('button', { name: 'Status: In progress' })).toBeVisible()
  await fits(page)
  await way.press(page.getByRole('button', { name: way.text.close, exact: true }))
  await expect(row).toContainText('In progress')
  await expect(row).toBeInViewport()
})

test('looks at an older version', async ({ as }, testInfo) => {
  const way = wayOf(testInfo)
  const { ben, ada, space } = await prepared(as, 'Versions')
  const { id } = await ada.api.createPage(space.id, 'Rules', { markdown: 'The old rule.' })
  await ada.api.call('POST', `/pages/${id}/versions`, { name: 'Before the review' })
  await ada.api.call('POST', `/pages/${id}/edits`, {
    operations: [
      { op: 'append', blocks: [{ type: 'paragraph', content: [{ type: 'text', text: 'A new rule.', styles: {} }] }] },
    ],
  })
  const { page } = ben
  await page.goto(`/p/${id}`)
  await expect(page.getByText('A new rule.')).toBeVisible()
  await way.press(page.getByRole('button', { name: way.text.versions, exact: true }))
  const list = page.getByRole('listbox', { name: way.text.versions })
  await way.press(list.getByRole('option', { name: /Before the review/ }))
  await expect(page.getByText('The old rule.')).toBeVisible()
  await expect(page.getByText('A new rule.')).toBeHidden()
  await fits(page)
  await way.press(page.getByRole('button', { name: way.text.closeVersions, exact: true }))
  await expect(page.getByText('A new rule.')).toBeVisible()
})

test('shares a page', async ({ as }, testInfo) => {
  const way = wayOf(testInfo)
  // Cleo signs in first, so that she can be found.
  const cleo = await as('Cleo Reader')
  const { ben, ada, space } = await prepared(as, 'Sharing')
  const { id } = await ada.api.createPage(space.id, 'Budget')
  const { page } = ben
  await page.goto(`/p/${id}`)
  await expect(title(page, way)).toHaveValue('Budget')
  await way.press(page.getByRole('button', { name: way.text.share, exact: true }))
  const dialog = page.getByRole('dialog')
  await way.press(dialog.getByRole('button', { name: way.text.ownPermissions, exact: true }))
  await dialog.getByPlaceholder(way.text.addPeople).fill('Cleo')
  await way.press(page.getByRole('option', { name: /Cleo Reader/ }))
  await way.press(dialog.getByRole('button', { name: way.text.save, exact: true }))
  await expect(page.getByText(way.text.sharedWith)).toBeVisible()
  await cleo.page.goto(`/p/${id}`)
  await expect(title(cleo.page, way)).toHaveValue('Budget')
})
