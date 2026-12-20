import { describe, expect, it } from 'vitest'
import { plainText } from '../../src/comments/text.ts'

/** Patterns that backtrack on hostile input must stay fast at the largest size a request may have. */
describe('text helpers on hostile input', () => {
  it('makes the excerpt of a comment of the largest size quickly', () => {
    // CommentBody allows 20,000 characters.
    for (const body of ['*a '.repeat(6_666), `x${' \n'.repeat(9_998)}x`, `x${'\n'.repeat(19_998)}x`]) {
      const started = performance.now()
      plainText(body)
      expect(performance.now() - started).toBeLessThan(50)
    }
  })

  it('still strips Markdown from normal comments', () => {
    expect(plainText('**Bold** and `code` with [a link](https://example.com)\n- item')).toBe(
      'Bold and code with a link item',
    )
  })
})
