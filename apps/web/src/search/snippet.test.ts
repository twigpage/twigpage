import { describe, expect, it } from 'vitest'
import { parseSnippet } from './snippet.tsx'

describe('search snippets', () => {
  it('marks the matches', () => {
    expect(parseSnippet('a <<b>> c <<d>>')).toEqual([
      { text: 'a ', match: false },
      { text: 'b', match: true },
      { text: ' c ', match: false },
      { text: 'd', match: true },
    ])
  })
  it('keeps HTML as text and tolerates broken markers', () => {
    expect(parseSnippet('<b>x</b> <<y')).toEqual([{ text: '<b>x</b> <<y', match: false }])
    expect(parseSnippet('')).toEqual([])
  })
})
