import { describe, expect, it } from 'vitest'
import {
  BlockOperation,
  ChangeProperties,
  ContentBlock,
  EditResult,
  Filter,
  findUnsafeUrls,
  isSafeUrl,
  MAX_BLOCK_DEPTH,
  MAX_FILTER_DEPTH,
  nestingDepth,
  QueryDatabase,
  SafeImageUrl,
  SafeLinkUrl,
  SavePublishSite,
  SaveWebhook,
  UpdateMe,
  ViewConfig,
} from '../../src/api/index.ts'

const nestFilter = (depth: number): unknown => {
  let filter: unknown = { kind: 'condition', field: 'title', operator: 'equals', value: 'x' }
  for (let i = 1; i < depth; i++) filter = { kind: 'and', items: [filter] }
  return filter
}
const nestBlock = (depth: number): unknown => {
  let block: Record<string, unknown> = {
    id: 'b',
    checksum: '0123456789',
    type: 'paragraph',
    markdown: '',
    children: [],
  }
  for (let i = 1; i < depth; i++) block = { ...block, children: [block] }
  return block
}

describe('Recursive request types and deep nesting', () => {
  it('refuses filters nested too deep with a validation error instead of a stack overflow', () => {
    // Before: zod recursed once per level and threw RangeError at about 700 levels.
    for (const depth of [MAX_FILTER_DEPTH + 1, 1000, 100_000]) {
      const filter = nestFilter(depth)
      let result: ReturnType<typeof Filter.safeParse> | undefined
      expect(() => {
        result = Filter.safeParse(filter)
      }).not.toThrow()
      expect(result?.success).toBe(false)
      expect(result?.error?.issues[0]?.message).toMatch(/nested/i)
      expect(QueryDatabase.safeParse({ filter }).success).toBe(false)
      expect(QueryDatabase.safeParse({ extraFilter: filter }).success).toBe(false)
      expect(ViewConfig.safeParse({ filter }).success).toBe(false)
    }
    expect(Filter.safeParse(nestFilter(MAX_FILTER_DEPTH)).success).toBe(true)
    expect(ViewConfig.parse({ filter: nestFilter(3) }).filter).toEqual(nestFilter(3))
  })

  it('refuses block trees nested too deep with a validation error instead of a stack overflow', () => {
    for (const depth of [MAX_BLOCK_DEPTH + 1, 1000, 100_000]) {
      let success: boolean | undefined
      expect(() => {
        success = ContentBlock.safeParse(nestBlock(depth)).success
      }).not.toThrow()
      expect(success).toBe(false)
      expect(EditResult.safeParse({ pageId: crypto.randomUUID(), blocks: [nestBlock(depth)] }).success).toBe(false)
    }
    expect(ContentBlock.safeParse(nestBlock(MAX_BLOCK_DEPTH)).success).toBe(true)
  })

  it('measures nesting without recursion', () => {
    expect(nestingDepth(nestBlock(100_000), 'children', 1_000_000)).toBe(100_000)
    expect(nestingDepth([nestBlock(3), nestBlock(5)], 'children', 10)).toBe(5)
    expect(nestingDepth(nestBlock(100_000), 'children', 50)).toBe(51)
    expect(nestingDepth(nestFilter(4), 'items', 10)).toBe(4)
    expect(nestingDepth(null, 'children', 10)).toBe(0)
  })
})

