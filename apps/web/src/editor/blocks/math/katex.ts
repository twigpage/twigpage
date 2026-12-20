/** KaTeX (MIT) is loaded with its styles on first use. */
export type MathResult = { ok: true; html: string } | { ok: false; error: string }

type Katex = typeof import('katex')['default']
let loading: Promise<Katex> | null = null

export const katexLoader = {
  load: async (): Promise<Katex> => {
    const [module] = await Promise.all([import('katex'), import('katex/dist/katex.min.css')])
    return module.default
  },
}

export function loadKatex(): Promise<Katex> {
  loading ??= katexLoader.load().catch((error: unknown) => {
    loading = null
    throw error
  })
  return loading
}

export function renderMath(katex: Katex, source: string, displayMode: boolean): MathResult {
  try {
    // `trust: false` keeps \href, \url and HTML extensions out; nothing in a formula can load or run anything.
    const html = katex.renderToString(source, { displayMode, throwOnError: true, trust: false, strict: 'ignore' })
    return { ok: true, html }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, error: message.replace(/^KaTeX parse error:\s*/, '') }
  }
}
