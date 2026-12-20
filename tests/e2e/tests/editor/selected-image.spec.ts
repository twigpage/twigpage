import { expect, test } from '../../support/fixtures.ts'
import { blockOfType, converged, editorOf, openPage, picture, reloadEditor, sharedPage } from './editor.ts'

/**
 * One person has a picture selected when somebody else moves it. It stays the selected one: the next key removes it and
 * not the picture that is in its place now.
 */

const NAMES = ['first', 'mine', 'last']

for (const way of ['another person', 'an agent'] as const)
  test(`a selected picture stays selected when ${way} moves it`, async ({ as }) => {
    const ada = await as('Ada Admin')
    const ben = await as('Ben Editor')
    const { pageId } = await sharedPage(ada, [{ userId: ben.userId, role: 'edit' }], `Pictures ${way}`, 'One')
    const pictures: string[] = []
    for (const name of NAMES) {
      const ref = await ada.api.upload(pageId, { name: `${name}.png`, mimeType: 'image/png', buffer: picture })
      pictures.push(`![${name}](${ref})`)
    }
    await ada.api.call('POST', `/pages/${pageId}/edits`, {
      operations: [{ op: 'append', markdown: [...pictures, 'Two'].join('\n\n') }],
    })
    const a = await openPage(ada, pageId)
    const b = await openPage(ben, pageId)
    const images = blockOfType(a, 'image')
    await expect(images).toHaveCount(3)
    await images.nth(1).locator('img').click()
    // The class is on the element around the block or on the block itself.
    const selected = editorOf(a).locator('.ProseMirror-selectednode')
    const isMine = async () => {
      await expect(selected).toHaveCount(1)
      await expect(selected.locator('xpath=descendant-or-self::*[@data-caption]')).toHaveAttribute(
        'data-caption',
        'mine',
      )
    }
    await isMine()

    if (way === 'an agent') {
      const { blocks } = await ada.api.call<{ blocks: { id: string; markdown: string }[] }>(
        'GET',
        `/pages/${pageId}/content?format=blocks`,
      )
      const blockId = blocks.find((block) => block.markdown.startsWith('![mine]'))!.id
      await ada.api.call('POST', `/pages/${pageId}/edits`, { operations: [{ op: 'move', blockId, after: null }] })
    } else {
      await blockOfType(b, 'image').nth(1).locator('img').click()
      await b.keyboard.press('Control+Shift+ArrowUp')
    }
    const captions = async () => {
      const { markdown } = await ada.api.call<{ markdown: string }>('GET', `/pages/${pageId}/content?format=markdown`)
      return [...markdown.matchAll(/!\[(\w+)/g)].map(([, name]) => name)
    }
    await expect.poll(captions).toEqual(['mine', 'first', 'last'])
    await isMine()

    await a.keyboard.press('Delete')
    await expect(images).toHaveCount(2)
    await reloadEditor(a)
    expect(await captions()).toEqual(['first', 'last'])
    await converged(a, b)
  })
