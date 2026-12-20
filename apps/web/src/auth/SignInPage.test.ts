import { SIGN_IN_ERRORS } from '@twigpage/schema/api'
import { describe, expect, it } from 'vitest'
import { signInMessageKey } from './SignInPage.tsx'

describe('signInMessageKey', () => {
  it('has its own text for every error the server can send back', () => {
    const keys = SIGN_IN_ERRORS.map((error) => signInMessageKey(error, null))
    expect(keys).not.toContain(null)
    expect(new Set(keys).size).toBe(SIGN_IN_ERRORS.length)
  })

  it('falls back to a general text, and says nothing without an error', () => {
    expect(signInMessageKey('something_new', null)).toBe('auth.failed')
    expect(signInMessageKey(null, null)).toBeNull()
    expect(signInMessageKey(null, 'signed-out')).toBe('auth.signedOut')
  })
})
