import { deflateSync } from 'node:zlib'
import type {
  Block,
  FileInfo,
  FileLoader,
  PublishPage,
  ResolvedDatabaseView,
  SiteInput,
  SiteSettings,
} from '../src/types.ts'

let counter = 0
const id = () => `b${(++counter).toString().padStart(4, '0')}`

export const text = (value: string, styles: Record<string, unknown> = {}) => ({ type: 'text', text: value, styles })
export const block = (
  type: string,
  content: unknown = [],
  props: Record<string, unknown> = {},
  children: Block[] = [],
): Block => ({
  id: id(),
  type,
  props,
  content,
  children,
})
export const p = (...content: unknown[]) =>
  block(
    'paragraph',
    content.map((c) => (typeof c === 'string' ? text(c) : c)),
  )
export const h = (level: number, value: string, extra: Record<string, unknown> = {}) =>
  block('heading', [text(value)], { level, ...extra })

/** A small PNG with a soft gradient, so screenshots show a real image. */
export function gradientPng(width: number, height: number): Uint8Array {
  const crc = (data: Uint8Array) => {
    let c = ~0
    for (const byte of data) {
      c ^= byte
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
    return ~c >>> 0
  }
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length)
    const view = new DataView(out.buffer)
    view.setUint32(0, data.length)
    out.set(new TextEncoder().encode(type), 4)
    out.set(data, 8)
    view.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)))
    return out
  }
  const header = new Uint8Array(13)
  const hv = new DataView(header.buffer)
  hv.setUint32(0, width)
  hv.setUint32(4, height)
  header.set([8, 2, 0, 0, 0], 8)
  const raw = new Uint8Array((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1)
    for (let x = 0; x < width; x++) {
      const t = x / width
      const u = y / height
      raw[row + 1 + x * 3] = Math.round(70 + 60 * t)
      raw[row + 2 + x * 3] = Math.round(130 + 60 * u)
      raw[row + 3 + x * 3] = Math.round(140 + 50 * (1 - t))
    }
  }
  const signature = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])
  const parts = [signature, chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array())]
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

export function memoryFiles(
  files: Record<string, { info: FileInfo; content: Uint8Array }>,
): FileLoader & { reads: string[] } {
  const reads: string[] = []
  return {
    reads,
    info: async (fileId) => files[fileId]?.info ?? null,
    read: async (fileId) => {
      reads.push(fileId)
      const file = files[fileId]
      if (!file) throw new Error(`no file ${fileId}`)
      return file.content
    },
  }
}

export const settings = (extra: Partial<SiteSettings> = {}): SiteSettings => ({
  name: 'Example Handbook',
  baseUrl: 'https://docs.example.com/handbook',
  language: 'en',
  logoFileId: null,
  faviconFileId: null,
  accentColor: '#2f6f5e',
  footerMarkdown: 'Example Handbook · [Contact](mailto:team@example.com)',
  filePattern: '{path}.html',
  linkPattern: '{path}',
  noIndex: false,
  ...extra,
})

export const page = (
  pageId: string,
  parentId: string | null,
  title: string,
  blocks: Block[],
  extra: Partial<PublishPage> = {},
): PublishPage => ({
  id: pageId,
  parentId,
  title,
  icon: null,
  sourceId: null,
  linkOnly: false,
  blocks,
  updatedAt: '2026-11-20T10:00:00Z',
  previousPaths: [],
  ...extra,
})

const view: ResolvedDatabaseView = {
  databaseId: 'db1',
  viewId: 'v1',
  title: 'Open tasks',
  columns: [
    { id: 'title', name: 'Task' },
    { id: 'status', name: 'Status' },
    { id: 'owner', name: 'Owner' },
    { id: 'due', name: 'Due' },
    { id: 'secret', name: 'Internal note', internal: true },
  ],
  rows: [
    {
      pageId: 'p-setup',
      title: 'Write the setup guide',
      values: { status: { text: 'Done', color: 'green' }, owner: 'Alex', due: '2026-12-01', secret: 'hidden' },
    },
    {
      pageId: null,
      title: 'Review backups',
      values: { status: { text: 'In progress', color: 'yellow' }, owner: 'Sam', due: '2026-12-15', secret: 'hidden' },
    },
    {
      pageId: null,
      title: 'Plan the next release',
      values: { status: { text: 'Planned', color: 'blue' }, owner: 'Kim', due: null, secret: 'hidden' },
    },
  ],
}

