import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const loadLanguage = vi.fn<(language: string) => Promise<void>>()
let loaded: string[] = []

vi.mock('shiki', () => ({
  bundledLanguages: { python: null, rust: null },
  createHighlighter: async () => ({
    getLoadedLanguages: () => loaded,
    loadLanguage: async (language: string) => {
      await loadLanguage(language)
      loaded.push(language)
    },
  }),
}))

describe('loading the colours of a language', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.resetModules()
    loaded = []
    loadLanguage.mockReset().mockResolvedValue()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('is done once for all blocks that ask at the same time', async () => {
    const { prepareLanguage } = await import('./highlighter.ts')
    expect(await Promise.all([1, 2, 3].map(() => prepareLanguage('python')))).toEqual([true, true, true])
    expect(await prepareLanguage('python')).toBe(true)
    expect(loadLanguage).toHaveBeenCalledTimes(1)
  })

  it('asks for nothing when there is nothing to highlight', async () => {
    const { prepareLanguage } = await import('./highlighter.ts')
    expect(await prepareLanguage('text')).toBe(false)
    expect(await prepareLanguage('no-such-language')).toBe(false)
    expect(loadLanguage).not.toHaveBeenCalled()
  })

  it('is tried again when the connection was gone for a moment', async () => {
    const { prepareLanguage } = await import('./highlighter.ts')
    loadLanguage.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(new TypeError('again'))
    const ready = prepareLanguage('rust')
    await vi.advanceTimersByTimeAsync(6000)
    expect(await ready).toBe(true)
    expect(loadLanguage).toHaveBeenCalledTimes(3)
  })

  it('gives up after a while, and a later block starts anew', async () => {
    const { prepareLanguage } = await import('./highlighter.ts')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    loadLanguage.mockRejectedValue(new TypeError('Failed to fetch'))
    const ready = prepareLanguage('rust')
    await vi.advanceTimersByTimeAsync(90_000)
    expect(await ready).toBe(false)
    expect(logged).toHaveBeenCalledTimes(1)
    loadLanguage.mockResolvedValue()
    expect(await prepareLanguage('rust')).toBe(true)
  })
})
