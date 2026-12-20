import { MAX_BLOCK_DEPTH } from '../api/safety.ts'

/** Name of the Yjs XML fragment that holds the blocks of a page. */
export const DOC_FRAGMENT = 'document'

/**
 * Version of the block schema. Raise it whenever a block type, inline type, style or property is added, removed or
 * changed. Browser and server must use the same version: an editor that does not know a block type would drop it from
 * the document. The server therefore refuses live-editing connections with a different version.
 */
export const SCHEMA_VERSION = 1

/**
 * How deep the elements of a page may be nested, counted as in ProseMirror and Yjs: the page's own group is level 1,
 * each nested block adds two (its group and its container), a column list adds two (list and column), and the deepest
 * content of a block adds five (table, row, cell, cell paragraph, text). So a page with the deepest block tree the API
 * accepts (`MAX_BLOCK_DEPTH`, 100) needs at most 2 * 100 + 5 levels.
 *
 * The editor stops nesting at `MAX_EDITOR_DEPTH`: that keeps every such page editable and is all a person can make.
 * The server refuses an update that nests deeper than `MAX_DOC_DEPTH`, more than twice as much, before it touches the
 * page: much deeper trees overflow the stack of the code that merges, repairs and reads them (at a few thousand levels).
 */
export const MAX_EDITOR_DEPTH = 2 * MAX_BLOCK_DEPTH + 8
export const MAX_DOC_DEPTH = 512

/** Files stored by the application are referenced as `tp-file:<file id>`; clients resolve this to a URL. */
export const FILE_URL_PREFIX = 'tp-file:'

export const fileRef = (fileId: string): string => `${FILE_URL_PREFIX}${fileId}`

export const parseFileRef = (url: string): string | null =>
  url.startsWith(FILE_URL_PREFIX) ? url.slice(FILE_URL_PREFIX.length) : null

/** Links to pages of the application are written as `tp-page:<page id>`, or `tp-page:<page id>#<block id>`. */
export const PAGE_URL_PREFIX = 'tp-page:'

export const pageRef = (pageId: string, blockId?: string | null): string =>
  `${PAGE_URL_PREFIX}${pageId}${blockId ? `#${blockId}` : ''}`

export const parsePageRef = (url: string): { pageId: string; blockId: string | null } | null => {
  if (!url.startsWith(PAGE_URL_PREFIX)) return null
  const [pageId = '', blockId] = url.slice(PAGE_URL_PREFIX.length).split('#')
  return pageId ? { pageId, blockId: blockId || null } : null
}

export const CODE_LANGUAGES: Record<string, { name: string; aliases?: string[] }> = {
  text: { name: 'Plain text', aliases: ['txt', 'plain', 'plaintext'] },
  bash: { name: 'Bash', aliases: ['sh', 'shell', 'zsh', 'shellscript'] },
  powershell: { name: 'PowerShell', aliases: ['ps1', 'ps'] },
  bat: { name: 'Batch', aliases: ['cmd', 'batch'] },
  c: { name: 'C' },
  cpp: { name: 'C++', aliases: ['c++'] },
  csharp: { name: 'C#', aliases: ['cs', 'c#'] },
  css: { name: 'CSS' },
  diff: { name: 'Diff' },
  docker: { name: 'Dockerfile', aliases: ['dockerfile'] },
  go: { name: 'Go' },
  graphql: { name: 'GraphQL' },
  html: { name: 'HTML' },
  http: { name: 'HTTP' },
  ini: { name: 'INI', aliases: ['properties', 'conf'] },
  java: { name: 'Java' },
  javascript: { name: 'JavaScript', aliases: ['js', 'mjs', 'cjs'] },
  json: { name: 'JSON' },
  jsx: { name: 'JSX' },
  kotlin: { name: 'Kotlin' },
  latex: { name: 'LaTeX', aliases: ['tex'] },
  lua: { name: 'Lua' },
  markdown: { name: 'Markdown', aliases: ['md'] },
  nginx: { name: 'nginx' },
  php: { name: 'PHP' },
  python: { name: 'Python', aliases: ['py'] },
  ruby: { name: 'Ruby', aliases: ['rb'] },
  rust: { name: 'Rust', aliases: ['rs'] },
  scss: { name: 'SCSS' },
  sql: { name: 'SQL' },
  swift: { name: 'Swift' },
  toml: { name: 'TOML' },
  tsx: { name: 'TSX' },
  typescript: { name: 'TypeScript', aliases: ['ts'] },
  vb: { name: 'Visual Basic', aliases: ['vbnet', 'visual-basic'] },
  xml: { name: 'XML' },
  yaml: { name: 'YAML', aliases: ['yml'] },
}

/** Maps any spelling of a language to one we support, or to plain text. */
export function normaliseLanguage(input: string | undefined | null): string {
  const value = (input ?? '').trim().toLowerCase()
  // Own keys only: `in` would also accept `constructor` or `toString` from Object.prototype.
  if (Object.hasOwn(CODE_LANGUAGES, value)) return value
  for (const [id, language] of Object.entries(CODE_LANGUAGES)) if (language.aliases?.includes(value)) return id
  return 'text'
}
