import type { Locator } from '@playwright/test'
import { expect, test, unique } from '../support/fixtures.ts'
import { holdRequests } from '../support/requests.ts'

test('deletes a space only after its name is typed', async ({ as }) => {
  const ada = await as('Ada Admin')
  const name = unique('Old projects')
  const space = await ada.api.createSpace(name)
  const { page } = ada
  await page.goto('/admin/spaces')
  const row = page.getByTestId('admin-space').filter({ hasText: name })
  await row.getByRole('button', { name: 'Delete space' }).click()
  const confirm = page.getByTestId('delete-space')
  await expect(confirm).toBeDisabled()
  await page.getByTestId('delete-space-name').fill('Old')
  await expect(confirm).toBeDisabled()
  await page.getByTestId('delete-space-name').fill(name)
  await confirm.click()
  await expect(row).toHaveCount(0)
  const spaces = await ada.api.call<{ id: string }[]>('GET', '/spaces')
  expect(spaces.some((s) => s.id === space.id)).toBe(false)
})

test('restores a deleted space, also for people who have one of its pages open', async ({ as }) => {
  const [ada, ben] = [await as('Ada Admin'), await as('Ben Editor')]
  const name = unique('Handbook')
  const grant = { subject: { kind: 'user', id: ben.userId }, role: 'edit' }
  const space = await ada.api.createSpace(name, [grant])
  const opened = await ben.api.createPage(space.id, 'Opened', { markdown: 'Text of the page' })
  await ben.api.call('PUT', `/me/favorites/${opened.id}`, {})
  await ben.page.goto(`/p/${opened.id}`)
  await expect(ben.page.getByText('Text of the page')).toBeVisible()

  const { page } = ada
  await page.goto('/admin/spaces')
  await page.getByRole('button', { name: `Delete space: ${name}` }).click()
  await expect(page.getByRole('dialog')).toContainText('An administrator can restore the space later.')
  await page.getByTestId('delete-space-name').fill(name)
  await page.getByTestId('delete-space').click()
  await expect(ben.page.getByRole('heading', { name: 'Page not found' })).toBeVisible()

  const deleted = page.getByTestId('deleted-space').filter({ hasText: name })
  await expect(deleted).toContainText('Deleted by Ada Admin')
  await expect(deleted).toContainText('1 page')
  // Another space has got the name in the meantime.
  await ada.api.createSpace(name)
  await deleted.getByRole('button', { name: 'Restore' }).click()
  await expect(page.getByText(`The space is back as “${name} (2)”`)).toBeVisible()
  await expect(deleted).toHaveCount(0)
  await expect(page.getByTestId('admin-space').filter({ hasText: `${name} (2)` })).toBeVisible()

  // Without loading the page again.
  await expect(ben.page.getByTestId('page-title')).toHaveValue('Opened')
  await expect(ben.page.getByText('Text of the page')).toBeVisible()
  const favorites = await ben.api.call<{ id: string }[]>('GET', '/me/favorites')
  expect(favorites.map((one) => one.id)).toContain(opened.id)
})

test('deletes a space permanently only after its name is typed', async ({ as }) => {
  const ada = await as('Ada Admin')
  const name = unique('Old projects')
  const space = await ada.api.createSpace(name)
  const inside = await ada.api.createPage(space.id, 'Inside')
  await ada.api.call('DELETE', `/spaces/${space.id}?confirm=${encodeURIComponent(name)}`)
  const { page } = ada
  await page.goto('/admin/spaces')
  const row = page.getByTestId('deleted-space').filter({ hasText: name })
  await row.getByRole('button', { name: `Delete permanently: ${name}` }).click()
  await expect(page.getByRole('dialog')).toContainText('This cannot be undone.')
  const confirm = page.getByTestId('delete-space')
  await expect(confirm).toBeDisabled()
  await page.getByTestId('delete-space-name').fill(name)
  await confirm.click()
  await expect(page.getByText(`The space “${name}” is being deleted permanently`)).toBeVisible()
  // The work happens in the background. The list follows by itself.
  await expect(row).toHaveCount(0, { timeout: 30_000 })
  await page.goto(`/p/${inside.id}`)
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible()
  await page.goto('/admin/audit')
  const entry = page.getByTestId('audit-entry').filter({ hasText: 'Deleted a space permanently' })
  await expect(entry.filter({ hasText: name })).toContainText('Ada Admin')
})

