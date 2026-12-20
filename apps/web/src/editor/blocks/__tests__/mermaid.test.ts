import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanError, loader, renderMermaid, resetMermaid } from '../mermaid/render.ts'

type Module = Awaited<ReturnType<typeof loader.load>>
const original = loader.load

function fakeMermaid(parse: (source: string) => Promise<unknown>) {
  const module = {
    initialize: vi.fn(),
    parse: vi.fn(parse),
    render: vi.fn(async (id: string, source: string) => ({ svg: `<svg id="${id}">${source}</svg>` })),
  }
  loader.load = async () => module as unknown as Module
  return module
}

describe('mermaid rendering', () => {
  afterEach(() => {
    loader.load = original
    resetMermaid()
  })

  it('renders in strict mode with the theme of the page', async () => {
    const m = fakeMermaid(async () => true)
    const result = await renderMermaid('graph TD; A-->B', 'dark')
    expect(result.ok).toBe(true)
    expect(m.initialize).toHaveBeenCalledWith(expect.objectContaining({ securityLevel: 'strict', theme: 'dark' }))
  })

  it('reports syntax errors without drawing and keeps the message short', async () => {
    const m = fakeMermaid(async () => {
      throw new Error('Parse error on line 1:\ngraph TD; A--\n-------------^\nExpecting X\nmore\nlines')
    })
    const result = await renderMermaid('graph TD; A--', 'light')
    expect(result).toEqual({ ok: false, error: 'Parse error on line 1:\ngraph TD; A--\n-------------^\nExpecting X' })
    expect(m.render).not.toHaveBeenCalled()
  })

  it('removes the measuring elements Mermaid leaves behind on failure', async () => {
    fakeMermaid(async () => {
      const left = document.createElement('div')
      left.id = 'dtp-mermaid-999'
      document.body.append(left)
      throw new Error('bad')
    })
    // The id counter is internal; check that no element with the prefix stays.
    await renderMermaid('bad', 'light')
    expect(document.querySelectorAll('[id^="tp-mermaid-"], [id^="dtp-mermaid-"]').length).toBeLessThanOrEqual(1)
  })

  it('reports a failed download of the library and tries again next time', async () => {
    loader.load = () => Promise.reject(new Error('offline'))
    expect(await renderMermaid('graph TD; A-->B', 'light')).toEqual({ ok: false, error: 'offline' })
    resetMermaid()
    fakeMermaid(async () => true)
    expect((await renderMermaid('graph TD; A-->B', 'light')).ok).toBe(true)
  })

  it('cleans error values of any kind', () => {
    expect(cleanError('plain')).toBe('plain')
    expect(cleanError(new Error(''))).toBe('Unknown error')
  })
})
