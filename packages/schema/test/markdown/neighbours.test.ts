import { describe, expect, it } from 'vitest'
import type { TwigpageBlock } from '../../src/editor/specs.ts'
import { blocksToMarkdown, markdownToBlocks } from '../../src/markdown/index.ts'

interface Piece {
  type: 'text'
  text: string
  styles: Record<string, unknown>
}

const TEXTS = ['👍🏽', '👍', '🏽', '𝒜', 'é', '€', '“', 'a', '👨‍👩‍👧', '❤️', '𠀀', '➡️']
const NEIGHBOURS = ['', 'a', ' ', '𝒜', '👍', '.', ':']
const MARKS = [{ italic: true }, { bold: true }, { strike: true }, { bold: true, italic: true }]
const AROUND = [{}, { strike: true }, { textColor: 'yellow', backgroundColor: 'gray', strike: true }]

/** Neighbouring pieces with the same styles count as one. */
function joined(pieces: Piece[]): string {
  const out: { text: string; styles: string }[] = []
  for (const piece of pieces) {
    const styles = JSON.stringify(Object.entries(piece.styles).sort())
    const last = out.at(-1)
    if (last?.styles === styles) last.text += piece.text
    else out.push({ text: piece.text, styles })
  }
  return JSON.stringify(out)
}

const paragraph = (content: Piece[]) => [{ type: 'paragraph', content } as unknown as TwigpageBlock]
const piece = (text: string, styles: Piece['styles']): Piece => ({ type: 'text', text, styles })

describe('marks and their neighbours in Markdown', () => {
  it('keeps marked emoji, symbols and letters beside any other character', () => {
    const wrong: string[] = []
    for (const text of TEXTS)
      for (const marks of MARKS)
        for (const around of AROUND)
          for (const before of NEIGHBOURS)
            for (const after of NEIGHBOURS) {
              const content = [
                piece(before, around),
                piece(text, { ...around, ...marks }),
                piece(after, around),
              ].filter((p) => p.text)
              const markdown = blocksToMarkdown(paragraph(content))
              const back = markdownToBlocks(markdown)[0]?.content as Piece[]
              if (joined(back) !== joined(content)) wrong.push(markdown)
            }
    expect(wrong).toEqual([])
  })

  it('leaves a colon at the end of a line alone, and escapes it where something could follow', () => {
    const write = (...content: Piece[]) => blocksToMarkdown(paragraph(content)).trim()
    expect(write(piece('Open points:', {}))).toBe('Open points:')
    expect(write(piece('Open points:', { bold: true }))).toBe('**Open points:**')
    expect(write(piece('See http:', {}))).toBe('See http:')
    for (const content of [[piece('a:', {}), piece('b', { bold: true })], [piece('http:', {})], [piece(':', {})]])
      expect(joined(markdownToBlocks(write(...content))[0]?.content as Piece[])).toBe(joined(content))
  })

  it.each([
    '//www.example.com',
    '// example.com',
    'a //b.example.com/c d',
    'ftp://example.com',
    'mailto:a@example.com',
    '=@example.com',
    ...Array.from('!#$%&*+/=?^_`{|}~.,;:"-äß', (sign) => `x ${sign}@example.com`),
    'a$@b.example.com',
  ])('keeps %s as text when it was no link', (text) => {
    const content = [piece(text, {})]
    expect(joined(markdownToBlocks(blocksToMarkdown(paragraph(content)))[0]?.content as Piece[])).toBe(joined(content))
  })

  it('keeps a space at the beginning of a to-do item', () => {
    const item = { type: 'checkListItem', content: [piece(' later', {})] } as unknown as TwigpageBlock
    const [back] = markdownToBlocks(blocksToMarkdown([item]))
    expect(back?.type).toBe('checkListItem')
    expect(joined(back?.content as Piece[])).toBe(joined([piece(' later', {})]))
  })

  it('keeps every kind of space at the edges of lines and cells', () => {
    const wrong: string[] = []
    for (const code of [0x20, 0x09, 0xa0, 0x2003, 0x2009, 0x202f, 0x3000, 0xfeff, 0x200b]) {
      const space = String.fromCodePoint(code)
      for (const text of [space, `${space}a`, `a${space}`, `${space}${space}a b${space}`]) {
        const content = [piece(text, {})]
        for (const type of ['paragraph', 'heading', 'bulletListItem', 'checkListItem', 'quote']) {
          const markdown = blocksToMarkdown([{ type, content } as unknown as TwigpageBlock])
          const back = markdownToBlocks(markdown)[0]
          if (back?.type !== type || joined(back.content as Piece[]) !== joined(content)) wrong.push(markdown)
        }
        const cells = [
          { type: 'tableCell', content },
          { type: 'tableCell', content: [piece('b', {})] },
        ]
        const table = { type: 'table', content: { type: 'tableContent', rows: [{ cells }, { cells }] } }
        const markdown = blocksToMarkdown([table as unknown as TwigpageBlock])
        const back = markdownToBlocks(markdown)[0] as unknown as {
          content: { rows: { cells: { content: Piece[] }[] }[] }
        }
        if (joined(back.content.rows[1]!.cells[0]!.content) !== joined(content)) wrong.push(markdown)
      }
    }
    expect(wrong).toEqual([])
  })
})
