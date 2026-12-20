import { CODE_LANGUAGES, normaliseLanguage } from '@twigpage/schema/editor'

export interface LanguageOption {
  id: string
  name: string
}

export const ALL_LANGUAGES: LanguageOption[] = Object.entries(CODE_LANGUAGES)
  .map(([id, language]) => ({ id, name: language.name }))
  .sort((a, b) => (a.id === 'text' ? -1 : b.id === 'text' ? 1 : a.name.localeCompare(b.name)))

/**
 * Languages matching what the person typed: exact names and aliases first, then names that start with the text, then
 * names, ids and aliases that contain it.
 */
export function searchLanguages(query: string): LanguageOption[] {
  const q = query.trim().toLowerCase()
  if (!q) return ALL_LANGUAGES
  const rank = (option: LanguageOption): number => {
    const aliases = CODE_LANGUAGES[option.id]?.aliases ?? []
    const name = option.name.toLowerCase()
    if (option.id === q || name === q || aliases.includes(q)) return 0
    if (name.startsWith(q) || option.id.startsWith(q)) return 1
    if (aliases.some((alias) => alias.startsWith(q))) return 2
    if (name.includes(q) || option.id.includes(q) || aliases.some((alias) => alias.includes(q))) return 3
    return -1
  }
  return ALL_LANGUAGES.map((option) => ({ option, rank: rank(option) }))
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.option.name.localeCompare(b.option.name))
    .map((entry) => entry.option)
}

export const languageName = (id: string): string => CODE_LANGUAGES[normaliseLanguage(id)]?.name ?? id
