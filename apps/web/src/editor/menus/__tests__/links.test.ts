import { describe, expect, it } from 'vitest'
import { isValidLink, ownPageFromUrl } from '../link/links.ts'

const ID = '0b7f2c1e-8d4a-4c3b-9e2f-1a2b3c4d5e6f'
const ORIGIN = 'https://wiki.example.com'

describe('link validation', () => {
  it('allows web, mail and phone addresses and paths inside the app', () => {
    for (const href of [
      'https://example.com/a',
      'http://example.com',
      'mailto:a@example.com',
      'tel:+4912345',
      '/p/x',
      '#block',
    ])
      expect(isValidLink(href), href).toBe(true)
  })

  it('refuses addresses that could run code and empty ones', () => {
    for (const href of [
      'javascript:alert(1)',
      ' JavaScript:alert(1)',
      'data:text/html,<b>x</b>',
      'vbscript:x',
      '',
      '//evil.example.com',
      'tp-page:nope',
    ])
      expect(isValidLink(href), href).toBe(false)
  })

  it('allows references to our own pages', () => {
    expect(isValidLink(`tp-page:${ID}`)).toBe(true)
  })
})

describe('own page detection', () => {
  it('recognises full addresses, paths and references', () => {
    expect(ownPageFromUrl(`${ORIGIN}/p/${ID}`, ORIGIN)).toEqual({ pageId: ID, blockId: null })
    expect(ownPageFromUrl(`/p/${ID}#block-1`, ORIGIN)).toEqual({ pageId: ID, blockId: 'block-1' })
    expect(ownPageFromUrl(`tp-page:${ID}`, ORIGIN)).toEqual({ pageId: ID, blockId: null })
  })

  it('recognises readable segments with the id at the end', () => {
    expect(ownPageFromUrl(`${ORIGIN}/p/release-notes-${ID.replace(/-/g, '')}`, ORIGIN)?.pageId).toBe(ID)
  })

  it('recognises an address as people copy it, with the title in front of the id', () => {
    expect(ownPageFromUrl(`${ORIGIN}/p/release-notes-${ID}`, ORIGIN)).toEqual({ pageId: ID, blockId: null })
    expect(ownPageFromUrl(`${ORIGIN}/p/release-notes-${ID}?view=v1#block-1`, ORIGIN)).toEqual({
      pageId: ID,
      blockId: 'block-1',
    })
    // The title is not looked at: it may be an older one, or hold what a browser writes with percent signs.
    expect(ownPageFromUrl(`/p/notes-of-last-year-${ID}`, ORIGIN)?.pageId).toBe(ID)
    expect(ownPageFromUrl(`${ORIGIN}/p/100%25-%C3%BCber-${ID}`, ORIGIN)?.pageId).toBe(ID)
  })

  it('ignores other sites, other paths and plain words', () => {
    expect(ownPageFromUrl(`https://other.example.com/p/${ID}`, ORIGIN)).toBeNull()
    expect(ownPageFromUrl(`${ORIGIN}/spaces/${ID}`, ORIGIN)).toBeNull()
    expect(ownPageFromUrl('notes', ORIGIN)).toBeNull()
    expect(ownPageFromUrl(`${ORIGIN}/p/not-an-id`, ORIGIN)).toBeNull()
  })
})
