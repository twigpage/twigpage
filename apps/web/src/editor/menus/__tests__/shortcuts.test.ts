import { describe, expect, it } from 'vitest'
import de from '../../../i18n/de.json' with { type: 'json' }
import en from '../../../i18n/en.json' with { type: 'json' }
import { isMac, SHORTCUT_GROUPS, shortcutKeys } from '../shortcuts/shortcuts.ts'

describe('shortcut labels', () => {
  it('uses symbols on Apple systems', () => {
    expect(shortcutKeys('Mod-Shift-8', true)).toEqual(['⌘', '⇧', '8'])
    expect(shortcutKeys('Mod-Alt-c', true)).toEqual(['⌘', '⌥', 'C'])
  })

  it('uses key names elsewhere', () => {
    expect(shortcutKeys('Mod-Shift-8', false)).toEqual(['Ctrl', 'Shift', '8'])
    expect(shortcutKeys('Shift-Mod-ArrowUp', false)).toEqual(['Shift', 'Ctrl', '↑'])
    expect(shortcutKeys('Enter', false)).toEqual(['Enter'])
  })

  it('keeps a slash or minus at the end as a key', () => {
    expect(shortcutKeys('Mod-/', false)).toEqual(['Ctrl', '/'])
    expect(shortcutKeys('Mod--', true)).toEqual(['⌘', '-'])
  })

  it('detects the platform', () => {
    expect(isMac('MacIntel')).toBe(true)
    expect(isMac('iPhone')).toBe(true)
    expect(isMac('Win32')).toBe(false)
    expect(isMac('Linux x86_64')).toBe(false)
  })

  it('has unique keys and a text in both languages for every shortcut', () => {
    for (const group of SHORTCUT_GROUPS) {
      const keys = group.shortcuts.map((shortcut) => shortcut.key)
      expect(new Set(keys).size, group.key).toBe(keys.length)
      for (const texts of [en, de]) {
        const shortcuts = texts.editor.menus.shortcuts as {
          groups: Record<string, string>
          items: Record<string, string>
        }
        expect(shortcuts.groups[group.key], group.key).toBeTruthy()
        for (const key of keys) expect(shortcuts.items[key], key).toBeTruthy()
      }
    }
  })
})
