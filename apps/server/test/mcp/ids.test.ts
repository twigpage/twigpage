import { describe, expect, it } from 'vitest'
import { idFrom, onlyId } from '../../src/mcp/define.ts'

const ID = '0193a5b2-7c41-7d2e-9f3a-1b2c3d4e5f60'
const OTHER = '0190a1b2-aaaa-7bbb-8ccc-ddddeeeeffff'
const WIKI = 'https://wiki.example.com'

describe('ids that tools take', () => {
  it('are read from ids and from the forms content has', () => {
    for (const value of [ID, ID.toUpperCase(), ` ${ID} `, `page:${ID}`, `user:${ID}`, ID.replaceAll('-', '')])
      expect(idFrom(value), value).toBe(ID)
  })

  it('are read from page addresses, where the id ends the path', () => {
    for (const address of [
      `${WIKI}/p/${ID}`,
      `${WIKI}/p/team-handbook-${ID}`,
      `${WIKI}/p/an-older-title-${ID}#${OTHER}`,
      `${WIKI}/p/team-handbook-${ID}?view=${OTHER}`,
      // A title may hold something that looks like an id.
      `${WIKI}/p/import-${OTHER}-${ID}`,
      `${WIKI}/p/team-handbook-${ID.replaceAll('-', '')}`,
      `/p/team-handbook-${ID}`,
    ]) {
      expect(idFrom(address), address).toBe(ID)
      if (address.startsWith('http')) expect(onlyId(address), address).toBe(ID)
    }
  })

  it('are read from other addresses as before', () => {
    expect(idFrom(`${WIKI}/api/v1/files/${ID}`)).toBe(ID)
    expect(idFrom(`${WIKI}/p/no-id-here?view=${ID}`)).toBe(ID)
  })

  it('are not seen in names', () => {
    expect(idFrom('Team handbook')).toBeNull()
    expect(onlyId(`Import ${ID}`)).toBeNull()
  })
})
