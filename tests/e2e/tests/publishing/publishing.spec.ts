import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { expect, test, unique } from '../../support/fixtures.ts'

/** Where folder targets write; set by the global setup. */
const FOLDER = process.env.PUBLISH_FOLDER ?? ''

/** Light and dark screenshots, for a person to look at. */
async function shots(page: Page, path: string) {
  await page.screenshot({ path: `${path}-light.png` })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.screenshot({ path: `${path}-dark.png` })
  await page.emulateMedia({ colorScheme: 'light' })
}

const published = (folder: string, file: string) => readFile(join(FOLDER, folder, file), 'utf8').catch(() => '')

test('an administrator publishes a page tree to a folder, and a change arrives there', async ({ as }, testInfo) => {
  test.setTimeout(180_000)
  expect(FOLDER, 'PUBLISH_FOLDER is set by the global setup').not.toBe('')
  const ada = await as('Ada Admin')
  const { page } = ada
  const space = await ada.api.createSpace(unique('Docs'))
  const rootTitle = unique('Field guide')
  const root = await ada.api.createPage(space.id, rootTitle, { markdown: 'Welcome to the field guide.' })
  const child = await ada.api.createPage(space.id, 'Getting started', {
    parentId: root.id,
    markdown: 'Unpack the kit and read the first chapter.',
  })
  const folder = `guide-${testInfo.workerIndex}-${Date.now()}`
  // By default a page's address is its title and its id, which never changes.
  const childAddress = `Getting-started-${child.id.replace(/-/g, '')}`

  // Create the site in the administration.
  await page.goto('/admin/publishing')
  await page.getByTestId('new-site').click()
  await page.getByTestId('site-name').fill('Field guide')
  const rootPicker = page.getByTestId('site-root')
  await rootPicker.fill(rootTitle)
  await page.getByRole('option', { name: rootTitle }).click()
  await page.getByTestId('site-base-url').fill('https://guide.example.com')
  await page.getByTestId('site-folder').fill(folder)
  await page.getByTestId('save-site').click()
  const row = page.getByTestId('site-Field guide')
  await expect(row).toBeVisible()

  // The first run starts on its own; its history shows the result in words.
  await row.getByTestId('site-runs').click()
  const runs = page.getByTestId('run-list')
  await expect(runs.getByTestId('run-status').first()).toHaveText('Succeeded', { timeout: 60_000 })
  await expect(runs.getByTestId('run').first()).toContainText('2 pages')
  expect(await published(folder, 'index.html')).toContain('Welcome to the field guide.')
  expect(await published(folder, `${childAddress}.html`)).toContain('Unpack the kit')
  // New websites ask search engines to stay away until somebody switches that off.
  expect(await published(folder, 'index.html')).toContain('<meta name="robots" content="noindex">')
  expect(await published(folder, 'index.html')).toContain(`href="/${childAddress}"`)
  await page.setViewportSize({ width: 1280, height: 900 })
  await shots(page, testInfo.outputPath('publishing-runs'))
  await page.keyboard.press('Escape')
  await expect(runs).toBeHidden()
  await expect(row.getByTestId('site-status')).toHaveText(/^Published /)
  await shots(page, testInfo.outputPath('publishing-admin'))

  // The form of an SFTP target, without saving it.
  await row.getByRole('button', { name: 'Edit' }).click()
  await page.getByText('SFTP server').click()
  await expect(page.getByRole('button', { name: 'Read host key' })).toBeVisible()
  await shots(page, testInfo.outputPath('publishing-sftp-form'))
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()

  // A change to a page goes out by itself, a moment after editing stops.
  await ada.api.call('POST', `/pages/${child.id}/edits`, {
    operations: [
      {
        op: 'append',
        blocks: [{ type: 'paragraph', content: [{ type: 'text', text: 'Check the batteries first.', styles: {} }] }],
      },
    ],
  })
  await expect
    .poll(() => published(folder, `${childAddress}.html`), { timeout: 60_000, intervals: [500] })
    .toContain('Check the batteries first.')

  // The page says where it is published, and an editor can publish it at once.
  await page.goto(`/p/${child.id}`)
  await page.getByTestId('open-share').click()
  const info = page.getByTestId('page-publishing')
  await expect(info).toContainText('Field guide')
  await expect(info.getByRole('link', { name: `https://guide.example.com/${childAddress}` })).toBeVisible()
  await info.getByTestId('publish-page').click()
  await expect(page.getByText('Publishing has started.')).toBeVisible()
  await expect(info).toContainText('Succeeded', { timeout: 60_000 })
  await shots(page, testInfo.outputPath('publishing-page'))
  await page.keyboard.press('Escape')

  // Deleting the site can take its files along.
  await page.goto('/admin/publishing')
  await row.getByRole('button', { name: 'Delete' }).click()
  await page.getByTestId('remove-files').check()
  await page.getByTestId('delete-site').click()
  await expect(row).toHaveCount(0)
  await expect.poll(() => published(folder, 'index.html'), { timeout: 30_000 }).toBe('')
})

/** A small red square. */
const PICTURE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAAEklEQVR42mN4YGiIBzGMSmNDAHIefcm8nt6YAAAAAElFTkSuQmCC',
  'base64',
)

