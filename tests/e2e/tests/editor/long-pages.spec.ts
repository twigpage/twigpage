import type { Page } from '@playwright/test'
import { expect, test } from '../../support/fixtures.ts'
import { editorOf, mod, openPage, saveState, sharedPage } from './editor.ts'
import { countWork, measureMemory, type Work, waitForRest } from './work.ts'

/**
 * Long pages. The delay per key depends on how busy the test machine is, so these tests count what the browser has to
 * do instead: a key on a page with 3,000 blocks may not need more than on a short page.
 */

/**
 * How many function calls one more block on the page may cost per key. It was 150 to 220 when this test was written, and
 * more than 700 with a decoration on every block and a comparison of all texts for every key.
 */
const CALLS_PER_BLOCK = 400

/**
 * The same for a change of somebody else. A slow computer receives the text and the cursor of the other person one after
 * the other, and each costs a pass over the page: 220 in one pass, 560 in two.
 */
const CALLS_PER_BLOCK_OF_OTHERS = 650

const text = (i: number) => `Paragraph ${i}: the quick brown fox jumps over the lazy dog, again and again.`

/** A page as people write them: text, lists, code, tables, callouts and a few diagrams. */
function mixedPage(blocks: number): string {
  const lines: string[] = []
  for (let i = 0; i < blocks; i++) {
    const kind = i % 50
    if (kind === 0) lines.push(`## Section ${i / 50 + 1}`)
    else if (kind >= 5 && kind <= 9) lines.push(`- List item ${i} with some words in it`)
    else if (kind === 15) lines.push(`\`\`\`typescript\nconst value${i} = compute(${i})\nexport { value${i} }\n\`\`\``)
    else if (kind === 20) lines.push(`| Name | Value |\n|---|---|\n| Row ${i} | ${i} |\n| Sum | ${i * 2} |`)
    else if (kind === 25) lines.push(`> [!NOTE]\n> Callout ${i} with a hint`)
    else if (kind === 30) lines.push(`- [x] Task ${i}`)
    else if (i % 500 === 35) lines.push(`\`\`\`mermaid\ngraph TD\n  A${i}[Start] --> B[End]\n\`\`\``)
    else lines.push(text(i))
  }
  return lines.join('\n\n')
}

async function openLong(person: Parameters<typeof openPage>[0], pageId: string, blocks: number): Promise<Page> {
  const page = await openPage(person, pageId)
  await expect
    .poll(() => editorOf(page).locator('.bn-block-content').count(), { timeout: 60_000 })
    .toBeGreaterThanOrEqual(blocks * 0.95)
  return page
}

async function caretIn(page: Page, start: string): Promise<void> {
  const block = editorOf(page).getByText(start, { exact: false })
  await block.scrollIntoViewIfNeeded()
  await block.click()
  await page.keyboard.press('End')
}

/** The text of every block, without the controls some of them have while they are near the window. */
const texts = (page: Page): Promise<string[]> =>
  editorOf(page)
    .locator('.bn-inline-content')
    .evaluateAll((elements) =>
      elements.map((element) => {
        const copy = element.cloneNode(true) as HTMLElement
        for (const cursor of copy.querySelectorAll('.bn-collaboration-cursor__base')) cursor.remove()
        return (copy.textContent ?? '').replace(/\u2060/g, '')
      }),
    )

/** Types letters at the caret, one by one, and counts the work per letter. */
async function typingWork(page: Page, start: string): Promise<Work> {
  await caretIn(page, start)
  await page.keyboard.type(' warm up', { delay: 30 })
  await waitForRest(page)
  return countWork(page, 20, async (run) => {
    await page.keyboard.type('abcdefghij'[run % 10]!)
    await page.waitForTimeout(60)
  })
}

test('a key on a page with 3,000 blocks needs no more work than on a short page', async ({ as }) => {
  test.setTimeout(240_000)
  const ada = await as('Ada Admin')
  const short = await sharedPage(ada, [], 'Short page', mixedPage(50))
  const long = await sharedPage(ada, [], 'Long page', mixedPage(3000))
  const onShort = await typingWork(await openLong(ada, short.pageId, 50), 'Paragraph 12:')
  const onLong = await typingWork(await openLong(ada, long.pageId, 3000), 'Paragraph 1512:')
  const report = `per key: 50 blocks ${JSON.stringify(onShort)}; 3,000 blocks ${JSON.stringify(onLong)}`
  test.info().annotations.push({ type: 'work per key', description: report })
  console.log(`work ${report}`)
  // ProseMirror itself compares every block of the page once per key; that is cheap, but it adds up in this count.
  expect((onLong.calls - onShort.calls) / (3000 - 50)).toBeLessThan(CALLS_PER_BLOCK)
  expect(onLong.restyled).toBeLessThan(onShort.restyled + 50)
  expect(onLong.mutations).toBeLessThan(onShort.mutations + 10)
  expect(onLong.layouts).toBeLessThan(onShort.layouts + 2)
})

