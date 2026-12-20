import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFlag, writeFlag } from '../shared/storage.ts'

describe('per-person block preferences', () => {
  afterEach(() => {
    window.localStorage.clear()
    vi.restoreAllMocks()
  })

  it('stores a choice per block and forgets it when back at the default', () => {
    expect(readFlag('wrap', 'a')).toBe(false)
    writeFlag('wrap', 'a', true)
    expect(readFlag('wrap', 'a')).toBe(true)
    expect(readFlag('wrap', 'b')).toBe(false)
    writeFlag('wrap', 'a', false)
    expect(window.localStorage.length).toBe(0)
  })

  it('keeps a closed state when the default is open', () => {
    writeFlag('open', 'x', false, true)
    expect(readFlag('open', 'x', true)).toBe(false)
  })

  it('falls back to the default when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError')
    })
    expect(() => writeFlag('wrap', 'a', true)).not.toThrow()
    expect(readFlag('wrap', 'a', true)).toBe(true)
  })
})
