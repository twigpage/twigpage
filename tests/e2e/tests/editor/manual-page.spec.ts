import type { Page } from '@playwright/test'
import { expect, type SignedIn, test } from '../../support/fixtures.ts'
import { editorOf, openPage, sharedPage } from './editor.ts'
import { countWork, measureMemory, waitForRest } from './work.ts'

/**
 * A long user manual as teams write them: about 1,200 blocks, 49,000 characters, a table of contents, and 160 full-size
 * screenshots, each in a set of two to four columns next to its explanation. The pictures, not the text, are the load.
 */

const SECTIONS = 36
const SHOT = { width: 1900, height: 870 }

const words =
  'the order opens the list of parts and the planner shows each step with its time and the person on duty'.split(' ')
/** Text of about `length` characters that starts with `label`, different for every `seed`. */
function prose(label: string, seed: number, length: number): string {
  const out: string[] = [`${label}:`]
  for (let i = 0; out.join(' ').length < length; i++) out.push(words[(seed * 7 + i * 3) % words.length]!)
  return `${out.join(' ')}.`
}

interface Manual {
  markdown: string
  pictures: number
  lastHeading: string
}

/** The structure of the manual, with `picture(n)` as the address of the n-th screenshot. */
function manual(sections: number, picture: (n: number) => string): Manual {
  const lines = ['::toc']
  let sets = 0
  let pictures = 0
  let lastHeading = ''
  const shot = () => {
    const n = pictures++
    return `![Screen ${n + 1}](${picture(n)} "screen-${n + 1}.jpg")`
  }
  for (let s = 0; s < sections; s++) {
    const level = s % 7 === 0 ? '##' : s % 9 === 4 ? '####' : '###'
    lastHeading = `Section ${s + 1}`
    lines.push(`${level} ${lastHeading}`, prose(`Intro ${s + 1}`, s, 140))
    if (s % 3 !== 2) lines.push(`> [!NOTE]\n> ${prose(`Note ${s + 1}`, s + 100, 100)}`)
    if (s % 3 !== 1) lines.push([1, 2, 3].map((i) => `- ${prose(`Item ${s + 1}.${i}`, s * 3 + i, 60)}`).join('\n'))
    for (let k = 0; k < (s < 30 ? 4 : 3); k++, sets++) {
      const width = sets === 50 || sets === 100 ? 4 : sets % 6 === 1 ? 3 : 2
      const columns: string[] = []
      for (let c = 0; c < width; c++) {
        const parts: string[] = []
        if (c === 0 || (c === 1 && sets % 6 === 3)) parts.push(shot())
        parts.push(prose(`Text ${sets + 1}.${c + 1}`, sets * 4 + c, 90))
        if (parts.length === 1) parts.push(prose(`More ${sets + 1}.${c + 1}`, sets * 4 + c + 1000, 90))
        columns.push(`:::column\n${parts.join('\n\n')}\n:::`)
      }
      lines.push(`::::columns\n${columns.join('\n\n')}\n::::`)
    }
  }
  return { markdown: lines.join('\n\n'), pictures, lastHeading }
}

/** Screenshots of the usual size, as JPEG of about 200 KB: boxes and lines of text, each picture different. */
async function screenshots(person: SignedIn, count: number): Promise<Buffer[]> {
  const page = await person.context.newPage()
  const out: Buffer[] = []
  try {
    for (let start = 0; start < count; start += 20) {
      const batch = await page.evaluate(
        async ({ start, end, size }) => {
          const canvas = document.createElement('canvas')
          canvas.width = size.width
          canvas.height = size.height
          const g = canvas.getContext('2d')!
          const encoded: string[] = []
          for (let n = start; n < end; n++) {
            let seed = n + 1
            const random = () => {
              seed = (seed * 16807) % 2147483647
              return seed / 2147483647
            }
            g.fillStyle = '#f6f7f9'
            g.fillRect(0, 0, size.width, size.height)
            for (let i = 0; i < 300; i++) {
              g.fillStyle = `hsl(${Math.floor(random() * 360)} 35% ${55 + Math.floor(random() * 40)}%)`
              g.fillRect(random() * size.width, random() * size.height, 20 + random() * 280, 8 + random() * 50)
            }
            g.fillStyle = '#222'
            g.font = '15px sans-serif'
            for (let i = 0; i < 260; i++)
              g.fillText(`Field ${n}.${i} ${Math.floor(random() * 1e6)}`, random() * size.width, random() * size.height)
            const blob = await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!), 'image/jpeg', 0.85))
            const bytes = new Uint8Array(await blob.arrayBuffer())
            let binary = ''
            for (let i = 0; i < bytes.length; i += 0x8000)
              binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
            encoded.push(btoa(binary))
          }
          return encoded
        },
        { start, end: Math.min(count, start + 20), size: SHOT },
      )
      out.push(...batch.map((b) => Buffer.from(b, 'base64')))
    }
  } finally {
    await page.close()
  }
  return out
}

