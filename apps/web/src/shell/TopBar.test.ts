import { describe, expect, it } from 'vitest'
import { splitCrumbs } from './TopBar.tsx'

describe('splitCrumbs', () => {
  const path = ['Space', 'A', 'B', 'C', 'D', 'Page']

  it('shows a short path completely', () => {
    expect(splitCrumbs(path.slice(0, 4), false)).toEqual({ first: ['Space', 'A', 'B', 'C'], hidden: [], rest: [] })
  })

  it('keeps the space, the parent and the page of a deep path, the rest goes into the menu', () => {
    expect(splitCrumbs(path, false)).toEqual({ first: ['Space'], hidden: ['A', 'B', 'C'], rest: ['D', 'Page'] })
  })

  it('shows only the page itself on a phone', () => {
    expect(splitCrumbs(path.slice(0, 3), true)).toEqual({ first: [], hidden: ['Space', 'A'], rest: ['B'] })
    expect(splitCrumbs(['Settings'], true)).toEqual({ first: [], hidden: [], rest: ['Settings'] })
  })
})