test('a change of somebody else on a long page touches only the changed block', async ({ as }) => {
  test.setTimeout(240_000)
  const ada = await as('Ada Admin')
  const ben = await as('Ben Editor')
  const grants = [{ userId: ben.userId, role: 'edit' as const }]
  const receiving = async (title: string, blocks: number, start: string): Promise<Work> => {
    const { pageId } = await sharedPage(ada, grants, title, mixedPage(blocks))
    const a = await openLong(ada, pageId, blocks)
    const b = await openLong(ben, pageId, blocks)
    await caretIn(a, start)
    await caretIn(b, start)
    await b.keyboard.type(' warm up', { delay: 30 })
    await waitForRest(a)
    const own = editorOf(a).getByText(start, { exact: false })
    const before = await texts(a)
    const work = await countWork(a, 10, async (run) => {
      await b.keyboard.type('abcdefghij'[run]!)
      await expect(own).toContainText('abcdefghij'.slice(0, run + 1))
    })
    // Nothing else on the page has changed, and both see the same.
    const after = await texts(a)
    const changes = after.flatMap((each, i) => (each === before[i] ? [] : [[before[i], each]]))
    expect(changes).toEqual([[expect.stringContaining(' warm up'), expect.stringContaining('abcdefghij')]])
    await expect.poll(() => texts(b)).toEqual(after)
    return work
  }
  const onShort = await receiving('Short for two', 50, 'Paragraph 12:')
  const onLong = await receiving('Long for two', 1000, 'Paragraph 512:')
  console.log(`work per change of others: 50 blocks ${JSON.stringify(onShort)}; 1,000 blocks ${JSON.stringify(onLong)}`)
  expect((onLong.calls - onShort.calls) / (1000 - 50)).toBeLessThan(CALLS_PER_BLOCK_OF_OTHERS)
  expect(onLong.restyled).toBeLessThan(onShort.restyled + 100)
  expect(onLong.mutations).toBeLessThan(onShort.mutations + 10)
})

test('a page that nobody touches does nothing', async ({ as }) => {
  test.setTimeout(240_000)
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'At rest', mixedPage(50))
  const page = await openLong(ada, pageId, 50)
  const root = editorOf(page)
  const code = root.getByTestId('code-block').first()
  const diagram = root.getByTestId('mermaid-block').first()
  for (const [block, ready] of [
    [code, code.locator('.shiki').first()],
    [root.getByTestId('callout').first(), root.getByTestId('callout').first()],
    [diagram, diagram.locator('svg[aria-roledescription^="flowchart"]')],
  ] as const) {
    await block.scrollIntoViewIfNeeded()
    await waitForRest(page)
    await expect(ready).toBeVisible()
  }
})

