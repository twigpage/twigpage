import type { HighlighterGeneric } from '@shikijs/types'

type Highlighter = HighlighterGeneric<string, string>

/** A piece of code with its colours for both colour schemes, as CSS variables. Offsets count from the start of the code. */
export interface Token {
  from: number
  to: number
  style: string
}

export interface Highlighted {
  /** Colours of the block itself. */
  style: string
  tokens: Token[]
}

const PLAIN = new Set(['', 'text', 'none', 'plaintext', 'txt'])

let loading: Promise<Highlighter> | undefined
let highlighter: Highlighter | undefined
/** Every language Shiki has, with its aliases; known as soon as Shiki is loaded. */
let known: ReadonlySet<string> | undefined
const attempts = new Map<string, Promise<boolean>>()

/** Waits before trying again when loading fails, for example while the connection is gone. */
const RETRY_AFTER_MS = [1000, 5000, 20_000, 60_000]

/**
 * Shiki with the JavaScript regex engine (no WebAssembly). The full bundle keeps every grammar in its own chunk, so a
 * page loads just the languages it shows.
 */
async function createHighlighter(): Promise<Highlighter> {
  const [{ createHighlighter: create, bundledLanguages }, { createJavaScriptRegexEngine }] = await Promise.all([
    import('shiki'),
    import('shiki/engine/javascript'),
  ])
  known = new Set(Object.keys(bundledLanguages))
  return create({
    themes: ['github-light', 'github-dark'],
    langs: [],
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  }) as Promise<Highlighter>
}

/**
 * Loads what a language needs. Returns false if there is nothing to highlight in it, or if it could not be loaded after
 * several attempts; the next call tries again then. All blocks with the same language share one attempt.
 */
export function prepareLanguage(language: string): Promise<boolean> {
  const running = attempts.get(language)
  if (running) return running
  const attempt = loadWithRetries(language).finally(() => attempts.delete(language))
  attempts.set(language, attempt)
  return attempt
}

async function loadWithRetries(language: string): Promise<boolean> {
  for (const wait of [...RETRY_AFTER_MS, null]) {
    try {
      return await load(language)
    } catch (error) {
      if (wait === null) console.error(`Loading the colours for ${language} failed`, error)
      else await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
  return false
}

async function load(language: string): Promise<boolean> {
  if (PLAIN.has(language)) return false
  loading ??= createHighlighter()
  try {
    highlighter = await loading
  } catch (error) {
    loading = undefined
    throw error
  }
  // A language Shiki does not know, from an import for example. The code is shown without colours.
  if (!known?.has(language)) return false
  if (!highlighter.getLoadedLanguages().includes(language))
    await highlighter.loadLanguage(language as Parameters<Highlighter['loadLanguage']>[0])
  return true
}

/** Colours for a piece of code, or null as long as `prepareLanguage` has not finished for the language. */
export function highlight(code: string, language: string): Highlighted | null {
  if (!highlighter?.getLoadedLanguages().includes(language)) return null
  const { tokens, rootStyle } = highlighter.codeToTokens(code, {
    lang: language,
    themes: { light: 'github-light', dark: 'github-dark' },
    defaultColor: false,
  })
  const found: Token[] = []
  for (const line of tokens)
    for (const token of line)
      found.push({ from: token.offset, to: token.offset + token.content.length, style: styleOf(token.htmlStyle) })
  return { style: rootStyle || '', tokens: found }
}

const styleOf = (style: string | Record<string, string> | undefined): string =>
  typeof style === 'string'
    ? style
    : Object.entries(style ?? {})
        .map(([name, value]) => `${name}:${value}`)
        .join(';')
