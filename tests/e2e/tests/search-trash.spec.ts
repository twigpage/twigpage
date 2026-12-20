import { addressOf, expect, reloadApp, showSpace, test, unique } from '../support/fixtures.ts'
import { holdRequests } from '../support/requests.ts'

test('finds pages by title and by content and opens them by keyboard', async ({ as }) => {
  const ada = await as('Ada Admin')
  const word = `zephyr${Date.now().toString(36)}`
  const space = await ada.api.createSpace(unique('Search'))
  const byTitle = await ada.api.createPage(space.id, `Onboarding ${word}`)
  await ada.api.createPage(space.id, 'Travel policy', { markdown: `Book trains early. The ${word} rule applies.` })
  await reloadApp(ada.page)

  await ada.page.keyboard.press('ControlOrMeta+k')
  const input = ada.page.getByTestId('search-input')
  await expect(input).toBeFocused()
  await input.fill(word)
  const results = ada.page.getByTestId('search-result')
  await expect(results.filter({ hasText: `Onboarding ${word}` })).toBeVisible()
  // Full-text hits come from the search index, which the server updates in the background.
  await expect(results.filter({ hasText: 'Travel policy' })).toBeVisible({ timeout: 20_000 })
  await expect(results.filter({ hasText: 'Travel policy' }).locator('mark').first()).toContainText(word)

  await input.press('Enter')
  await expect(ada.page).toHaveURL(addressOf(byTitle.id))
  await expect(input).toBeHidden()

  // Opened again with an empty query, the dialog offers the recently visited pages.
  await ada.page.keyboard.press('ControlOrMeta+k')
  await expect(ada.page.getByText('Recently visited')).toBeVisible()
  await expect(results.filter({ hasText: `Onboarding ${word}` })).toBeVisible()
  await ada.page.keyboard.press('Escape')
})

test('restores a deleted page from the trash and deletes another permanently', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Trash'))
  const keep = await ada.api.createPage(space.id, unique('Keep me'))
  const purge = await ada.api.createPage(space.id, unique('Purge me'))
  await ada.api.call('DELETE', `/pages/${keep.id}`)
  await ada.api.call('DELETE', `/pages/${purge.id}`)
  await reloadApp(ada.page)

  await ada.page.getByTestId('open-trash').click()
  const dialog = ada.page.getByTestId('trash-dialog')
  const keepRow = dialog.locator(`[data-testid="trash-item"][data-title="${keep.title}"]`)
  const purgeRow = dialog.locator(`[data-testid="trash-item"][data-title="${purge.title}"]`)
  // Restoring opens the page again.
  await keepRow.getByRole('button', { name: 'Restore' }).click()
  await expect(ada.page).toHaveURL(addressOf(keep.id))
  await showSpace(ada.page, space.id)
  await expect(ada.page.getByRole('treeitem', { name: keep.title })).toBeVisible()

  await ada.page.getByTestId('open-trash').click()
  await expect(keepRow).toHaveCount(0)
  await purgeRow.getByRole('button', { name: /Delete permanently/ }).click()
  await ada.page.getByTestId('confirm').click()
  await expect(purgeRow).toHaveCount(0)
  const response = await ada.page.request.get(`/api/v1/pages/${purge.id}`)
  expect(response.status()).toBe(404)
})

test('offers deleting for good only to administrators', async ({ as }) => {
  const ben = await as('Ben Editor')
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Trash'), [
    { subject: { kind: 'user', id: ben.userId }, role: 'full' },
  ])
  const thrown = await ada.api.createPage(space.id, unique('Thrown away'))
  await ada.api.call('DELETE', `/pages/${thrown.id}`)
  for (const [person, may] of [
    [ben, 0],
    [ada, 1],
  ] as const) {
    const { page } = person
    await page.goto(`/p/${thrown.id}`)
    await expect(page.getByTestId('page-in-trash')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Restore', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Delete permanently' })).toHaveCount(may)
    await page.getByTestId('open-trash').click()
    const row = page.locator(`[data-testid="trash-item"][data-title="${thrown.title}"]`)
    await expect(row.getByRole('button', { name: 'Restore' }).first()).toBeVisible()
    await expect(row.getByRole('button', { name: /Delete permanently/ })).toHaveCount(may)
  }
  // From the banner of the open page it works as well.
  await ada.page.keyboard.press('Escape')
  await ada.page.getByRole('button', { name: 'Delete permanently' }).click()
  await ada.page.getByTestId('confirm').click()
  await expect(ada.page).not.toHaveURL(new RegExp(thrown.id))
  expect((await ada.page.request.get(`/api/v1/pages/${thrown.id}`)).status()).toBe(404)
})