/** A manual page with its screenshots uploaded to it. */
async function manualPage(person: SignedIn, others: SignedIn[], sections: number) {
  const plan = manual(sections, () => 'tp-file:placeholder')
  const { pageId } = await sharedPage(
    person,
    others.map((other) => ({ userId: other.userId, role: 'edit' as const })),
    'User manual',
  )
  const files = await screenshots(person, plan.pictures)
  const refs: string[] = []
  for (const [n, buffer] of files.entries())
    refs.push(await person.api.upload(pageId, { name: `screen-${n + 1}.jpg`, mimeType: 'image/jpeg', buffer }))
  const content = manual(sections, (n) => refs[n]!)
  await person.api.call('POST', `/pages/${pageId}/edits`, {
    operations: [{ op: 'append', markdown: content.markdown }],
  })
  const bytes = files.reduce((sum, file) => sum + file.length, 0)
  return { pageId, ...content, bytes }
}

/** Picture downloads of a page, from the moment this is called. */
function pictureRequests(page: Page): () => number {
  let count = 0
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/v1/files/')) count++
  })
  return () => count
}

test.describe.configure({ timeout: 240_000 })

test('a long manual with 160 screenshots in columns opens, takes keys and others edits', async ({ as }) => {
  const ada = await as('Ada Admin')
  const ben = await as('Ben Editor')
  const long = await manualPage(ada, [ben], SECTIONS)
  const short = await manualPage(ada, [], 2)
  const report: Record<string, unknown> = {
    pictures: long.pictures,
    'picture megabytes': Math.round(long.bytes / 1e5) / 10,
    characters: long.markdown.length,
  }

  // Opening: the whole text is there quickly, and only the pictures near the window are fetched.
  const page = await ada.context.newPage()
  const pictures = pictureRequests(page)
  const started = Date.now()
  await page.goto(`/p/${long.pageId}`)
  await expect(editorOf(page).getByRole('heading', { name: long.lastHeading, exact: true })).toBeAttached({
    timeout: 60_000,
  })
  report['open ms'] = Date.now() - started
  await waitForRest(page)
  report['blocks'] = await editorOf(page).locator('.bn-block-content').count()
  report['pictures fetched on opening'] = pictures()
  expect(pictures(), 'pictures fetched without being near the window').toBeLessThan(30)
  report['memory on opening'] = await measureMemory(page)

  // A key in the middle of the manual costs about as much as on a short page.
  const work = async (target: Page, start: string) => {
    const block = editorOf(target).getByText(start, { exact: false }).first()
    await block.scrollIntoViewIfNeeded()
    await block.click()
    await target.keyboard.press('End')
    await target.keyboard.type(' warm up', { delay: 30 })
    await waitForRest(target)
    return countWork(target, 20, async (run) => {
      await target.keyboard.type('abcdefghij'[run % 10]!)
      await target.waitForTimeout(60)
    })
  }
  const shortPage = await openPage(ada, short.pageId)
  const onShort = await work(shortPage, 'Intro 1:')
  const onLong = await work(page, `Intro ${SECTIONS / 2}:`)
  report['per key, short page'] = onShort
  report['per key, manual'] = onLong
  const blocks = async (target: Page) => editorOf(target).locator('.bn-block-content').count()
  // As on other long pages (`long-pages.spec.ts`): at most 400 more function calls per key for each further block.
  expect((onLong.calls - onShort.calls) / ((await blocks(page)) - (await blocks(shortPage)))).toBeLessThan(400)
  expect(onLong.layouts).toBeLessThan(onShort.layouts + 2)
  expect(onLong.mutations).toBeLessThan(onShort.mutations + 10)

  // The table of contents leads to the last section, and its pictures come when they are near.
  await page.getByTestId('toc-entry').filter({ hasText: long.lastHeading }).click()
  await expect(editorOf(page).getByRole('heading', { name: long.lastHeading, exact: true })).toBeInViewport()

  // Somebody else changes the manual at the end while Ada scrolls through all of it.
  const other = await openPage(ben, long.pageId)
  const last = editorOf(other).getByText(`Intro ${SECTIONS}:`, { exact: false }).first()
  await last.scrollIntoViewIfNeeded()
  await last.click()
  await other.keyboard.press('End')
  const sent = Date.now()
  await other.keyboard.type(' Ben was here', { delay: 20 })
  await expect(editorOf(page).getByText('Ben was here', { exact: false })).toBeAttached({ timeout: 10_000 })
  report['change of another seen after ms'] = Date.now() - sent

  // Reading from the top to the end: every picture arrives when it comes near, none is left out.
  await page.evaluate(() => document.querySelector('.tp-main')!.scrollTo(0, 0))
  const shown = () =>
    editorOf(page)
      .locator('[data-testid="image-block"] img')
      .evaluateAll((images) => images.filter((image) => (image as HTMLImageElement).naturalWidth > 0).length)
  for (let step = 0; step < 1000; step++) {
    const done = await page.evaluate(() => {
      const main = document.querySelector('.tp-main')!
      const before = main.scrollTop
      main.scrollBy(0, 600)
      return main.scrollTop === before
    })
    if (done) break
    await page.waitForTimeout(100)
  }
  await expect.poll(shown, { timeout: 30_000 }).toBeGreaterThanOrEqual(long.pictures)
  report['pictures fetched after reading to the end'] = pictures()
  report['memory after reading to the end'] = await measureMemory(page)
  console.log(`manual page: ${JSON.stringify(report)}`)
})
