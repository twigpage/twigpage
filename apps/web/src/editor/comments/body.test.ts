import { describe, expect, it } from 'vitest'
import {
  bodyToDraft,
  draftToBody,
  insertMention,
  mentionedIds,
  mentionQueryAt,
  parseBody,
  parseInline,
  plainExcerpt,
  safeHref,
} from './body.ts'

const SAM = { id: '00000000-0000-4000-8000-000000000002', name: 'Sam Sample' }

describe('comment bodies', () => {
  it('reads mentions, code, emphasis and links', () => {
    expect(
      parseInline(`Hi @[Sam Sample](user:${SAM.id}), see **this** and \`code\` or [docs](https://example.com/a)`),
    ).toEqual([
      { kind: 'text', text: 'Hi ' },
      { kind: 'mention', id: SAM.id, name: 'Sam Sample' },
      { kind: 'text', text: ', see ' },
      { kind: 'bold', children: [{ kind: 'text', text: 'this' }] },
      { kind: 'text', text: ' and ' },
      { kind: 'code', text: 'code' },
      { kind: 'text', text: ' or ' },
      { kind: 'link', href: 'https://example.com/a', children: [{ kind: 'text', text: 'docs' }] },
    ])
  })

  it('keeps links that could run script as text', () => {
    expect(safeHref('javascript:alert(1)')).toBeNull()
    expect(safeHref('//example.com')).toBeNull()
    expect(parseInline('[x](javascript:alert(1))')).toEqual([{ kind: 'text', text: '[x](javascript:alert(1))' }])
  })

  it('groups list lines and separates paragraphs', () => {
    expect(parseBody('First\n- one\n- two\n\n1. a\nLast').map((block) => block.kind)).toEqual([
      'paragraph',
      'list',
      'list',
      'paragraph',
    ])
  })

  it('shows mentions as names in the composer and turns them back into mentions', () => {
    const body = `Ask @[Sam Sample](user:${SAM.id}) please`
    const draft = bodyToDraft(body)
    expect(draft).toEqual({ text: 'Ask @Sam Sample please', mentions: [SAM] })
    expect(draftToBody(draft.text, draft.mentions)).toBe(body)
    expect(mentionedIds(body)).toEqual([SAM.id])
  })

  it('only turns names picked from the list into mentions, longest first', () => {
    const sam = { id: '00000000-0000-4000-8000-000000000009', name: 'Sam' }
    expect(draftToBody('@Sam Sample and @Sam and @Samuel and @Robin', [sam, SAM])).toBe(
      `@[Sam Sample](user:${SAM.id}) and @[Sam](user:${sam.id}) and @Samuel and @Robin`,
    )
  })

  it('finds the mention being typed before the caret', () => {
    expect(mentionQueryAt('Hello @Sa', 9)).toEqual({ start: 6, query: 'Sa' })
    expect(mentionQueryAt('mail@example.com', 16)).toBeNull()
    expect(mentionQueryAt('@Sam\nnext', 9)).toBeNull()
    expect(insertMention('Hello @Sa!', 9, 6, SAM)).toEqual({ text: 'Hello @Sam Sample !', caret: 18 })
  })

  it('makes a plain excerpt', () => {
    expect(plainExcerpt(`**Hi** @[Sam Sample](user:${SAM.id})\n- [link](https://example.com)`)).toBe(
      'Hi @Sam Sample link',
    )
    expect(plainExcerpt('x'.repeat(200), 10)).toBe(`${'x'.repeat(9)}…`)
  })
})