test('gives a website a logo and an icon, and takes them away again', async ({ as }, testInfo) => {
  test.setTimeout(180_000)
  const ada = await as('Ada Admin')
  const { page } = ada
  const space = await ada.api.createSpace(unique('Brand'))
  const rootTitle = unique('Brand book')
  await ada.api.createPage(space.id, rootTitle, { markdown: 'Our colours.' })
  const folder = `brand-${testInfo.workerIndex}-${Date.now()}`
  const name = unique('Brand')

  await page.goto('/admin/publishing')
  await page.getByTestId('new-site').click()
  const logo = page.getByTestId('site-logo')
  const icon = page.getByTestId('site-favicon')
  // The picture is stored with the start page, so that comes first.
  await expect(logo.getByRole('button', { name: 'Choose picture' })).toBeDisabled()
  await page.getByTestId('site-name').fill(name)
  await page.getByTestId('site-root').fill(rootTitle)
  await page.getByRole('option', { name: rootTitle }).click()
  await page.getByTestId('site-base-url').fill('https://brand.example.com')
  await page.getByTestId('site-folder').fill(folder)

  const choose = async (group: typeof logo, file: { name: string; mimeType: string; buffer: Buffer }) => {
    const chooser = page.waitForEvent('filechooser')
    await group.getByRole('button', { name: 'Choose picture' }).click()
    await (await chooser).setFiles(file)
  }
  const shown = (group: typeof logo) =>
    expect
      .poll(() => group.getByRole('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBeGreaterThan(0)
  await choose(logo, { name: 'logo.png', mimeType: 'image/png', buffer: Buffer.from('only text') })
  await expect(logo.getByRole('alert')).toContainText('not a picture')
  await choose(logo, { name: 'logo.png', mimeType: 'image/png', buffer: PICTURE })
  await shown(logo)
  await expect(logo.getByRole('alert')).toHaveCount(0)
  await choose(icon, { name: 'icon.png', mimeType: 'image/png', buffer: PICTURE })
  await shown(icon)
  await page.getByTestId('save-site').click()
  const row = page.getByTestId(`site-${name}`)
  await expect(row).toBeVisible()
  await expect.poll(() => published(folder, 'index.html'), { timeout: 60_000 }).toMatch(/rel="icon" href="\/media\//)
  expect(await published(folder, 'index.html')).toMatch(/class="tp-brand"[^>]*><img src="/)

  await row.getByRole('button', { name: 'Edit' }).click()
  await shown(logo)
  await shown(icon)
  await logo.getByRole('button', { name: 'Remove' }).click()
  await expect(logo.getByRole('img')).toHaveCount(0)
  await page.getByTestId('save-site').click()
  await expect(page.getByTestId('save-site')).toBeHidden()
  await row.getByRole('button', { name: 'Edit' }).click()
  await shown(icon)
  await expect(logo.getByRole('img')).toHaveCount(0)
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect
    .poll(() => published(folder, 'index.html'), { timeout: 60_000 })
    .not.toMatch(/class="tp-brand"[^>]*><img src="/)
})

test('moves a website to another target and takes its files along', async ({ as }, testInfo) => {
  test.setTimeout(180_000)
  const ada = await as('Ada Admin')
  const { page } = ada
  const space = await ada.api.createSpace(unique('Moving'))
  const root = await ada.api.createPage(space.id, 'Moving', { markdown: 'We are moving.' })
  const name = unique('Moving')
  const folder = (n: number) => `moving-${testInfo.workerIndex}-${Date.now()}-${n}`
  const [first, second, third] = [folder(1), folder(2), folder(3)]
  await ada.api.call('POST', '/publish/sites', {
    ...{ name, rootPageId: root.id, baseUrl: 'https://moving.example.com', language: 'en' },
    ...{ filePattern: '{path}.html', linkPattern: '{path}', noIndex: false, enabled: true },
    ...{ accentColor: null, footerMarkdown: null, logoFileId: null, faviconFileId: null },
    target: { kind: 'folder', path: first },
  })
  const start = (target: string) => expect.poll(() => published(target, 'index.html'), { timeout: 60_000 })
  await start(first).toContain('We are moving.')

  await page.goto('/admin/publishing')
  const row = page.getByTestId(`site-${name}`)
  const moveTo = async (target: string) => {
    await row.getByRole('button', { name: 'Edit' }).click()
    await expect(page.getByTestId('remove-old-files')).toHaveCount(0)
    await page.getByTestId('site-folder').fill(target)
    await expect(page.getByTestId('remove-old-files')).toBeChecked()
    await shots(page, testInfo.outputPath(`publishing-${target}`))
    await page.getByTestId('save-site').click()
    await expect(page.getByTestId('save-site')).toBeHidden()
  }
  await moveTo(second)
  await start(second).toContain('We are moving.')
  await start(first).toBe('')
  await expect(row.getByTestId('old-targets')).toHaveCount(0)

  // Files that cannot be removed are not forgotten, until somebody says so.
  await writeFile(join(FOLDER, second, '.twigpage-manifest.json'), 'broken')
  await moveTo(third)
  await start(third).toContain('We are moving.')
  const left = row.getByTestId('old-targets')
  await expect(left).toContainText(`Files are still online at the earlier target ${second}`, { timeout: 60_000 })
  await shots(page, testInfo.outputPath('publishing-old-target'))
  await left.getByTestId('leave-old-files').click()
  await page.getByTestId('confirm').click()
  await expect(left).toHaveCount(0)
  expect(await published(second, 'index.html')).toContain('We are moving.')
})
