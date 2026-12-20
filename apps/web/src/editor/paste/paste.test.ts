import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanPastedHtml } from './cleanHtml.ts'
import { pastedPageTarget } from './pasteHandler.ts'
import { cleanedTransfer } from './transfer.ts'

const ORIGIN = 'https://wiki.example.com'
const ID = '0b7f2c1e-8d4a-4c3b-9e2f-1a2b3c4d5e6f'
const body = (html: string) => new DOMParser().parseFromString(cleanPastedHtml(html, ORIGIN), 'text/html').body

describe('pasted HTML clean-up', () => {
  it('drops scripts, styles, frames and forms with their content', () => {
    const result = body(
      '<p>Keep</p><script>alert(1)</script><style>p{}</style><iframe src="x"></iframe><form><input value="x"><button>Go</button></form>',
    )
    expect(result.innerHTML).toBe('<p>Keep</p>')
  })

  it('removes event handlers and comments', () => {
    const result = body('<!-- note --><p onclick="steal()" onmouseover="x()" class="a">Text</p>')
    expect(result.innerHTML).toBe('<p class="a">Text</p>')
  })

  it('keeps the text of links the editor would refuse', () => {
    const result = body('<p><a href="javascript:alert(1)">click</a> <a href="https://example.com">ok</a></p>')
    expect(result.innerHTML).toBe('<p>click <a href="https://example.com">ok</a></p>')
  })

  it('turns images of other sites into links and keeps own images', () => {
    const result = body(
      `<img src="https://cdn.example.org/pics/chart.png"><img src="https://cdn.example.org/a.png" alt="Sales"><img src="${ORIGIN}/api/v1/files/1">`,
    )
    expect(result.innerHTML).toBe(
      `<a href="https://cdn.example.org/pics/chart.png">chart.png</a><a href="https://cdn.example.org/a.png">Sales</a><img src="${ORIGIN}/api/v1/files/1">`,
    )
  })

  it('keeps the description of embedded images and drops images without one', () => {
    expect(
      body('<img src="data:image/png;base64,AAAA" alt="Logo"><img src="data:image/png;base64,AAAA">').innerHTML,
    ).toBe('Logo')
  })

  it('keeps task list checkboxes and Office markers', () => {
    const html =
      '<ul><li><input type="checkbox" checked>Done</li></ul><p class="MsoListParagraph" style="mso-list:l0 level1 lfo1">x</p>'
    expect(body(html).innerHTML).toContain('type="checkbox"')
    expect(body(html).innerHTML).toContain('mso-list:l0 level1 lfo1')
  })
})

describe('pasted page addresses', () => {
  it('recognises one address of our own pages', () => {
    expect(pastedPageTarget(` ${ORIGIN}/p/${ID}#b1 \n`, ORIGIN)).toEqual({ pageId: ID, blockId: 'b1' })
  })

  it('ignores text around the address and other sites', () => {
    expect(pastedPageTarget(`see ${ORIGIN}/p/${ID}`, ORIGIN)).toBeNull()
    expect(pastedPageTarget(`https://other.example.com/p/${ID}`, ORIGIN)).toBeNull()
    expect(pastedPageTarget('', ORIGIN)).toBeNull()
  })
})

describe('what is taken from a clipboard or a drop', () => {
  /** The parts of the browser's class that are used; the test environment has none. */
  class Transfer {
    readonly texts = new Map<string, string>()
    readonly files: File[] = []
    readonly items = { add: (file: File) => this.files.push(file) }
    get types() {
      return [...this.texts.keys(), ...(this.files.length > 0 ? ['Files'] : [])]
    }
    getData(type: string) {
      return this.texts.get(type) ?? ''
    }
    setData(type: string, value: string) {
      this.texts.set(type, value)
    }
  }
  beforeAll(() => void vi.stubGlobal('DataTransfer', Transfer))
  afterAll(() => void vi.unstubAllGlobals())

  const picture = new File([new Uint8Array(3)], 'chart.png', { type: 'image/png' })
  const take = (texts: Record<string, string>, ...files: File[]) => {
    const data = new Transfer()
    for (const [type, value] of Object.entries(texts)) data.setData(type, value)
    data.files.push(...files)
    const cleaned = cleanedTransfer(data as unknown as DataTransfer, ORIGIN)
    return cleaned && { ...cleaned, data: cleaned.data as unknown as Transfer }
  }
  const FOREIGN = '<meta charset="utf-8"><img src="https://pictures.example.com/chart.png" alt="Chart">'

  it('takes the file of a copied picture, not the address on the other website', () => {
    const taken = take({ 'text/html': FOREIGN }, picture)
    expect(taken?.data.files).toEqual([picture])
    expect(taken?.data.getData('text/html')).toBe('')
    expect(taken?.lostPictures).toBe(false)
  })

  it('makes the address a link and says so if there is no file', () => {
    const taken = take({ 'text/html': FOREIGN })
    expect(taken?.data.getData('text/html')).toContain('<a href="https://pictures.example.com/chart.png">Chart</a>')
    expect(taken?.lostPictures).toBe(true)
  })

  it('takes the text, not the picture of it, from office programs', () => {
    const taken = take({ 'text/html': '<table><tr><td>1</td></tr></table>', 'text/plain': '1' }, picture)
    expect(taken?.data.files).toEqual([])
    expect(taken?.data.getData('text/html')).toContain('<td>1</td>')
    expect(taken?.lostPictures).toBe(false)
  })

  it('takes files that come with nothing but their names, and leaves text with a file alone', () => {
    expect(take({ 'text/plain': '/home/someone/chart.png' }, picture)?.data.files).toEqual([picture])
    expect(take({ 'text/plain': 'See the chart' }, picture)).toBeNull()
  })

  it('does not mention invisible pictures, own ones, and content of the editor', () => {
    expect(take({ 'text/html': '<p>Hi</p><img src="https://mail.example.com/open" width="1">' })?.lostPictures).toBe(
      false,
    )
    expect(take({ 'text/html': `<p>Hi</p><img src="${ORIGIN}/api/v1/files/1">` })?.lostPictures).toBe(false)
    expect(take({ 'blocknote/html': '<p>Hi</p>', 'text/html': FOREIGN })).toBeNull()
  })
})
