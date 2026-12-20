/** Emoji data is bundled with the app (emojibase) and loaded only when a picker opens. Nothing comes from other hosts. */
export interface EmojiEntry {
  emoji: string
  label: string
  tags: string[]
  group: number
}

interface RawEmoji {
  unicode: string
  label: string
  tags?: string[]
  group?: number
  order?: number
}

/** emojibase group numbers; 2 holds skin tone components, which are not offered on their own. */
export const EMOJI_GROUPS: { id: number; key: string }[] = [
  { id: 0, key: 'smileys' },
  { id: 1, key: 'people' },
  { id: 3, key: 'animals' },
  { id: 4, key: 'food' },
  { id: 5, key: 'travel' },
  { id: 6, key: 'activities' },
  { id: 7, key: 'objects' },
  { id: 8, key: 'symbols' },
  { id: 9, key: 'flags' },
]

const cache = new Map<string, Promise<EmojiEntry[]>>()

function prepare(raw: RawEmoji[]): EmojiEntry[] {
  return raw
    .filter((e) => e.group !== undefined && e.group !== 2)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((e) => ({ emoji: e.unicode, label: e.label, tags: e.tags ?? [], group: e.group! }))
}

export function loadEmoji(language: string): Promise<EmojiEntry[]> {
  const lang = language.startsWith('de') ? 'de' : 'en'
  let promise = cache.get(lang)
  if (!promise) {
    const load = lang === 'de' ? import('emojibase-data/de/compact.json') : import('emojibase-data/en/compact.json')
    promise = load.then((module) => prepare(module.default as unknown as RawEmoji[]))
    cache.set(lang, promise)
  }
  return promise
}

/** Matches all words of the query against label and tags, so "red heart" finds ❤️. */
export function searchEmoji(list: EmojiEntry[], query: string): EmojiEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return list
  return list.filter((e) => {
    const haystack = `${e.label} ${e.tags.join(' ')}`.toLowerCase()
    return words.every((w) => haystack.includes(w))
  })
}
