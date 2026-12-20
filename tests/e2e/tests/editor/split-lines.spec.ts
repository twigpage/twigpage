import type { Page } from '@playwright/test'
import { expect, test } from '../../support/fixtures.ts'
import { blockTexts, converged, editorOf, openPage, reloadEditor, sharedPage } from './editor.ts'

/**
 * One person types a sentence at the speed of a person; in the middle of it somebody else splits the line or joins it
 * with the one before. The caret goes along with the text, so the whole sentence is there in one place, in both
 * browsers and after a reload.
 */

const SENTENCE = ' words of Ada stay in one place'
const WHOLE = `the${SENTENCE}`

interface Case {
  /** Where the other person has the caret: in which line and how many letters from its start. */
  at: [line: string, letters: number]
  act: (ben: Page) => Promise<void>
  /** How many letters before the end of "Two: the" Ada types; at its end otherwise. */
  beforeEnd?: number
  expected: string[]
}

const press = async (page: Page, key: string, times = 1) => {
  for (let i = 0; i < times; i++) await page.keyboard.press(key)
}

const CASES: Record<string, Case> = {
  'Enter before the place': {
    at: ['Two: the', 4],
    act: (ben) => press(ben, 'Enter'),
    expected: ['One', 'Two:', ` ${WHOLE}`, 'Three'],
  },
  'Enter at the start of the line': {
    at: ['Two: the', 0],
    act: (ben) => press(ben, 'Enter'),
    expected: ['One', `Two: ${WHOLE}`, 'Three'],
  },
  'Enter after the place': {
    at: ['Two: the', 4],
    act: (ben) => press(ben, 'Enter'),
    beforeEnd: 5,
    expected: ['One', `Two${SENTENCE}:`, ' the', 'Three'],
  },
  'Backspace at the start of the line': {
    at: ['Two: the', 0],
    act: (ben) => press(ben, 'Backspace'),
    expected: [`OneTwo: ${WHOLE}`, 'Three'],
  },
  'Delete at the end of the line before': {
    at: ['One', 3],
    act: (ben) => press(ben, 'Delete'),
    expected: [`OneTwo: ${WHOLE}`, 'Three'],
  },
  'deleting from the line before into this one': {
    at: ['One', 2],
    act: async (ben) => {
      await press(ben, 'Shift+ArrowRight', 5)
      await press(ben, 'Delete')
    },
    expected: [`On: ${WHOLE}`, 'Three'],
  },
}

/**
 * Clicks into the line. For 200 ms after it got the focus, the editor takes a caret at the very start of the page for a
 * mistake of the browser and puts it back, so "Home" in the first line has to wait.
 */
async function clickInto(page: Page, text: string): Promise<void> {
  await editorOf(page)
    .locator('.bn-block-content', { hasText: new RegExp(`^${text}`) })
    .click()
  await page.waitForTimeout(300)
}

for (const [name, { at, act, beforeEnd = 0, expected }] of Object.entries(CASES))
  test(`the sentence stays whole when somebody else splits or joins its line: ${name}`, async ({ as }) => {
    test.setTimeout(90_000)
    const ada = await as('Ada Admin')
    const ben = await as('Ben Editor')
    const { pageId } = await sharedPage(
      ada,
      [{ userId: ben.userId, role: 'edit' }],
      `Split ${name}`,
      'One\n\nTwo: the\n\nThree',
    )
    const a = await openPage(ada, pageId)
    const b = await openPage(ben, pageId)
    await clickInto(a, 'Two: the')
    await press(a, 'End')
    await press(a, 'ArrowLeft', beforeEnd)
    await clickInto(b, at[0])
    await press(b, 'Home')
    await press(b, 'ArrowRight', at[1])

    const typing = a.keyboard.type(SENTENCE, { delay: 45 })
    await b.waitForTimeout(600)
    await act(b)
    await typing

    const check = (texts: string[]) => expect(texts.filter((text) => text !== '')).toEqual(expected)
    check(await converged(a, b))
    await reloadEditor(a)
    check(await blockTexts(a))
  })
