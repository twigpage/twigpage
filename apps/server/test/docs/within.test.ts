import { expect, it } from 'vitest'
import { isWithin } from '../../src/docs/within.ts'

it.each([
  ['', ''],
  ['', 'something'],
  ['one two', 'one two'],
  ['one two', 'one and two'],
  ['one two', 'one two three'],
  // Somebody was typing the last word, or a word in the middle, when the copy was made.
  ['one tw', 'one two'],
  ['on two', 'one two'],
  ['an', 'and an'],
  ['Straße, ja', 'Die Straße, ja!'],
  ['\u{e001}one\u0003\u{e001}two\u0003', '\u{e001}one\u0003\u{e001}two and more\u0003'],
])('%j is within %j', (small, large) => {
  expect(isWithin(small, large)).toBe(true)
})

it.each([
  ['something', ''],
  // The letters are there in this order, the word is not.
  ['an', 'plain text'],
  ['line q_0q', 'line q_10q'],
  ['line two', 'line to do, we know'],
  ['one two', 'two one'],
  ['one one', 'one two'],
  // Two words that are only begun: one of them may be a word of its own.
  ['on tw', 'one two'],
  ['one!', 'one'],
  ['one\u0003two\u0003', 'one two\u0003'],
])('%j is not within %j', (small, large) => {
  expect(isWithin(small, large)).toBe(false)
})
