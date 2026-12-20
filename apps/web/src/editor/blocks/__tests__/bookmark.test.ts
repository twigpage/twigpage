import { describe, expect, it } from 'vitest'
import { hostOf, normaliseBookmarkUrl } from '../bookmark/url.ts'

describe('bookmark addresses', () => {
  it('accepts web addresses and adds https when missing', () => {
    expect(normaliseBookmarkUrl('example.com/a')).toBe('https://example.com/a')
    expect(normaliseBookmarkUrl(' http://example.com ')).toBe('http://example.com/')
    expect(normaliseBookmarkUrl('http://localhost:3000/x')).toBe('http://localhost:3000/x')
  })

  it('refuses other schemes and things that are not addresses', () => {
    expect(normaliseBookmarkUrl('javascript:alert(1)')).toBeNull()
    expect(normaliseBookmarkUrl('ftp://example.com')).toBeNull()
    expect(normaliseBookmarkUrl('hello')).toBeNull()
    expect(normaliseBookmarkUrl('')).toBeNull()
  })

  it('shows the host without www', () => {
    expect(hostOf('https://www.example.com/a')).toBe('example.com')
  })
})

describe('bookmark addresses with ports', () => {
  it('reads host:port without a scheme as a host', () => {
    expect(normaliseBookmarkUrl('localhost:3000/x')).toBe('https://localhost:3000/x')
    expect(normaliseBookmarkUrl('example.com:8080')).toBe('https://example.com:8080/')
  })
})
