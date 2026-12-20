import { describe, expect, it } from 'vitest'
import { safeReturnTo } from '../../src/auth/index.ts'

describe('sign-in', () => {
  it('does not turn dot segments into an address of another site', () => {
    for (const evil of [
      '/.//evil.example.com/x',
      '/..//evil.example.com',
      '/a/..//evil.example.com',
      '/%2e//evil.example.com',
      '/%2e%2e//evil.example.com',
      '/./\\evil.example.com',
      '/.%2f/evil.example.com',
    ]) {
      const target = safeReturnTo(evil)
      expect(target.startsWith('//') || target.startsWith('/\\'), `${evil} -> ${target}`).toBe(false)
      expect(new URL(target, 'https://wiki.example.com').origin, evil).toBe('https://wiki.example.com')
    }
  })
})
