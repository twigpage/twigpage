import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { API_VERSION } from '../../src/notion/client.ts'
import type { Block, Database, DataSource, Page, PropertyValueObject, UserRef } from '../../src/notion/types.ts'

/**
 * An in-process stand-in for the source API, with the shapes, paging, limits and failures of the real one. Everything in
 * it is invented. It answers like API version 2026-12-01: lists of pages carry only the title unless
 * `filter_properties` names more.
 */

export const TOKEN = 'test-integration-token'

/** Deterministic ids from names, so that fixtures can refer to each other. */
export const sid = (name: string): string => {
  const h = createHash('sha256').update(name).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

export interface StoredBlock extends Block {
  /** Children of this block, in order. */
  kids?: StoredBlock[]
}

export interface Failure {
  match: RegExp
  status: number
  times: number
  /** Sent as the body; 429 gets `Retry-After`. */
  retryAfter?: number
  /** Drop the connection instead of answering. */
  network?: boolean
}

export interface RequestRecord {
  method: string
  path: string
  status: number
}

export class FakeApi {
  readonly pages = new Map<string, Page>()
  readonly databases = new Map<string, Database>()
  readonly dataSources = new Map<string, DataSource>()
  /** Top-level blocks of a page. */
  readonly content = new Map<string, StoredBlock[]>()
  readonly users = new Map<string, UserRef>()
  readonly files = new Map<string, Uint8Array>()
  readonly templates = new Map<string, { id: string; name: string; is_default: boolean }[]>()
  /** Pages that exist but are not returned by the search, as happens with the real one. */
  readonly hiddenFromSearch = new Set<string>()
  /** Template pages of data sources: only reachable through the template list. */
  readonly templatePages = new Set<string>()
  /** Blocks that answer 404, as for content that is not shared with the integration. */
  readonly unshared = new Set<string>()
  readonly failures: Failure[] = []
  /** File keys whose next download is refused as expired, as if the link had been signed an hour ago. */
  readonly expireOnce = new Set<string>()
  readonly log: RequestRecord[] = []
  /** File links signed before the current epoch are expired. */
  epoch = 1
  /** Each nth API request is answered with 429 and `Retry-After: 0`. 0: never. */
  rateLimitEvery = 0
  /** Largest number of results one query returns, like the real limit of 10,000. */
  queryLimit = 10_000
  baseUrl = 'http://fake.invalid'
  #clock = Date.parse('2030-01-01T00:00:00.000Z')
  #requests = 0
  #server: Server | null = null

  /** A time later than every earlier one, for `last_edited_time`. */
  tick(): string {
    this.#clock += 60_000
    return new Date(this.#clock).toISOString()
  }

  fileUrl(key: string): string {
    return `${this.baseUrl}/files/${encodeURIComponent(key)}?epoch=${this.epoch}&sig=${key.length}`
  }

  /** Changes a page as a person in the source would: its edited time moves on. */
  touch(id: string): void {
    const page = this.pages.get(id)
    if (page) page.last_edited_time = this.tick()
  }

  /** Lets requests whose `METHOD path` matches fail with the status, `times` times. */
  fail(match: RegExp, status: number, times = 1, extra: Partial<Failure> = {}): void {
    this.failures.push({ match, status, times, ...extra })
  }

  requestsTo(pattern: RegExp): number {
    return this.log.filter((r) => pattern.test(`${r.method} ${r.path}`)).length
  }

  /** `fetch` for the client: no network involved. */
  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers)
    const body = typeof init.body === 'string' ? init.body : undefined
    init.signal?.throwIfAborted()
    const answer = await this.handle(init.method ?? 'GET', url, headers, body)
    if (answer.network) throw new TypeError('fetch failed')
    return new Response(answer.body as BodyInit | null, { status: answer.status, headers: answer.headers })
  }

  /** Serves the same over HTTP on 127.0.0.1, for tests through the real server. */
  async listen(): Promise<string> {
    this.#server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const headers = new Headers()
        for (const [key, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(key, value)
        this.handle(
          req.method ?? 'GET',
          `${this.baseUrl}${req.url}`,
          headers,
          Buffer.concat(chunks).toString('utf8') || undefined,
        )
          .then((answer) => {
            if (answer.network) {
              req.socket.destroy()
              return
            }
            res.writeHead(answer.status, answer.headers)
            res.end(answer.body ? Buffer.from(answer.body as Uint8Array | string) : undefined)
          })
          .catch((error: unknown) => {
            res.writeHead(500)
            res.end(String(error))
          })
      })
    })
    await new Promise<void>((resolve) => this.#server!.listen(0, '127.0.0.1', resolve))
    const { port } = this.#server.address() as AddressInfo
    this.baseUrl = `http://127.0.0.1:${port}`
    return this.baseUrl
  }

  async close(): Promise<void> {
    const server = this.#server
    this.#server = null
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  async handle(
    method: string,
    href: string,
    headers: Headers,
    body: string | undefined,
  ): Promise<{ status: number; headers: Record<string, string>; body: string | Uint8Array | null; network?: boolean }> {
    const url = new URL(href)
    const path = decodeURIComponent(url.pathname)
    const record = (status: number) => this.log.push({ method, path: `${path}${url.search}`, status })
    const json = (status: number, value: unknown, extra: Record<string, string> = {}) => {
      record(status)
      return { status, headers: { 'content-type': 'application/json', ...extra }, body: JSON.stringify(value) }
    }
    const error = (status: number, code: string, message: string, extra: Record<string, string> = {}) =>
      json(status, { object: 'error', status, code, message }, extra)

    const failure = this.failures.find((f) => f.times > 0 && f.match.test(`${method} ${path}`))
    if (failure) {
      failure.times--
      if (failure.network) {
        record(0)
        return { status: 0, headers: {}, body: null, network: true }
      }
      return error(
        failure.status,
        failure.status === 429 ? 'rate_limited' : 'internal_server_error',
        'Injected failure',
        failure.retryAfter !== undefined ? { 'retry-after': String(failure.retryAfter) } : {},
      )
    }

    if (path.startsWith('/files/')) {
      if (headers.get('authorization')) return error(400, 'validation_error', 'File links must not carry the token')
      const key = path.slice('/files/'.length)
      if (Number(url.searchParams.get('epoch')) < this.epoch || this.expireOnce.delete(key)) {
        record(403)
        return {
          status: 403,
          headers: { 'content-type': 'application/xml' },
          body: '<Error>Request has expired</Error>',
        }
      }
      const file = this.files.get(key)
      if (!file) return error(404, 'object_not_found', 'No file')
      record(200)
      return {
        status: 200,
        headers: { 'content-type': mimeOf(key), 'content-length': String(file.byteLength) },
        body: file,
      }
    }

    if (headers.get('authorization') !== `Bearer ${TOKEN}`) return error(401, 'unauthorized', 'API token is invalid.')
    if (headers.get('notion-version') !== API_VERSION) return error(400, 'missing_version', 'Unknown version')
    this.#requests++
    if (this.rateLimitEvery && this.#requests % this.rateLimitEvery === 0)
      return error(429, 'rate_limited', 'Rate limited', { 'retry-after': '0' })

    const parts = path.split('/').filter(Boolean)
    const filter = url.searchParams.getAll('filter_properties')
    const pageSize = (value: unknown) => Math.min(100, Math.max(1, Number(value ?? 100)))
    const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {}

    if (method === 'POST' && path === '/v1/search') {
      const all = [
        ...[...this.pages.values()]
          .filter((p) => !this.hiddenFromSearch.has(p.id) && !this.templatePages.has(p.id) && !p.in_trash)
          .map((p) => this.#listPage(p, filter)),
        ...this.dataSources.values(),
      ]
      return json(200, paginate(all, parsed['start_cursor'], pageSize(parsed['page_size'])))
    }
    if (parts[1] === 'pages' && parts[2]) {
      const page = this.pages.get(parts[2])
      if (!page) return error(404, 'object_not_found', 'Could not find page.')
      if (parts[3] === 'properties' && parts[4]) {
        const value = Object.values(page.properties).find((p) => p.id === parts[4])
        if (!value) return error(404, 'object_not_found', 'No such property')
        const list = (value[value.type] as unknown[]) ?? []
        const items = list.map((item) => ({
          object: 'property_item',
          id: value.id,
          type: value.type,
          [value.type]: item,
        }))
        const result = paginate(
          items,
          url.searchParams.get('start_cursor'),
          pageSize(url.searchParams.get('page_size')),
        )
        return json(200, { ...result, type: 'property_item', property_item: { id: value.id, type: value.type } })
      }
      return json(200, this.#getPage(page, url.searchParams.has('filter_properties') ? filter : null))
    }
    if (parts[1] === 'blocks' && parts[2]) {
      if (this.unshared.has(parts[2])) return error(404, 'object_not_found', 'Could not find block.')
      if (parts[3] === 'children') {
        const children = this.childrenOf(parts[2])
        if (!children) return error(404, 'object_not_found', 'Could not find block.')
        const blocks = children.map((b) => this.#publicBlock(b))
        return json(
          200,
          paginate(blocks, url.searchParams.get('start_cursor'), pageSize(url.searchParams.get('page_size'))),
        )
      }
      const block = this.findBlock(parts[2])
      if (!block) return error(404, 'object_not_found', 'Could not find block.')
      return json(200, this.#publicBlock(block))
    }
    if (parts[1] === 'databases' && parts[2]) {
      const database = this.databases.get(parts[2])
      return database ? json(200, database) : error(404, 'object_not_found', 'Could not find database.')
    }
    if (parts[1] === 'data_sources' && parts[2]) {
      const source = this.dataSources.get(parts[2])
      if (!source) return error(404, 'object_not_found', 'Could not find data source.')
      if (parts[3] === 'query' && method === 'POST') return json(200, this.#query(source, parsed, filter))
      if (parts[3] === 'templates') {
        const list = this.templates.get(source.id) ?? []
        return json(200, { templates: list, has_more: false, next_cursor: null })
      }
      return json(200, source)
    }
    if (parts[1] === 'users' && parts[2]) {
      const user = this.users.get(parts[2])
      return user ? json(200, user) : error(404, 'object_not_found', 'Could not find user.')
    }
    return error(400, 'invalid_request_url', `Unknown endpoint ${method} ${path}`)
  }

  /** Property values with long lists cut at 25, as in page answers. */
  #getPage(page: Page, filter: string[] | null): Page {
    const properties: Record<string, PropertyValueObject> = {}
    for (const [name, value] of Object.entries(page.properties)) {
      if (filter && !filter.includes(value.id) && !filter.includes(name)) continue
      const shown = { ...cut(value) }
      if (shown.type === 'files') shown['files'] = (shown['files'] as never[]).map((f) => this.#signed(f))
      properties[name] = shown
    }
    return { ...page, properties, cover: this.#signed(page.cover), icon: this.#signedIcon(page.icon) }
  }

  #listPage(page: Page, filter: string[]): Page {
    const keep = filter.length ? filter : ['title']
    return this.#getPage(page, keep)
  }

  #query(source: DataSource, body: Record<string, unknown>, filter: string[]) {
    let rows = [...this.pages.values()].filter(
      (p) =>
        p.parent.type === 'data_source_id' &&
        p.parent.data_source_id === source.id &&
        !p.in_trash &&
        !this.templatePages.has(p.id),
    )
    rows.sort((a, b) => a.created_time.localeCompare(b.created_time) || a.id.localeCompare(b.id))
    const since = (body['filter'] as { created_time?: { on_or_after?: string } } | undefined)?.created_time?.on_or_after
    if (since) rows = rows.filter((r) => r.created_time >= since)
    const limited = rows.slice(0, this.queryLimit)
    const result = paginate(
      limited.map((r) => this.#getPage(r, filter.length ? filter : ['title'])),
      body['start_cursor'],
      Math.min(100, Number(body['page_size'] ?? 100)),
    )
    const incomplete = rows.length > this.queryLimit && !result.has_more
    return {
      ...result,
      type: 'page_or_data_source',
      page_or_data_source: {},
      ...(incomplete
        ? { request_status: { type: 'incomplete', incomplete_reason: 'query_result_limit_reached' } }
        : {}),
    }
  }

  childrenOf(id: string): StoredBlock[] | null {
    if (this.content.has(id)) return this.content.get(id)!
    const block = this.findBlock(id)
    if (!block) return null
    const synced = block['synced_block'] as { synced_from: { block_id: string } | null } | undefined
    // Like the real API, a duplicate of a synced block lists the children of its original.
    if (synced?.synced_from) return this.childrenOf(synced.synced_from.block_id)
    return block.kids ?? []
  }

  /** Block id → block and parent. Rebuilt when a lookup misses, because tests change the content in place. */
  #index = new Map<string, { block: StoredBlock; parent: Block['parent'] }>()

  #lookup(id: string): { block: StoredBlock; parent: Block['parent'] } | null {
    if (!this.#index.has(id)) this.#reindex()
    return this.#index.get(id) ?? null
  }

  #reindex(): void {
    this.#index.clear()
    const visit = (list: StoredBlock[], parent: Block['parent']) => {
      for (const block of list) {
        if (this.#index.has(block.id)) continue
        this.#index.set(block.id, { block, parent })
        if (block.kids) visit(block.kids, { type: 'block_id', block_id: block.id })
      }
    }
    for (const [owner, list] of this.content)
      visit(list, this.pages.has(owner) ? { type: 'page_id', page_id: owner } : { type: 'block_id', block_id: owner })
  }

  #parentOf(id: string): Block['parent'] {
    return this.#lookup(id)?.parent ?? { type: 'workspace', workspace: true }
  }

  findBlock(id: string): StoredBlock | null {
    return this.#lookup(id)?.block ?? null
  }

  #publicBlock(block: StoredBlock): Block {
    const { kids, ...rest } = block
    const copy = structuredClone(rest) as Block
    copy.parent = this.#parentOf(block.id)
    const value = copy[copy.type] as Record<string, unknown> | undefined
    if (value && ['image', 'video', 'audio', 'file', 'pdf'].includes(copy.type))
      Object.assign(value, this.#signed(value as never))
    if (copy.type === 'callout' && value) value['icon'] = this.#signedIcon(value['icon'] as never)
    copy.has_children = (kids?.length ?? 0) > 0 || copy.has_children
    return copy
  }

  /** Stored files carry a key instead of a link; answers get a freshly signed link. */
  #signed<T extends { type: string; file?: { url: string; expiry_time?: string } } | null>(file: T): T {
    if (file?.type !== 'file' || !file.file) return file
    const key = file.file.url.replace(/^key:/, '')
    return { ...file, file: { url: this.fileUrl(key), expiry_time: new Date(this.#clock + 3_600_000).toISOString() } }
  }

  #signedIcon<T>(icon: T): T {
    const i = icon as { type?: string; file?: { url: string }; custom_emoji?: { url: string } } | null
    if (!i) return icon
    if (i.type === 'file') return this.#signed(i as never)
    if (i.type === 'custom_emoji' && i.custom_emoji?.url.startsWith('key:'))
      return { ...i, custom_emoji: { ...i.custom_emoji, url: this.fileUrl(i.custom_emoji.url.slice(4)) } } as T
    return icon
  }
}

function cut(value: PropertyValueObject): PropertyValueObject {
  if (value.type === 'relation') {
    const list = value['relation'] as unknown[]
    return { ...value, relation: list.slice(0, 25), has_more: list.length > 25 }
  }
  if (value.type === 'people') return { ...value, people: (value['people'] as unknown[]).slice(0, 25) }
  return value
}

function paginate<T>(items: T[], cursor: unknown, size: number) {
  const start = typeof cursor === 'string' && cursor ? Number(Buffer.from(cursor, 'base64url').toString()) : 0
  const results = items.slice(start, start + size)
  const next = start + size < items.length ? Buffer.from(String(start + size)).toString('base64url') : null
  return { object: 'list', results, next_cursor: next, has_more: next !== null, type: 'block' }
}

function mimeOf(key: string): string {
  if (key.endsWith('.png')) return 'image/png'
  if (key.endsWith('.pdf')) return 'application/pdf'
  if (key.endsWith('.mp4')) return 'video/mp4'
  return 'application/octet-stream'
}
