import { describe, expect, it } from 'vitest'
import { pageTarget } from '../../src/publishing/links.ts'

const ID = '0193a5b2-7c41-7d2e-9f3a-1b2c3d4e5f60'
const OTHER = '0190a1b2-aaaa-7bbb-8ccc-ddddeeeeffff'
const WIKI = 'https://wiki.example.com'

describe('addresses that lead to a page of the wiki', () => {
  it('are recognised in every form content may hold', () => {
    for (const address of [
      `tp-page:${ID}`,
      `page:${ID}`,
      `/p/${ID}`,
      `${WIKI}/p/${ID}`,
      `${WIKI}/p/team-handbook-${ID}`,
      `/p/team-handbook-${ID}/`,
      `http://wiki.example.com/p/an-older-title-${ID}?view=${OTHER}`,
      `${WIKI}/p/team-handbook-${ID.replaceAll('-', '')}`,
      `${WIKI}/p/import-${OTHER}-${ID}`,
    ])
      expect(pageTarget(address, WIKI), address).toEqual({ pageId: ID, blockId: null })
  })

  it('keep the block they point to', () => {
    expect(pageTarget(`${WIKI}/p/team-handbook-${ID}#intro`, WIKI)).toEqual({ pageId: ID, blockId: 'intro' })
    expect(pageTarget(`tp-page:${ID}#intro`, WIKI)).toEqual({ pageId: ID, blockId: 'intro' })
  })

  it('work below a path of the wiki', () => {
    expect(pageTarget(`${WIKI}/wiki/p/team-handbook-${ID}`, `${WIKI}/wiki/`)).toEqual({ pageId: ID, blockId: null })
  })

  it('are not seen in other addresses', () => {
    for (const address of [
      `https://elsewhere.example.com/p/team-handbook-${ID}`,
      `${WIKI}/p/team-handbook`,
      `${WIKI}/p/${ID}-notes`,
      `${WIKI}/files/${ID}`,
      `${WIKI}/p/team-handbook-${ID}/history`,
      'mailto:someone@example.com',
    ])
      expect(pageTarget(address, WIKI), address).toBeNull()
  })
})
