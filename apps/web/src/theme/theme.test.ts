import { describe, expect, it } from 'vitest'
import { accentOnDark, accentShades, contrast } from './theme.ts'

describe('accentShades', () => {
  it('keeps the given colour at Mantine index 6 and gets lighter towards 0', () => {
    const shades = accentShades('#2f9e44')
    expect(shades).toHaveLength(10)
    expect(shades[6]).toBe('#2f9e44')
    const brightness = (hex: string) => [1, 3, 5].reduce((sum, i) => sum + Number.parseInt(hex.slice(i, i + 2), 16), 0)
    for (let i = 1; i < shades.length; i++) expect(brightness(shades[i]!)).toBeLessThan(brightness(shades[i - 1]!))
  })

  it('falls back to the default accent for missing or invalid values', () => {
    expect(accentShades(null)).toEqual(accentShades('#4263eb'))
    expect(accentShades('red')).toEqual(accentShades('#4263eb'))
  })
})

describe('accentOnDark', () => {
  it.each(['#4263eb', '#2f9e44', '#1a1a66', '#000000', '#ffd43b', '#c92a2a'])(
    'stands out and can be read for %s',
    (hex) => {
      const body = '#242424'
      const { tint, hover, text, line } = accentOnDark(accentShades(hex), body)
      expect(contrast(line, body)).toBeGreaterThanOrEqual(3)
      expect(contrast(text, tint)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(text, hover)).toBeGreaterThanOrEqual(4.5)
      expect(contrast('#a0a0a0', tint)).toBeGreaterThanOrEqual(4.5)
    },
  )
})
