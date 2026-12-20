/**
 * Renders Mermaid diagrams. Mermaid is large, so it is loaded on first use. It also keeps global state (the
 * configuration and temporary elements), so renderings run one after the other.
 */
export type MermaidTheme = 'light' | 'dark'
export type MermaidResult = { ok: true; svg: string } | { ok: false; error: string }

type MermaidModule = typeof import('mermaid')['default']

let loading: Promise<MermaidModule> | null = null
let queue: Promise<unknown> = Promise.resolve()
let counter = 0
/** The theme Mermaid is configured for; configuring copies all of its settings, which takes as long as a small diagram. */
let configured: MermaidTheme | null = null
const cache = new Map<string, MermaidResult>()
const MAX_CACHE = 100

/** Can be replaced in tests. */
export const loader = { load: async (): Promise<MermaidModule> => (await import('mermaid')).default }

function mermaid(): Promise<MermaidModule> {
  loading ??= loader.load().catch((error: unknown) => {
    loading = null
    throw error
  })
  return loading
}

/** The first line of Mermaid's message is the useful part; the rest repeats the source with markers. */
export function cleanError(error: unknown): string {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : String(error)
  const lines = text
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean)
  return lines.slice(0, 4).join('\n') || 'Unknown error'
}

export function renderMermaid(source: string, theme: MermaidTheme): Promise<MermaidResult> {
  const key = `${theme}\u0000${source}`
  const known = cache.get(key)
  if (known) return Promise.resolve(known)
  const run = queue.then(async (): Promise<MermaidResult> => {
    let result: MermaidResult
    const id = `tp-mermaid-${++counter}`
    try {
      const m = await mermaid()
      if (configured !== theme) {
        m.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: theme === 'dark' ? 'dark' : 'default',
          fontFamily: 'inherit',
        })
        configured = theme
      }
      // `parse` reports syntax errors without leaving an error diagram in the page.
      await m.parse(source)
      const { svg } = await m.render(id, source)
      result = { ok: true, svg }
    } catch (error) {
      result = { ok: false, error: cleanError(error) }
    } finally {
      // Mermaid leaves its measuring element behind when rendering fails.
      document.getElementById(id)?.remove()
      document.getElementById(`d${id}`)?.remove()
    }
    if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string)
    cache.set(key, result)
    return result
  })
  queue = run.catch(() => undefined)
  return run
}

/** Forgets rendered diagrams and the loaded library. For tests, which swap the loader. */
export function resetMermaid(): void {
  cache.clear()
  loading = null
  configured = null
}
