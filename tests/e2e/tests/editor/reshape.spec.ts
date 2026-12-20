import type { Page } from '@playwright/test'
import type { SignedIn } from '../../support/fixtures.ts'
import { expect, test } from '../../support/fixtures.ts'
import { blockTexts, converged, editorOf, mod, openPage, reloadEditor, sharedPage } from './editor.ts'

/**
 * One person types a sentence at the speed of a person; in the middle of it somebody else changes the type of the line,
 * nests, unnests or moves it, or an agent moves or replaces it. The caret stays in the line, so the whole sentence is
 * there, in both browsers and after a reload.
 */

const SENTENCE = ' the words of Ada stay in one place'
const WHOLE = `Two:${SENTENCE}`

interface Shape {
  markdown: string
  /** What the other person does, with the caret in the line (or, with `inOne`, in the line above). */
  act: (ben: Page, ada: SignedIn, pageId: string) => Promise<void>
  inOne?: boolean
  /** The blocks at the end, from the top, nested ones after their parent. */
  expected: string[]
  /** The type of the line at the end. */
  type?: string
}

const PLAIN = 'One\n\nTwo:\n\nThree'
const press = (keys: string) => async (ben: Page) => ben.keyboard.press(keys)

interface Read {
  id: string
  checksum: string
  markdown: string
}

/**
 * An agent edits the page through the API, with the block as it has just read it. If the person typed in between, the
 * server refuses the change (the block is stale), and the agent reads it again, as agents do.
 */
const agent =
  (operation: (block: Read) => Record<string, unknown>) => async (_: Page, ada: SignedIn, pageId: string) => {
    for (let attempt = 1; ; attempt++) {
      const content = await ada.api.call<{ blocks: Read[] }>('GET', `/pages/${pageId}/content?format=blocks`)
      const block = content.blocks.find((one) => one.markdown.startsWith('Two:'))!
      try {
        await ada.api.call('POST', `/pages/${pageId}/edits`, { operations: [operation(block)] })
        return
      } catch (error) {
        // On a busy machine somebody who types is often faster than the agent.
        if (attempt === 100 || !String(error).includes('stale_block')) throw error
      }
    }
  }

const SHAPES: Record<string, Shape> = {
  heading: { markdown: PLAIN, act: press(`${mod}+Alt+2`), expected: ['One', WHOLE, 'Three'], type: 'heading' },
  'heading to paragraph': {
    markdown: 'One\n\n## Two:\n\nThree',
    act: press(`${mod}+Alt+0`),
    expected: ['One', WHOLE, 'Three'],
    type: 'paragraph',
  },
  'numbered list': {
    markdown: PLAIN,
    act: press(`${mod}+Shift+7`),
    expected: ['One', WHOLE, 'Three'],
    type: 'numberedListItem',
  },
  'bullet list': {
    markdown: PLAIN,
    act: press(`${mod}+Shift+8`),
    expected: ['One', WHOLE, 'Three'],
    type: 'bulletListItem',
  },
  'to-do': { markdown: PLAIN, act: press(`${mod}+Shift+9`), expected: ['One', WHOLE, 'Three'], type: 'checkListItem' },
  quote: { markdown: PLAIN, act: press(`${mod}+Alt+q`), expected: ['One', WHOLE, 'Three'], type: 'quote' },
  nest: { markdown: '- One\n- Two:\n\nThree', act: press('Tab'), expected: ['One', WHOLE, 'Three'] },
  unnest: { markdown: '- One\n  - Two:\n\nThree', act: press('Shift+Tab'), expected: ['One', WHOLE, 'Three'] },
  'move up': { markdown: PLAIN, act: press(`${mod}+Shift+ArrowUp`), expected: [WHOLE, 'One', 'Three'] },
  'nest the parent': {
    markdown: '- Zero\n- One\n  - Two:\n\nThree',
    act: press('Tab'),
    inOne: true,
    expected: ['Zero', 'One', WHOLE, 'Three'],
  },
  'agent moves it to the top': {
    markdown: PLAIN,
    act: agent((block) => ({ op: 'move', blockId: block.id, after: null })),
    expected: [WHOLE, 'One', 'Three'],
  },
  'agent replaces it with a heading': {
    markdown: PLAIN,
    act: agent(({ id, checksum, markdown }) => ({ op: 'replace', blockId: id, checksum, markdown: `## ${markdown}` })),
    expected: ['One', WHOLE, 'Three'],
    type: 'heading',
  },
}

/** The line that holds "Two:". */
const line = (page: Page) => editorOf(page).locator('.bn-block-content', { hasText: 'Two:' })

for (const [name, shape] of Object.entries(SHAPES))
  test(`the sentence stays whole when somebody else changes its line: ${name}`, async ({ as }) => {
    test.setTimeout(90_000)
    const ada = await as('Ada Admin')
    const ben = await as('Ben Editor')
    const { pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], `Reshape ${name}`, shape.markdown)
    const a = await openPage(ada, pageId)
    const b = await openPage(ben, pageId)
    await line(a).click()
    await a.keyboard.press('End')
    const target = shape.inOne ? editorOf(b).locator('.bn-block-content', { hasText: /^One$/ }) : line(b)
    await target.click()
    await b.keyboard.press('End')

    const typing = a.keyboard.type(SENTENCE, { delay: 45 })
    await b.waitForTimeout(600)
    await shape.act(b, ada, pageId)
    await typing

    const blocks = await converged(a, b)
    const check = (texts: string[]) => expect(texts.filter((text) => text !== '')).toEqual(shape.expected)
    check(blocks)
    if (shape.type) await expect(line(a)).toHaveAttribute('data-content-type', shape.type)
    await reloadEditor(a)
    check(await blockTexts(a))
  })

/** Pressed right after the last letter: within the time in which a browser collects letters for one message. */
const PAIRS: [ada: string, ben: string][] = [
  [`${mod}+Alt+2`, `${mod}+Shift+8`],
  ['Tab', `${mod}+Shift+7`],
  [`${mod}+Shift+8`, 'Tab'],
  ['Tab', 'Tab'],
  [`${mod}+Shift+ArrowUp`, `${mod}+Alt+2`],
]

test('a line is there once when two people type in it and change it at the same moment', async ({ as }) => {
  test.setTimeout(120_000)
  const ada = await as('Ada Admin')
  const ben = await as('Ben Editor')
  const start = `- Zero\n${PAIRS.map((_, index) => `- Line ${index}: [a [b`).join('\n')}`
  const { pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], 'Both reshape', start)
  const a = await openPage(ada, pageId)
  const b = await openPage(ben, pageId)
  for (const [index, keys] of PAIRS.entries()) {
    const both = [a, b] as const
    for (const [who, page] of both.entries()) {
      await editorOf(page)
        .locator('.bn-block-content', { hasText: `Line ${index}:` })
        .click()
      await page.keyboard.press('End')
      // Ada writes behind "[a", Ben at the end.
      if (who === 0) for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft')
    }
    await Promise.all(
      both.map(async (page, who) => {
        await page.keyboard.type(']')
        await page.keyboard.press(keys[who]!)
      }),
    )
    // For some milliseconds both can lack a letter that the server is just putting back.
    for (const page of both)
      await expect
        .poll(async () => (await blockTexts(page)).filter((text) => text.startsWith(`Line ${index}:`)))
        .toEqual([`Line ${index}: [a] [b]`])
  }
  const expected = ['Zero', ...PAIRS.map((_, index) => `Line ${index}: [a] [b]`)]
  await reloadEditor(a)
  expect((await blockTexts(a)).filter((text) => text !== '').sort()).toEqual([...expected].sort())
})
