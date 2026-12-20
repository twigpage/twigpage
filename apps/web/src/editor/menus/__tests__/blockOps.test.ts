import { describe, expect, it } from 'vitest'
import { targetBlockIds, withoutIds } from '../side/blockOps.ts'

describe('side menu block operations', () => {
  it('copies blocks without ids, also of the children', () => {
    const block = {
      id: 'a',
      type: 'toggleListItem',
      content: 'x',
      children: [{ id: 'b', type: 'paragraph', children: [] }],
    }
    expect(withoutIds(block)).toEqual({
      type: 'toggleListItem',
      content: 'x',
      children: [{ type: 'paragraph', children: [] }],
    })
  })

  it('acts on the whole selection only when the handle belongs to it', () => {
    expect(targetBlockIds('b', ['a', 'b', 'c'])).toEqual(['a', 'b', 'c'])
    expect(targetBlockIds('x', ['a', 'b'])).toEqual(['x'])
    expect(targetBlockIds('x', undefined)).toEqual(['x'])
  })
})