/** A realistic small site that uses every block type. */
export function sampleSite(extra: Partial<SiteSettings> = {}): SiteInput {
  const png = gradientPng(800, 360)
  const logo = gradientPng(64, 64)
  const files = memoryFiles({
    img1: { info: { name: 'overview.png', mimeType: 'image/png', size: png.length }, content: png },
    logo: { info: { name: 'logo.png', mimeType: 'image/png', size: logo.length }, content: logo },
    doc1: {
      info: { name: 'checklist.pdf', mimeType: 'application/pdf', size: 48_213 },
      content: new TextEncoder().encode('%PDF-1.4 sample'),
    },
  })
  const root = page(
    'p-root',
    null,
    'Example Handbook',
    [
      p(
        'Welcome to the handbook of the example team. It explains ',
        text('how we work', { bold: true }),
        ', which tools we use and where to find help.',
      ),
      block(
        'callout',
        [
          text('New here? Start with '),
          { type: 'link', href: 'page:p-setup', content: [text('Getting started')] },
          text('.'),
        ],
        { icon: '👋', backgroundColor: 'blue' },
      ),
      h(1, 'Sections'),
      block('childPages'),
      h(1, 'Open tasks'),
      block('databaseView', [], { databaseId: 'db1', viewId: 'v1' }),
    ],
    { icon: '📘' },
  )
  const setup = page(
    'p-setup',
    'p-root',
    'Getting started',
    [
      block('tableOfContents'),
      p('This guide takes about ', text('ten minutes', { italic: true }), '. You need an account and a terminal.'),
      h(1, 'Install the tools'),
      p(
        'Run the installer and check the version. Mark ',
        text('--global', { code: true }),
        ' if you share the machine.',
      ),
      block('codeBlock', [text('npm install --global example-cli\nexample-cli --version\n# prints 1.4.2')], {
        language: 'bash',
      }),
      block('checkListItem', [text('Account created')], { checked: true }),
      block('checkListItem', [text('Tools installed')], { checked: true }),
      block('checkListItem', [text('First page written')], { checked: false }),
      h(2, 'Configuration'),
      p('The configuration lives in one file. A typical setup:'),
      block(
        'codeBlock',
        [
          text(
            'export interface Config {\n  baseUrl: string\n  retries?: number\n}\n\nconst config: Config = { baseUrl: "https://example.com", retries: 3 }',
          ),
        ],
        { language: 'typescript' },
      ),
      block('callout', [text('Never commit the configuration file with real passwords.')], {
        icon: '⚠️',
        backgroundColor: 'yellow',
      }),
      h(1, 'Daily work'),
      block('columnList', [], {}, [
        block('column', [], { width: 1 }, [h(2, 'Mornings'), p('Check the board and pick one task.')]),
        block('column', [], { width: 1 }, [h(2, 'Afternoons'), p('Review open changes and answer questions.')]),
      ]),
      block('toggleListItem', [text('What if something breaks?')], {}, [
        p('Write a short note in the team channel and link the page that describes the problem.'),
      ]),
      block('image', [], { url: 'tp-file:img1', caption: 'The overview board', previewWidth: 640 }),
      block('file', [], { url: 'tp-file:doc1', name: 'checklist.pdf', caption: 'Printable checklist' }),
      block('quote', [text('Small steps, written down, beat big plans in heads.')]),
      h(1, 'Shortcuts'),
      block('table', {
        type: 'tableContent',
        headerRows: 1,
        rows: [
          { cells: [[text('Action')], [text('Windows and Linux')], [text('Mac')]] },
          { cells: [[text('Search')], [text('Ctrl+K', { code: true })], [text('⌘K', { code: true })]] },
          { cells: [[text('New page')], [text('Ctrl+N', { code: true })], [text('⌘N', { code: true })]] },
          { cells: [[text('Bold')], [text('Ctrl+B', { code: true })], [text('⌘B', { code: true })]] },
        ],
      }),
      block('numberedListItem', [text('Open the page.')]),
      block('numberedListItem', [text('Press '), text('Edit', { bold: true }), text('.')]),
      block('numberedListItem', [
        text('Save. Done on '),
        { type: 'dateMention', props: { date: '2026-12-01' } },
        text('.'),
      ]),
    ],
    { icon: '🚀', previousPaths: ['start.html'] },
  )
  const reference = page('p-ref', 'p-root', 'Reference', [p('Background material.'), block('childPages')], {
    icon: '📚',
  })
  const formulas = page('p-formulas', 'p-ref', 'Formulas and diagrams', [
    p('The area of a circle is ', { type: 'inlineMath', props: { source: 'A = \\pi r^2' } }, '.'),
    block('math', [text('\\int_0^1 x^2\\,dx = \\frac{1}{3}')]),
    block('mermaid', [text('flowchart LR\n  A[Write] --> B{Review}\n  B -->|ok| C[Publish]\n  B -->|changes| A')]),
  ])
  const glossary = page('p-glossary', 'p-ref', 'Glossary', [
    block('bulletListItem', [text('Page', { bold: true }), text(': one document in the handbook.')]),
    block('bulletListItem', [text('Site', { bold: true }), text(': a published set of pages.')], {}, [
      block('bulletListItem', [text('Static', { italic: true }), text(': no server code runs.')]),
    ]),
    block('bookmark', [], {
      url: 'https://example.com/guide',
      title: 'Example guide',
      description: 'A longer guide on the same topic.',
    }),
  ])
  const hidden = page('p-hidden', 'p-root', 'Notes for reviewers', [p('Only reachable with the link.')], {
    linkOnly: true,
  })
  return {
    site: settings({ logoFileId: 'logo', ...extra }),
    pages: [root, setup, reference, formulas, glossary, hidden],
    databaseViews: [view],
    files,
    userNames: {},
    previousManifest: null,
    search: false,
  }
}
