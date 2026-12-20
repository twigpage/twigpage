import i18next from 'i18next'
import { initReactI18next } from 'react-i18next'
import de from './de.json' with { type: 'json' }
import en from './en.json' with { type: 'json' }

export const LANGUAGES = ['en', 'de'] as const
export type Language = (typeof LANGUAGES)[number]

/** The browser's preferred language if we have it, for the sign-in page before any setting is known. */
export function browserLanguage(): Language | null {
  for (const tag of navigator.languages ?? [navigator.language]) {
    const base = tag.slice(0, 2).toLowerCase()
    if ((LANGUAGES as readonly string[]).includes(base)) return base as Language
  }
  return null
}

const STORED = 'twigpage.language'
export const rememberLanguage = (language: Language) => localStorage.setItem(STORED, language)
const stored = (): Language | null => {
  const value = localStorage.getItem(STORED)
  return value === 'en' || value === 'de' ? value : null
}

void i18next.use(initReactI18next).init({
  resources: { en: { translation: en }, de: { translation: de } },
  lng: stored() ?? browserLanguage() ?? 'en',
  fallbackLng: 'en',
  interpolation: { escapeValue: false },
  returnNull: false,
})

export async function setLanguage(language: Language): Promise<void> {
  rememberLanguage(language)
  document.documentElement.lang = language
  if (i18next.language !== language) await i18next.changeLanguage(language)
}

export { i18next }