test('keeps the administration away from people who are not administrators', async ({ as }) => {
  const dan = await as('Dan Outsider')
  await expect(dan.page.getByText('Administration', { exact: true })).toHaveCount(0)
  await dan.page.goto('/admin/users')
  await expect(dan.page.getByRole('heading', { name: 'No access' })).toBeVisible()
})

test('writes the audit log in plain words and filters it', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Audited'))
  const group = await ada.api.call<{ name: string }>('POST', '/admin/groups', { name: unique('Writers') })
  const { page } = ada
  await page.goto('/admin/audit')
  const entries = page.getByTestId('audit-entry')
  await expect(entries.filter({ hasText: group.name })).toContainText('Created a group')
  await expect(entries.filter({ hasText: space.name }).first()).toBeVisible()
  // Where the change came from, and when to the second: two changes of one minute stay in their order.
  await expect(page.getByRole('columnheader', { name: 'IP address' })).toBeVisible()
  const created = entries.filter({ hasText: group.name })
  await expect(created.getByTestId('audit-ip')).toHaveText(/^(127\.0\.0\.1|::1)$/)
  await expect(created.getByTestId('audit-time')).toHaveText(/\d{1,2}:\d{2}:\d{2}/)

  await page.getByTestId('audit-filter').click()
  await page.getByRole('option', { name: 'Created a group' }).click()
  await expect(entries.filter({ hasText: space.name })).toHaveCount(0)
  await expect(entries.filter({ hasText: group.name })).toBeVisible()
})

test('names a page in the audit log by its title after it was moved to the trash', async ({ as }) => {
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Trash log'))
  const trashed = await ada.api.createPage(space.id, unique('Old minutes'))
  await ada.api.call('DELETE', `/pages/${trashed.id}`)
  const { page } = ada
  await page.goto('/admin/audit')
  await page.getByTestId('audit-filter').click()
  await page.getByRole('option', { name: 'Moved a page to the trash' }).click()
  const entry = page.getByTestId('audit-entry').filter({ hasText: trashed.title })
  await expect(entry).toContainText('Moved a page to the trash')
  await expect(entry.getByRole('link', { name: trashed.title })).toBeVisible()
  await expect(entry.getByTestId('audit-details')).toContainText(`Space: ${space.name}`)
})

test('lets only administrators give themselves access to a hidden page, without telling what is there', async ({
  as,
}) => {
  const ben = await as('Ben Editor')
  const dan = await as('Dan Outsider')
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(unique('Closed'), [
    { subject: { kind: 'user', id: ben.userId }, role: 'full' },
  ])
  await ada.api.call('PUT', `/spaces/${space.id}/grants`, {
    grants: [{ subject: { kind: 'user', id: ben.userId }, role: 'full' }],
  })
  const secret = await ben.api.createPage(space.id, unique('Merger'))
  const offer = (page: typeof ada.page) => page.getByRole('button', { name: 'Give yourself access' })

  await dan.page.goto(`/p/${secret.id}`)
  await expect(dan.page.getByRole('heading', { name: 'Page not found' })).toBeVisible()
  await expect(offer(dan.page)).toHaveCount(0)

  const { page } = ada
  // An address without a page looks the same until somebody asks for access.
  await page.goto('/p/01a280af-0000-7000-8000-000000000000')
  await offer(page).click()
  await expect(page.getByText('There is no page with this address.')).toBeVisible()

  await page.goto(`/p/${secret.id}`)
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible()
  await expect(page.getByText(/The audit log records it/)).toBeVisible()
  expect(await page.content()).not.toContain(secret.title)
  await offer(page).click()
  await expect(page.getByTestId('page-title')).toHaveValue(secret.title)
  await page.goto('/admin/audit')
  await expect(page.getByTestId('audit-entry').filter({ hasText: 'Gave themselves access' }).first()).toBeVisible()
})

