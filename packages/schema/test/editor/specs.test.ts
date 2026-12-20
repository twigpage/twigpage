import { expect, it } from 'vitest'
import { createTwigpageSchema, isWithoutText } from '../../src/editor/index.ts'

it('knows which blocks hold no text', () => {
  const blocks = Object.entries(createTwigpageSchema().blockSchema as Record<string, { content: string }>)
  for (const [name, { content }] of blocks) expect(isWithoutText(name), name).toBe(content === 'none')
  expect(['image', 'databaseView', 'divider', 'bookmark'].every(isWithoutText)).toBe(true)
  expect(['paragraph', 'table', 'codeBlock', 'no such type'].some(isWithoutText)).toBe(false)
})
