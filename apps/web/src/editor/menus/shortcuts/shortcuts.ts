/** Keyboard shortcuts shown in the overview. `key` names the text under `editor.menus.shortcuts.items`. */
export interface Shortcut {
  key: string
  /** ProseMirror notation (`Mod-Shift-8`), or typed text for Markdown shortcuts. */
  keys: string
  typed?: boolean
}

export interface ShortcutGroup {
  key: string
  shortcuts: Shortcut[]
}

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    key: 'general',
    shortcuts: [
      { key: 'slashMenu', keys: '/', typed: true },
      { key: 'mention', keys: '@', typed: true },
      { key: 'pageLink', keys: '[[', typed: true },
      { key: 'emoji', keys: ':', typed: true },
      { key: 'find', keys: 'Mod-f' },
      { key: 'shortcuts', keys: 'Mod-/' },
      { key: 'toolbar', keys: 'Alt-F10' },
      { key: 'undo', keys: 'Mod-z' },
      { key: 'redo', keys: 'Mod-Shift-z' },
      { key: 'selectAll', keys: 'Mod-a' },
    ],
  },
  {
    key: 'text',
    shortcuts: [
      { key: 'bold', keys: 'Mod-b' },
      { key: 'italic', keys: 'Mod-i' },
      { key: 'underline', keys: 'Mod-u' },
      { key: 'strike', keys: 'Mod-Shift-s' },
      { key: 'code', keys: 'Mod-e' },
      { key: 'link', keys: 'Mod-k' },
      { key: 'lineBreak', keys: 'Shift-Enter' },
    ],
  },
  {
    key: 'blocks',
    shortcuts: [
      { key: 'paragraph', keys: 'Mod-Alt-0' },
      { key: 'heading1', keys: 'Mod-Alt-1' },
      { key: 'heading2', keys: 'Mod-Alt-2' },
      { key: 'heading3', keys: 'Mod-Alt-3' },
      { key: 'numberedList', keys: 'Mod-Shift-7' },
      { key: 'bulletList', keys: 'Mod-Shift-8' },
      { key: 'checkList', keys: 'Mod-Shift-9' },
      { key: 'codeBlock', keys: 'Mod-Alt-c' },
      { key: 'toggleCheck', keys: 'Mod-Enter' },
      { key: 'indent', keys: 'Tab' },
      { key: 'outdent', keys: 'Shift-Tab' },
      { key: 'moveUp', keys: 'Mod-Shift-ArrowUp' },
      { key: 'moveDown', keys: 'Mod-Shift-ArrowDown' },
    ],
  },
  {
    key: 'markdown',
    shortcuts: [
      { key: 'heading1', keys: '# ', typed: true },
      { key: 'heading2', keys: '## ', typed: true },
      { key: 'heading3', keys: '### ', typed: true },
      { key: 'bulletList', keys: '- ', typed: true },
      { key: 'numberedList', keys: '1. ', typed: true },
      { key: 'checkList', keys: '[] ', typed: true },
      { key: 'quote', keys: '> ', typed: true },
      { key: 'codeBlock', keys: '``` ', typed: true },
      { key: 'divider', keys: '---', typed: true },
      { key: 'boldText', keys: '**text**', typed: true },
      { key: 'italicText', keys: '*text*', typed: true },
      { key: 'codeText', keys: '`text`', typed: true },
    ],
  },
]

export const isMac = (platform: string = typeof navigator === 'undefined' ? '' : navigator.platform): boolean =>
  /Mac|iPhone|iPad|iPod/i.test(platform)

const MAC: Record<string, string> = { Mod: '⌘', Shift: '⇧', Alt: '⌥', Ctrl: '⌃', Enter: '↵' }
const OTHER: Record<string, string> = { Mod: 'Ctrl', Shift: 'Shift', Alt: 'Alt', Ctrl: 'Ctrl', Enter: 'Enter' }
const ARROWS: Record<string, string> = { ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' }

/** The keys of a shortcut as people read them on their system, for example `['⌘', '⇧', '8']` or `['Ctrl', 'Shift', '8']`. */
export function shortcutKeys(keys: string, mac: boolean): string[] {
  const names = mac ? MAC : OTHER
  // `Mod-/` ends in a slash, `Mod--` would end in a minus: split only at dashes between keys.
  const parts = keys.length > 1 && keys.endsWith('-') ? [...keys.slice(0, -2).split('-'), '-'] : keys.split('-')
  return parts.map((part) => names[part] ?? ARROWS[part] ?? (part.length === 1 ? part.toUpperCase() : part))
}
