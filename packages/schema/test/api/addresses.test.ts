import { describe, expect, it } from 'vitest'
import { idInPageSegment, pageSegment, slugify } from '../../src/api/addresses.ts'

const ID = '0193a5b2-7c41-7d2e-9f3a-1b2c3d4e5f60'
const OTHER = '0190a1b2-aaaa-7bbb-8ccc-ddddeeeeffff'
const HEX = ID.replaceAll('-', '')

describe('the title in an address', () => {
  it('keeps letters and digits and joins words with dashes', () => {
    expect(slugify('Write the onboarding guide')).toBe('write-the-onboarding-guide')
    expect(slugify('  Release 2.4: what’s new?  ')).toBe('release-2-4-what-s-new')
    expect(slugify('Café – Crème brûlée')).toBe('cafe-creme-brulee')
    expect(slugify('Übersicht für Aufträge & Maße')).toBe('uebersicht-fuer-auftraege-masse')
  })

  it('is empty when no letter or digit of the title can be shown', () => {
    expect(slugify('')).toBe('')
    expect(slugify('—  !?')).toBe('')
    expect(slugify('設計メモ')).toBe('')
  })

  it('goes in front of the id', () => {
    expect(pageSegment(ID, 'Team handbook')).toBe(`team-handbook-${ID}`)
  })

  it('is left out for a page without a usable title', () => {
    expect(pageSegment(ID)).toBe(ID)
    expect(pageSegment(ID, null)).toBe(ID)
    expect(pageSegment(ID, '')).toBe(ID)
    expect(pageSegment(ID, '設計メモ')).toBe(ID)
  })

  it('ends at a whole word when the title is long', () => {
    const segment = pageSegment(ID, 'How we plan, build, test and release the software every second week of the month')
    expect(segment).toBe(`how-we-plan-build-test-and-release-the-software-every-second-${ID}`)
    expect(segment.length - ID.length - 1).toBeLessThanOrEqual(60)
  })

  it('cuts one very long word inside', () => {
    const segment = pageSegment(ID, 'x'.repeat(200))
    expect(segment).toBe(`${'x'.repeat(60)}-${ID}`)
  })

  it('never ends in a dash before the id', () => {
    for (let length = 1; length < 90; length++) {
      const segment = pageSegment(ID, `${'ab '.repeat(30)}`.slice(0, length))
      expect(segment).not.toMatch(/--/)
      expect(idInPageSegment(segment)?.id).toBe(ID)
    }
  })
})

describe('the id in an address', () => {
  it('is read from the end, whatever stands in front', () => {
    expect(idInPageSegment(ID)).toEqual({ id: ID, certain: true })
    expect(idInPageSegment(`team-handbook-${ID}`)).toEqual({ id: ID, certain: true })
    expect(idInPageSegment(`an-old-title-${ID}`)).toEqual({ id: ID, certain: true })
    expect(idInPageSegment(`Ünïcode Titel-${ID}`)).toEqual({ id: ID, certain: true })
    expect(idInPageSegment(`100%-${ID.toUpperCase()}`)).toEqual({ id: ID, certain: true })
  })

  it('is the last one when the title holds an id itself', () => {
    expect(idInPageSegment(`import-${OTHER}-${ID}`)?.id).toBe(ID)
    expect(idInPageSegment(pageSegment(ID, `Import ${OTHER}`))?.id).toBe(ID)
    expect(idInPageSegment(pageSegment(ID, HEX))?.id).toBe(ID)
  })

  it('is accepted without dashes, as older addresses have it', () => {
    expect(idInPageSegment(HEX)).toEqual({ id: ID, certain: false })
    expect(idInPageSegment(`team-handbook-${HEX}`)).toEqual({ id: ID, certain: false })
  })

  it('is not found in anything else', () => {
    expect(idInPageSegment('settings')).toBeNull()
    expect(idInPageSegment(`x${HEX}`)).toBeNull()
    expect(idInPageSegment(`x${ID}`)).toBeNull()
    expect(idInPageSegment(HEX.slice(1))).toBeNull()
    expect(idInPageSegment(`${ID}-notes`)).toBeNull()
    expect(idInPageSegment('')).toBeNull()
  })
})
