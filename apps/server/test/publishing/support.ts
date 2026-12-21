import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createServer, type Server, Socket } from 'node:net'
import { join } from 'node:path'
import type { Page, PublishRun, PublishSite } from '@twigpage/schema/api'
import { createTestApp, type TestApp, type TestOptions, type TestUser } from '../harness.ts'

/** Below the repository's `.tmp`, so that test output stays in the project. */
const TEMP = join(import.meta.dirname, '../../../../.tmp/publishing')

export interface PublishTest {
  app: TestApp
  admin: TestUser
  spaceId: string
  /** `PUBLISH_FOLDER` of the application. */
  folder: string
  page(title: string, parentId?: string | null, blocks?: unknown[], spaceId?: string): Promise<Page>
  /** Creates a site with a folder target, publishing `rootId`. */
  site(rootId: string, overrides?: Record<string, unknown>): Promise<PublishSite>
  /** Handles all events and runs all due jobs, until nothing is left. */
  publish(): Promise<void>
  runs(siteId: string): Promise<PublishRun[]>
  close(): Promise<void>
}

export const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] })

export async function publishTest(options: TestOptions & { admin?: string } = {}): Promise<PublishTest> {
  await mkdir(TEMP, { recursive: true })
  const base = await mkdtemp(join(TEMP, 'run-'))
  const folder = join(base, 'out')
  await mkdir(folder)
  const app = await createTestApp({
    ...options,
    config: {
      PUBLISH_FOLDER: folder,
      PUBLISH_CACHE_FOLDER: join(base, 'cache'),
      PUBLISH_DELAY_SECONDS: '0',
      PUBLISH_RETRY_SECONDS: '0.05',
      ...options.config,
    },
  })
  const admin = await app.user(options.admin ?? 'Site Admin', { admin: true })
  const spaceId = await app.space({ [admin.id]: 'full' })
  return {
    app,
    admin,
    spaceId,
    folder,
    page: (title, parentId = null, blocks, space = spaceId) =>
      admin.ok<Page>('POST', '/pages', { spaceId: space, parentId, title, ...(blocks ? { blocks } : {}) }),
    site: (rootId, overrides = {}) =>
      admin.ok<PublishSite>('POST', '/publish/sites', {
        rootPageId: rootId,
        name: 'Handbook',
        baseUrl: 'https://docs.example.com',
        language: 'en',
        logoFileId: null,
        faviconFileId: null,
        accentColor: null,
        footerMarkdown: null,
        filePattern: '{path}.html',
        linkPattern: '{path}',
        noIndex: false,
        enabled: true,
        target: { kind: 'folder', path: 'site' },
        ...overrides,
      }),
    async publish() {
      for (let i = 0; i < 5; i++) await app.settle()
    },
    async runs(siteId) {
      const page = await admin.ok<{ items: PublishRun[] }>('GET', `/publish/sites/${siteId}/runs`)
      return page.items
    },
    async close() {
      await app.close()
      await rm(base, { recursive: true, force: true })
    },
  }
}

/** Every file below `folder`, path → content as text. */
export async function readTree(folder: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const walk = async (dir: string, prefix: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) await walk(join(dir, entry.name), path)
      else out.set(path, (await readFile(join(dir, entry.name))).toString('latin1'))
    }
  }
  await walk(folder, '')
  return out
}

/**
 * Pagefind stores its index compressed; the words of hidden titles would not show in a plain search. This decompresses
 * every gzip file so that the search covers the index as well.
 */
export async function searchable(files: Map<string, string>): Promise<Map<string, string>> {
  const { gunzipSync } = await import('node:zlib')
  const out = new Map<string, string>()
  for (const [path, content] of files) {
    const bytes = Buffer.from(content, 'latin1')
    let text = content
    // Pagefind's files start with a gzip header after its own signature, or are gzip directly.
    const start = bytes.indexOf(Buffer.from([0x1f, 0x8b, 0x08]))
    if (start >= 0) {
      try {
        text += gunzipSync(bytes.subarray(start)).toString('latin1')
      } catch {
        // Not compressed after all.
      }
    }
    out.set(path, text)
  }
  return out
}

/**
 * Places of `word` in the output, for a readable failure. The sealed list of files is left out of the search: it is
 * random letters that nobody without the key can read, and now and then they spell a short word.
 */
export function findWord(files: Map<string, string>, word: string): string[] {
  const lower = word.toLowerCase()
  return [...files].filter(([, content]) => withoutSealed(content).toLowerCase().includes(lower)).map(([path]) => path)
}

function withoutSealed(content: string): string {
  return content.replace(/"encrypted":"[A-Za-z0-9+/=]+"/, '"encrypted":""')
}

/**
 * A TCP relay in front of a server, to make the target unreachable, or to stall it in the middle of an upload.
 */
export interface Relay {
  port: number
  /** Refuse new connections and cut the open ones. */
  offline(): void
  online(): void
  /** Stop passing data on the connections open now, as a dead network would. New connections work. */
  stall(): void
  /**
   * Stall as soon as the check holds. It is looked at before every piece of data, so nothing gets through between the
   * moment it holds and the stall, however fast the machine is.
   */
  stallWhen(check: () => boolean): void
  close(): Promise<void>
}

export async function relay(targetPort: number): Promise<Relay> {
  let up = true
  const stalled = new Set<Socket>()
  const sockets = new Set<Socket>()
  let stallNow: (() => boolean) | null = null
  const stall = () => {
    for (const socket of sockets) stalled.add(socket)
  }
  const server: Server = createServer((client) => {
    if (!up) {
      client.destroy()
      return
    }
    const upstream = new Socket()
    sockets.add(client)
    sockets.add(upstream)
    upstream.connect(targetPort, '127.0.0.1')
    const pass = (from: Socket, to: Socket) =>
      from.on('data', (chunk) => {
        if (stallNow?.()) {
          stallNow = null
          stall()
        }
        if (!stalled.has(from)) to.write(chunk)
      })
    pass(client, upstream)
    pass(upstream, client)
    const end = () => {
      client.destroy()
      upstream.destroy()
      sockets.delete(client)
      sockets.delete(upstream)
    }
    client.on('error', end)
    upstream.on('error', end)
    client.on('close', end)
    upstream.on('close', end)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return {
    port: address.port,
    offline() {
      up = false
      for (const socket of sockets) socket.destroy()
    },
    online() {
      up = true
    },
    stall,
    stallWhen(check) {
      stallNow = check
    },
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