describe('Safe addresses', () => {
  const runnable = [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    '  javascript:alert(1)',
    '\u0000javascript:alert(1)',
    '\u001fjavascript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'java­script:alert(1)',
    'java​script:alert(1)',
    '&#106;avascript:alert(1)',
    '&#x6a;avascript:alert(1)',
    '&#0000106avascript:alert(1)',
    'javascript&colon;alert(1)',
    'javascript&#58;alert(1)',
    'vbscript:msgbox(1)',
    'VBScript:msgbox(1)',
    'data:text/html;base64,PHNjcmlwdD4=',
    'data:image/svg+xml,<svg onload=alert(1)>',
    'file:///etc/passwd',
    'blob:https://example.com/x',
  ]

  it('refuses everything a browser could run, in every spelling', () => {
    for (const url of runnable) {
      expect(isSafeUrl(url, 'link'), url).toBe(false)
      expect(isSafeUrl(url, 'image'), url).toBe(false)
      expect(isSafeUrl(url, 'media'), url).toBe(false)
      expect(SafeLinkUrl.safeParse(url).success, url).toBe(false)
    }
  })

  it('accepts ordinary addresses for their use', () => {
    for (const url of [
      'https://example.com/a?b=1#c',
      'http://example.com',
      'mailto:someone@example.com',
      'tel:+1-555-0100',
      'tp-page:5f0c3a2e-7d1b-4c6a-9f1e-2b3c4d5e6f70#block',
      'tp-file:abc',
      '/p/page',
      '#anchor',
      '?q=1',
      'relative/path.html',
      '',
    ])
      expect(isSafeUrl(url, 'link'), url).toBe(true)
    expect(isSafeUrl('data:image/png;base64,AAAA', 'image')).toBe(true)
    expect(isSafeUrl('data:image/png;base64,AAAA', 'link')).toBe(false)
    expect(isSafeUrl('mailto:someone@example.com', 'image')).toBe(false)
    expect(isSafeUrl('tp-page:x', 'media')).toBe(false)
    expect(SafeImageUrl.safeParse('tp-file:abc').success).toBe(true)
  })

  it('finds unsafe addresses anywhere in block JSON', () => {
    const blocks = [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'a' },
          { type: 'link', href: 'javascript:alert(1)', content: [{ type: 'text', text: 'x' }] },
          { type: 'link', href: 'https://example.com', content: [] },
        ],
        children: [
          { type: 'image', props: { url: 'data:text/html,x' }, children: [] },
          { type: 'image', props: { url: 'data:image/png;base64,AAAA' }, children: [] },
          { type: 'bookmark', props: { url: ' vbscript:x' }, children: [] },
        ],
      },
      {
        type: 'table',
        content: {
          type: 'tableContent',
          rows: [{ cells: [{ type: 'tableCell', content: [{ type: 'link', href: 'JAVASCRIPT:x', content: [] }] }] }],
        },
        children: [],
      },
      { type: 'file', props: { url: 'tp-file:abc' }, children: [] },
    ]
    expect(findUnsafeUrls(blocks).map((found) => found.url)).toEqual([
      'javascript:alert(1)',
      'data:text/html,x',
      ' vbscript:x',
      'JAVASCRIPT:x',
    ])
    expect(findUnsafeUrls(blocks)[0]!.path).toBe('0.content.1.href')
    const deep: Record<string, unknown> = { type: 'paragraph', children: [] }
    let cursor = deep
    for (let i = 0; i < 100_000; i++) {
      const next: Record<string, unknown> = { type: 'paragraph', children: [] }
      cursor['children'] = [next]
      cursor = next
    }
    cursor['content'] = [{ type: 'link', href: 'javascript:x', content: [] }]
    expect(() => findUnsafeUrls([deep])).not.toThrow()
    expect(findUnsafeUrls([deep])).toHaveLength(1)
  })

  it('accepts only web addresses as base address of a published site', () => {
    const site = {
      rootPageId: crypto.randomUUID(),
      name: 'Docs',
      baseUrl: 'javascript:alert(1)',
      language: 'en',
      logoFileId: null,
      faviconFileId: null,
      accentColor: null,
      footerMarkdown: null,
      filePattern: '{slug}.html',
      linkPattern: '{slug}',
      noIndex: false,
      enabled: true,
      target: { kind: 'folder', path: 'docs' },
    }
    expect(SavePublishSite.safeParse(site).success).toBe(false)
    expect(SavePublishSite.safeParse({ ...site, baseUrl: 'https://docs.example.com' }).success).toBe(true)
  })
})

describe('Size limits of request bodies', () => {
  const huge = 'x'.repeat(6_000_000)
  it('limits texts and lists that had no maximum', () => {
    const blockId = 'b1'
    expect(BlockOperation.safeParse({ op: 'replace_text', blockId, find: huge, replace: 'y' }).success).toBe(false)
    expect(BlockOperation.safeParse({ op: 'replace_text', blockId, find: 'y', replace: huge }).success).toBe(false)
    expect(BlockOperation.safeParse({ op: 'set_props', blockId, props: { language: huge } }).success).toBe(false)
    const manyProps = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`p${i}`, 'x']))
    expect(BlockOperation.safeParse({ op: 'set_props', blockId, props: manyProps }).success).toBe(false)
    expect(ChangeProperties.safeParse({ set: { abcd: huge } }).success).toBe(false)
    expect(ChangeProperties.safeParse({ set: { abcd: Array(20_000).fill('a') } }).success).toBe(false)
    expect(ChangeProperties.safeParse({ set: { abcd: { start: huge, end: null } } }).success).toBe(false)
    expect(ChangeProperties.safeParse({ add: { abcd: [huge] } }).success).toBe(false)
    const events = Array(100_000).fill('page.created')
    expect(SaveWebhook.safeParse({ name: 'a', url: 'https://example.com', events }).success).toBe(false)
    expect(UpdateMe.safeParse({ settings: { email: Array(100_000).fill('mention') } }).success).toBe(false)
    // Ordinary values still pass.
    expect(BlockOperation.safeParse({ op: 'set_props', blockId, props: { checked: true } }).success).toBe(true)
    expect(ChangeProperties.safeParse({ set: { abcd: 'text', efgh: ['a', 'b'] } }).success).toBe(true)
  })
})