test('every place of a long page can be reached, selected and printed', async ({ as }) => {
  test.setTimeout(240_000)
  const ada = await as('Ada Admin')
  const { pageId } = await sharedPage(ada, [], 'Places', `::toc\n\n${mixedPage(1000)}`)
  const page = await openLong(ada, pageId, 1000)
  const editor = editorOf(page)
  const block = (start: string) =>
    editor.locator('.bn-block-content:not([data-content-type="tableOfContents"])', { hasText: start }).first()
  /** In the window, and still there after the blocks around have got their real height. */
  const isShown = async (start: string) => {
    await expect(block(start)).toBeInViewport()
    await page.waitForTimeout(700)
    await expect(block(start)).toBeInViewport()
  }

  // An entry of the table of contents, then a link to a block.
  await page.getByTestId('toc-entry').filter({ hasText: 'Section 15' }).click()
  await isShown('Section 15')
  const id = await block('Paragraph 912:').evaluate((element) => element.closest('[data-id]')!.getAttribute('data-id'))
  await page.evaluate((hash) => {
    window.location.hash = hash!
  }, id)
  await isShown('Paragraph 912:')

  // The find bar, and the browser's own search.
  await block('Paragraph 912:').click()
  await page.keyboard.press(`${mod}+f`)
  await page.getByTestId('find-input').fill('paragraph 312:')
  await expect(page.getByTestId('find-count')).toContainText('1')
  await isShown('Paragraph 312:')
  await page.keyboard.press('Escape')
  const browserFinds = (text: string) =>
    page.evaluate((wanted) => {
      type Find = (text: string, matchCase: boolean, backwards: boolean, wrap: boolean) => boolean
      return (window as unknown as { find: Find }).find(wanted, false, false, true)
    }, text)
  expect(await browserFinds('Paragraph 712:')).toBe(true)

  // The caret walks through blocks that were not shown yet, and stays in the window.
  await caretIn(page, 'Paragraph 412:')
  const blockOfCaret = () =>
    page.evaluate(() => {
      const anchor = window.getSelection()?.anchorNode
      const element = anchor instanceof Element ? anchor : anchor?.parentElement
      const outer = element?.closest('.bn-block-group > .bn-block-outer')
      const rect = element?.getBoundingClientRect()
      return {
        index: outer ? [...outer.parentElement!.children].indexOf(outer) : -1,
        visible: !!rect && rect.bottom > 0 && rect.top < window.innerHeight,
      }
    })
  let last = await blockOfCaret()
  for (let i = 0; i < 12; i++) {
    for (let k = 0; k < 10; k++) await page.keyboard.press('ArrowDown')
    const now = await blockOfCaret()
    expect(now.index).toBeGreaterThan(last.index)
    expect(now.visible).toBe(true)
    last = now
  }
  expect(last.index).toBeGreaterThan(460)

  // A selection over hundreds of blocks that are outside of the window.
  const count = () => editor.locator('.bn-block-content').count()
  const all = await count()
  await caretIn(page, 'Paragraph 112:')
  await block('Paragraph 812:').scrollIntoViewIfNeeded()
  await block('Paragraph 812:').click({ modifiers: ['Shift'] })
  await page.keyboard.press('Backspace')
  await expect.poll(count).toBeLessThan(all - 650)
  await page.keyboard.press(`${mod}+z`)
  await expect.poll(count).toBe(all)
  await expect(saveState(page)).toHaveAttribute('data-state', 'saved', { timeout: 20_000 })

  // Paper has no window: nothing is left out.
  const leftOut = () =>
    editor
      .locator('.bn-block-outer')
      .evaluateAll(
        (blocks) => blocks.filter((element) => getComputedStyle(element).contentVisibility !== 'visible').length,
      )
  expect(await leftOut()).toBeGreaterThan(500)
  await page.emulateMedia({ media: 'print' })
  expect(await leftOut()).toBe(0)
})

test('switching between long pages does not collect memory', async ({ as }) => {
  test.setTimeout(240_000)
  const ada = await as('Ada Admin')
  const space = await ada.api.createSpace(`Memory ${Date.now()}`)
  const pages = await Promise.all(
    ['First', 'Second'].map((title) => ada.api.createPage(space.id, title, { markdown: mixedPage(600) })),
  )
  const page = await openLong(ada, pages[0]!.id, 600)
  const visit = async (index: number) => {
    const { title } = pages[index]!
    await page.getByRole('treeitem', { name: title, exact: true }).click()
    await expect(page.getByTestId('page-title')).toHaveValue(title)
    await expect.poll(() => editorOf(page).locator('.bn-block-content').count()).toBeGreaterThan(550)
    await caretIn(page, 'Paragraph 12:')
    await page.keyboard.type('x')
  }
  const rounds = async (count: number) => {
    for (let i = 0; i < count; i++) {
      await visit(1)
      await visit(0)
    }
    // Delayed work of the last pages is done.
    await page.waitForTimeout(3000)
    return measureMemory(page)
  }
  const early = await rounds(3)
  const late = await rounds(6)
  console.log(`memory after 6 switches ${JSON.stringify(early)}, after 18 ${JSON.stringify(late)}`)
  // One page that stayed would be some 10,000 nodes; 12 of them are opened in between.
  expect(late.nodes).toBeLessThan(early.nodes + 8000)
  expect(late.listeners).toBeLessThan(early.listeners + 300)
  expect(late.megabytes).toBeLessThan(early.megabytes + 15)
})
