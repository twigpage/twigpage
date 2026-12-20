import { describe, expect, test } from 'vitest'
import { normaliseId, parseAddress } from '../../src/notion/ids.ts'

const ID = '0b5a6b4e-1c2d-4e3f-8a9b-0c1d2e3f4a5b'
const PLAIN = ID.replaceAll('-', '')
const BLOCK = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

describe('source ids and addresses', () => {
  test('ids with and without dashes are the same', () => {
    expect(normaliseId(PLAIN)).toBe(ID)
    expect(normaliseId(ID.toUpperCase())).toBe(ID)
    expect(normaliseId('not-an-id')).toBeNull()
  })

  test.each([
    [PLAIN, ID, null],
    [ID, ID, null],
    [`https://www.notion.so/${PLAIN}`, ID, null],
    [`https://www.notion.so/workspace-name/Some-Title-${PLAIN}`, ID, null],
    [`https://www.notion.so/workspace-name/Some-Title-${PLAIN}?pvs=4`, ID, null],
    [`https://app.notion.com/p/Title-${PLAIN}#${BLOCK.replaceAll('-', '')}`, ID, BLOCK],
    [`https://www.notion.so/${ID}#${BLOCK}`, ID, BLOCK],
    [`/Title-${PLAIN}`, ID, null],
    [`/${PLAIN}#${BLOCK.replaceAll('-', '')}`, ID, BLOCK],
    [`https://www.notion.so/${PLAIN}?v=${BLOCK.replaceAll('-', '')}`, ID, null],
    [`https://www.notion.so/${BLOCK.replaceAll('-', '')}?p=${PLAIN}&pm=s`, ID, null],
    [`https://team.notion.site/Public-Page-${PLAIN}`, ID, null],
    [`www.notion.so/${PLAIN}`, ID, null],
  ])('reads %s', (input, id, blockId) => {
    expect(parseAddress(input)).toEqual({ id, blockId })
  })

  test.each([
    'https://example.com/page-0b5a6b4e1c2d4e3f8a9b0c1d2e3f4a5b',
    'mailto:someone@example.com',
    'https://www.notion.so/no-id-here',
    'javascript:alert(1)',
    '',
  ])('ignores %s', (input) => {
    expect(parseAddress(input)).toBeNull()
  })
})
