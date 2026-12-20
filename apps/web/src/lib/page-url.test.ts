import { describe, expect, it } from 'vitest'
import { idFromSegment, pageIdOfPath, pagePath, placeOf } from './page-url.ts'

const UUID = '0193a5b2-7c41-7d2e-9f3a-1b2c3d4e5f60'
const HEX = UUID.replaceAll('-', '')

describe('page addresses', () => {
  it('accepts a plain id', () => {
    expect(idFromSegment(UUID)).toBe(UUID)
    expect(idFromSegment(UUID.toUpperCase())).toBe(UUID)
  })
  it('accepts an id with a title in front, whatever the title is', () => {
    expect(idFromSegment(`team-handbook-${UUID}`)).toBe(UUID)
    expect(idFromSegment(`an-older-title-${UUID}`)).toBe(UUID)
    // A title with a percent sign must not be taken for an encoded address.
    expect(idFromSegment(`100%-sure-${UUID}`)).toBe(UUID)
  })
  it('accepts 32 hex characters with and without a title', () => {
    expect(idFromSegment(HEX)).toBe(UUID)
    expect(idFromSegment(`team-handbook-${HEX}`)).toBe(UUID)
    expect(idFromSegment(`Ünïcode-Titel-${HEX}`)).toBe(UUID)
  })
  it('refuses anything else', () => {
    expect(idFromSegment('settings')).toBeNull()
    expect(idFromSegment(`x${HEX}`)).toBeNull()
    expect(idFromSegment(HEX.slice(1))).toBeNull()
  })
  it('builds paths with the title and a block anchor', () => {
    expect(pagePath(UUID, 'Team handbook')).toBe(`/p/team-handbook-${UUID}`)
    expect(pagePath(UUID, 'Team handbook', 'abc')).toBe(`/p/team-handbook-${UUID}#abc`)
  })
  it('builds paths without a title when none is known', () => {
    expect(pagePath(UUID, null)).toBe(`/p/${UUID}`)
    expect(pagePath(UUID, '')).toBe(`/p/${UUID}`)
    expect(pagePath(UUID, undefined, 'abc')).toBe(`/p/${UUID}#abc`)
  })
  it('finds the page of a path', () => {
    expect(pageIdOfPath(`/p/${UUID}`)).toBe(UUID)
    expect(pageIdOfPath(`/p/team-handbook-${UUID}`)).toBe(UUID)
    expect(pageIdOfPath(`/team-handbook-${HEX}`)).toBe(UUID)
    expect(pageIdOfPath('/settings/tokens')).toBeNull()
    expect(pageIdOfPath('/')).toBeNull()
  })
  it('takes a page with a new title for the same place', () => {
    expect(placeOf(`/p/first-title-${UUID}`)).toBe(placeOf(`/p/second-title-${UUID}`))
    expect(placeOf(`/p/${UUID}`)).toBe(placeOf(`/p/second-title-${UUID}`))
    expect(placeOf(`/p/title-${UUID}`)).not.toBe(placeOf('/p/title-0193a5b2-7c41-7d2e-9f3a-000000000000'))
    expect(placeOf('/settings/tokens')).toBe('/settings/tokens')
  })
})
