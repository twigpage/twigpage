import { describe, expect, it } from 'vitest'
import { ALL_LANGUAGES, languageName, searchLanguages } from '../code/languages.ts'

describe('language search', () => {
  it('lists plain text first when nothing is typed', () => {
    expect(searchLanguages('')[0]?.id).toBe('text')
    expect(searchLanguages('   ')).toHaveLength(ALL_LANGUAGES.length)
  })

  it('finds languages by alias and ranks exact matches first', () => {
    expect(searchLanguages('ts')[0]?.id).toBe('typescript')
    expect(searchLanguages('py')[0]?.id).toBe('python')
    expect(searchLanguages('JavaScript')[0]?.id).toBe('javascript')
  })

  it('also matches parts of names and returns nothing for nonsense', () => {
    expect(searchLanguages('script').map((l) => l.id)).toEqual(expect.arrayContaining(['javascript', 'typescript']))
    expect(searchLanguages('zzzz-no-language')).toEqual([])
  })

  it('names languages, also from aliases', () => {
    expect(languageName('ts')).toBe('TypeScript')
    // Unknown languages are shown as plain text, like the shared schema treats them.
    expect(languageName('no-such-language')).toBe('Plain text')
  })
})
