import { describe, expect, test } from 'vitest'
import { findCredentials } from '../../src/common/credentials.ts'

describe('suspected credentials', () => {
  test.each([
    ['-----BEGIN RSA PRIVATE KEY-----\nMIIB...', 'private key'],
    ['-----BEGIN OPENSSH PRIVATE KEY-----', 'private key'],
    ['AKIAABCDEFGHIJKLMNOP', 'cloud access key'],
    ['ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'code hosting token'],
    ['glpat-abcdefghij0123456789', 'code hosting token'],
    ['xoxb-1234567890-abcdefghij', 'chat token'],
    ['sk_live_abcdefghij0123456789', 'payment key'],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop', 'signed token'],
    ['postgres://app:pa55word@db.example.com/app', 'password in address'],
    ['password: hunter2isweak', 'password'],
    ['Passwort = Sommer2030!', 'password'],
    ['api_key = 9f8e7d6c5b4a39281706', 'secret or token'],
  ])('finds %s', (text, kind) => {
    expect(findCredentials(text)).toContain(kind)
  })

  test.each([
    'The password is stored in the vault.',
    'password: <your password>',
    'password: ********',
    'Set PASSWORD=$DB_PASSWORD',
    'postgres://app:$SECRET@db.example.com/app',
    'token: see the wiki',
    'https://example.com/a/b',
    'We rotate every API key each quarter.',
  ])('does not report %s', (text) => {
    expect(findCredentials(text)).toEqual([])
  })

  test('names kinds, never values', () => {
    const kinds = findCredentials('password: hunter2isweak and AKIAABCDEFGHIJKLMNOP')
    expect(kinds.join(' ')).not.toMatch(/hunter2|AKIA/)
  })
})