test('a page opened from the trash says what it is, and has its text again once restored', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page } = ada
  const space = await ada.api.createSpace(unique('Trash'))
  const thrown = await ada.api.createPage(space.id, unique('Thrown away'), { markdown: 'Not forgotten.' })
  await ada.api.call('DELETE', `/pages/${thrown.id}`)
  await page.goto(`/p/${thrown.id}`)
  await expect(page.getByTestId('page-in-trash')).toBeVisible()
  // Nobody took any access away.
  await expect(page.getByTestId('editor-ended')).toHaveCount(0)
  await page.getByRole('button', { name: 'Restore', exact: true }).click()
  await expect(page.getByText('Not forgotten.')).toBeVisible()
  await expect(page.getByTestId('page-in-trash')).toHaveCount(0)
})

test('says that a search failed instead of finding nothing, and offers more results', async ({ as }) => {
  const ada = await as('Ada Admin')
  // Letters without any pattern, because the search also finds words that only look alike.
  const word = Array.from({ length: 14 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('')
  const space = await ada.api.createSpace(unique('Many'))
  await Promise.all(
    Array.from({ length: 25 }, (_, i) =>
      ada.api.createPage(space.id, `Report ${i + 1}`, { markdown: `Seen: one ${word}.` }),
    ),
  )
  // The search index follows in the background.
  await expect
    .poll(async () => (await ada.api.call<{ total: number }>('GET', `/search?q=${word}`)).total, { timeout: 30_000 })
    .toBe(25)
  const { page } = ada
  await page.route('**/api/v1/search**', (route) => route.fulfill({ status: 500, json: { code: 'internal' } }))
  await page.keyboard.press('ControlOrMeta+k')
  const input = page.getByTestId('search-input')
  await input.fill(word)
  await expect(page.getByText('Nothing found')).toHaveCount(0)
  await expect(page.getByText('Something went wrong')).toBeVisible()
  await page.unrouteAll()
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByText('Something went wrong')).toHaveCount(0)

  const results = page.getByTestId('search-result')
  await expect(page.getByText('25 results')).toBeVisible()
  const before = await results.count()
  expect(before).toBeLessThan(25)
  await page.getByRole('button', { name: 'Show more results' }).click()
  await expect(results).toHaveCount(25)
})

test('Enter opens what was typed, not the result of fewer letters', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page } = ada
  const word = unique('Zeta').replace(' ', '')
  const space = await ada.api.createSpace(unique('Searching'))
  for (const name of ['draft', 'plan']) await ada.api.createPage(space.id, `${word} Budget ${name}`)
  const here = await ada.api.createPage(space.id, 'Here')
  await page.goto(`/p/${here.id}`)
  await expect(page.getByTestId('page-title')).toHaveValue('Here')
  await page.keyboard.press('ControlOrMeta+k')
  await expect(page.getByTestId('search-input')).toBeFocused()
  await page.keyboard.type(`${word} Budget`)
  const found = page.getByTestId('search-result').locator('.tp-search-title > span:first-child')
  await expect(found).toHaveCount(2)
  // The one that is not marked.
  const wanted = (await found.allInnerTexts())[1]!
  const slow = await holdRequests(page, '**/api/v1/search/titles*', 'GET')
  await page.keyboard.type(wanted.slice(`${word} Budget`.length))
  await page.keyboard.press('Enter')
  await slow.arrived()
  await expect(page.getByTestId('search-input')).toBeVisible()
  slow.release()
  await expect(page.getByTestId('search-input')).toBeHidden()
  await expect(page.getByTestId('page-title')).toHaveValue(wanted)
})

test('the shortcut of the search closes a menu first, so everything typed goes into the search', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page } = ada
  const space = await ada.api.createSpace(unique('Shortcuts'))
  const { id } = await ada.api.createPage(space.id, 'Shortcuts')
  await page.goto(`/p/${id}`)
  for (const menu of ['page-more', 'account-menu']) {
    await page.getByTestId(menu).click()
    await expect(page.getByRole('menuitem').first()).toBeVisible()
    await page.keyboard.press('ControlOrMeta+k')
    const input = page.getByTestId('search-input')
    await expect(input).toBeFocused()
    await page.keyboard.type('abcdef', { delay: 60 })
    await expect(input).toHaveValue('abcdef')
    await expect(page.getByRole('menu')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(input).toBeHidden()
    // The focus goes back to where it was before the menu.
    await expect(page.getByTestId(menu)).toBeFocused()
  }
})