test('shows what an import brought and what it could not carry over', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page } = ada
  const space = await ada.api.createSpace(unique('Imported'))
  const imported = await ada.api.createPage(space.id, 'Imported page')
  const example = { pageId: imported.id, sourceUrl: 'https://example.com/original', text: 'Block of type "button"' }
  const run = {
    id: imported.id,
    source: 'example',
    status: 'succeeded',
    createdAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    step: 'Done',
    counts: { pages: 1, databases: 2, rows: 1234, blocks: 56, files: 7, relations: 8 },
    problems: [
      { kind: 'unsupported_block', count: 31, examples: [example, { ...example, sourceUrl: 'javascript:alert(1)' }] },
      {
        kind: 'person_not_found',
        count: 1,
        examples: [{ pageId: null, sourceUrl: null, text: 'Sam: has no account' }],
      },
      { kind: 'kind_of_tomorrow', count: 1, examples: [] },
    ],
    error: null,
  }
  // A real import needs another product; the report is only about showing its result.
  await page.route('**/api/v1/admin/imports', (route) => route.fulfill({ json: [run] }))
  await page.goto('/admin/imports')
  await expect(page.getByTestId('import-counts').getByRole('listitem')).toHaveText([
    '1 page',
    '2 databases',
    '1,234 rows',
    '56 blocks',
    '7 files',
    '8 connections between rows',
  ])
  await expect(page.getByTestId('import-problems')).toContainText('(33)')
  const blocks = page.getByTestId('import-problem').filter({ hasText: 'Blocks of a kind that does not exist here.' })
  await expect(page.getByTestId('import-problems')).not.toContainText('unsupported_block')
  await blocks.locator('summary').click()
  await expect(blocks.getByText('Block of type "button"').first()).toBeVisible()
  await expect(blocks).toContainText('The first 2 of 31 are listed.')
  // Only web addresses become links.
  await expect(blocks.getByRole('link', { name: 'Original in the source' })).toHaveCount(1)
  await expect(blocks.getByRole('link', { name: 'Original in the source' })).toHaveAttribute('href', example.sourceUrl)
  await expect(page.getByText('Something could not be carried over (kind_of_tomorrow).')).toBeVisible()
  await blocks.getByRole('link', { name: 'Open page' }).first().click()
  await expect(page.getByTestId('page-title')).toHaveValue('Imported page')
})

test('keeps the sections and the buttons of every list within reach on a phone', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page } = ada
  await page.setViewportSize({ width: 390, height: 844 })
  const space = await ada.api.createSpace(`${unique('Phone')} with a name that is much longer than a phone is wide`)
  const fits = async (target: Locator) => {
    await expect(target).toBeVisible()
    const box = (await target.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(390)
  }

  await page.goto('/admin/users')
  await fits(page.getByRole('button', { name: 'Actions: Ada Admin' }))
  await page.goto('/admin/spaces')
  await fits(page.getByRole('link', { name: 'Spaces', exact: true }))
  await fits(page.getByRole('button', { name: `Delete space: ${space.name}` }))
  await page.goto('/admin/audit')
  await fits(page.getByRole('link', { name: 'Audit log', exact: true }))
})

test('a webhook keeps what somebody else has changed while its form was open', async ({ as }) => {
  const ada = await as('Ada Admin')
  const name = unique('Hook')
  const hook = await ada.api.call<{ id: string }>('POST', '/webhooks', {
    name,
    url: 'https://receiver.example.com/hook',
    events: ['page.created'],
  })
  const { page } = ada
  await page.goto('/admin/webhooks')
  const open = async () => {
    const row = page.getByRole('row').filter({ hasText: name })
    await row.getByRole('button', { name: /^Edit/ }).click()
  }
  await open()
  const form = page.getByTestId('webhook-form')
  const event = (value: string) => form.locator(`input[value="${value}"]`)
  await event('page.moved').check()
  await ada.api.call('PATCH', `/webhooks/${hook.id}`, { events: ['page.created', 'page.deleted'] })

  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form.getByTestId('changed-meanwhile')).toBeVisible()
  await expect(event('page.deleted')).toBeChecked()
  await expect(event('page.moved')).toBeChecked()
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form).toBeHidden()
  const { events } = await ada.api.call<{ events: string[] }>('GET', `/webhooks/${hook.id}`)
  expect(events.sort()).toEqual(['page.created', 'page.deleted', 'page.moved'])
})

test('a late answer closes only its own dialog, and shows a secret that comes only once', async ({ as }) => {
  const ada = await as('Ada Admin')
  const { page } = ada
  await page.goto('/admin/webhooks')
  const slow = await holdRequests(page, '**/api/v1/webhooks', 'POST')
  const create = page.getByRole('button', { name: 'New webhook' })
  const form = page.getByTestId('webhook-form')
  await create.click()
  await form.getByLabel('Name').fill(unique('First'))
  await form.getByLabel('Address').fill('https://receiver.example.com/hook')
  await form.getByRole('button', { name: 'Save' }).click()
  await slow.arrived()
  await page.keyboard.press('Escape')
  await expect(form).toBeHidden()
  await create.click()
  await form.getByLabel('Name').fill('Second')
  slow.release()
  await expect(page.getByTestId('secret-value')).toBeVisible()
  await expect(form.getByLabel('Name')).toHaveValue('Second')
})
