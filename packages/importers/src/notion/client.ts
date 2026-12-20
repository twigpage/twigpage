import type { Block, Database, DataSource, List, Page, Templates, UserRef } from './types.ts'

/** Newest version of the API at the time of writing; the importer relies on its data sources and `in_trash`. */
export const API_VERSION = '2026-12-01'
export const API_URL = 'https://api.notion.com'

import type { FetchLike } from '../common/source.ts'

export type { FetchLike }

export interface ClientOptions {
  token: string
  /** Only for tests and proxies. */
  baseUrl?: string
  fetch?: FetchLike
  /** Average rate of the API; the source allows about three per second for each integration. */
  requestsPerSecond?: number
  maxRetries?: number
  timeoutMs?: number
  /** Largest file that is downloaded. */
  maxFileBytes?: number
  signal?: AbortSignal
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** An answer of the API that is not a success. `code` is the API's own error code. */
export class ApiError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
    this.name = 'ApiError'
  }
}

/** A file link that has expired or was refused; the caller fetches the object again for a fresh link. */
export class ExpiredLinkError extends Error {
  readonly status: number
  constructor(status: number) {
    super(`File link refused (${status})`)
    this.status = status
    this.name = 'ExpiredLinkError'
  }
}

export class FileTooLargeError extends Error {
  readonly limit: number
  constructor(limit: number) {
    super(`File larger than ${limit} bytes`)
    this.limit = limit
    this.name = 'FileTooLargeError'
  }
}

const RETRY_STATUS = new Set([409, 429, 500, 502, 503, 504, 529])

/**
 * Failures worth repeating: lost connections (`fetch` throws TypeError) and timeouts. Anything else, such as an address
 * the caller refuses to reach, fails at once.
 */
const transient = (error: unknown): boolean =>
  error instanceof TypeError ||
  (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))

export const abortableSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })

/** Ids and property ids may arrive encoded already; encode them exactly once. */
const encode = (value: string): string => {
  try {
    return encodeURIComponent(decodeURIComponent(value))
  } catch {
    return encodeURIComponent(value)
  }
}

type Query = Record<string, string | number | readonly string[] | undefined>

/**
 * A small client for the official API: one request at a time at the allowed rate, `Retry-After` on 429, retries with
 * backoff on server errors and timeouts, and downloads of the temporary file links without the token.
 */
export class ApiClient {
  readonly #options: Required<Omit<ClientOptions, 'signal'>> & { signal: AbortSignal | undefined }
  #nextSlot = 0
  #queue: Promise<unknown> = Promise.resolve()
  /** Requests sent, including repeated ones, for tests and the log. */
  requests = 0

  constructor(options: ClientOptions) {
    this.#options = {
      baseUrl: API_URL,
      fetch: (url, init) => fetch(url, init),
      requestsPerSecond: 3,
      maxRetries: 8,
      timeoutMs: 60_000,
      maxFileBytes: 200 * 1024 * 1024,
      sleep: abortableSleep,
      ...options,
      signal: options.signal,
    }
    this.#options.baseUrl = this.#options.baseUrl.replace(/\/+$/, '')
  }

  get baseUrl(): string {
    return this.#options.baseUrl
  }

  async request<T>(method: 'GET' | 'POST', path: string, query: Query = {}, body?: object): Promise<T> {
    const url = new URL(`${this.#options.baseUrl}/v1${path}`)
    const parts: string[] = []
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined) continue
      for (const one of Array.isArray(value) ? value : [value]) parts.push(`${key}=${encode(String(one))}`)
    }
    const target = parts.length ? `${url.href}?${parts.join('&')}` : url.href
    for (let attempt = 0; ; attempt++) {
      this.#options.signal?.throwIfAborted()
      await this.#slot()
      let response: Response
      try {
        this.requests++
        response = await this.#options.fetch(target, {
          method,
          headers: {
            authorization: `Bearer ${this.#options.token}`,
            'notion-version': API_VERSION,
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          redirect: 'error',
          signal: this.#timeout(),
        })
      } catch (error) {
        if (this.#options.signal?.aborted || attempt >= this.#options.maxRetries || !transient(error)) throw error
        await this.#backoff(attempt)
        continue
      }
      if (response.ok) return (await response.json()) as T
      const text = await response.text()
      let code = 'unknown'
      let message = text.slice(0, 300)
      try {
        const parsed = JSON.parse(text) as { code?: string; message?: string }
        code = parsed.code ?? code
        message = parsed.message ?? message
      } catch {
        // Not JSON, for example a proxy page; the status says enough.
      }
      if (!RETRY_STATUS.has(response.status) || attempt >= this.#options.maxRetries)
        throw new ApiError(response.status, code, `${method} ${path}: ${response.status} ${message}`)
      const retryAfter = Number(response.headers.get('retry-after'))
      if (response.status === 429 && Number.isFinite(retryAfter) && retryAfter >= 0) {
        // Every following request waits as well: the limit counts for the whole integration.
        this.#nextSlot = Math.max(this.#nextSlot, Date.now() + retryAfter * 1000)
      } else {
        await this.#backoff(attempt)
      }
    }
  }

  /** Waits for the next free slot. Slots are handed out in order, so parallel callers share the rate. */
  #slot(): Promise<void> {
    const wait = this.#queue.then(async () => {
      const now = Date.now()
      const delay = this.#nextSlot - now
      if (delay > 0) await this.#options.sleep(delay, this.#options.signal)
      this.#nextSlot = Math.max(now, this.#nextSlot) + 1000 / this.#options.requestsPerSecond
    })
    this.#queue = wait.catch(() => {})
    return wait
  }

  #timeout(): AbortSignal {
    const timeout = AbortSignal.timeout(this.#options.timeoutMs)
    return this.#options.signal ? AbortSignal.any([this.#options.signal, timeout]) : timeout
  }

  #backoff(attempt: number): Promise<void> {
    const ms = Math.min(30_000, 500 * 2 ** attempt) * (0.75 + Math.random() * 0.5)
    return this.#options.sleep(ms, this.#options.signal)
  }

  /** All results of a list endpoint. `body` is null for GET endpoints, which take the cursor in the query. */
  async *paginate<T>(path: string, query: Query = {}, body: object | null = null): AsyncGenerator<T, ListEnd> {
    let cursor: string | undefined
    for (;;) {
      const page = body
        ? await this.request<List<T>>('POST', path, query, {
            ...body,
            page_size: 100,
            ...(cursor ? { start_cursor: cursor } : {}),
          })
        : await this.request<List<T>>('GET', path, { ...query, page_size: 100, start_cursor: cursor })
      for (const item of page.results) yield item
      if (!page.has_more || !page.next_cursor) return { incomplete: page.request_status?.type === 'incomplete' }
      cursor = page.next_cursor
    }
  }

  page(id: string, propertyIds?: readonly string[]): Promise<Page> {
    return this.request('GET', `/pages/${encode(id)}`, propertyIds ? { filter_properties: propertyIds } : {})
  }
  block(id: string): Promise<Block> {
    return this.request('GET', `/blocks/${encode(id)}`)
  }
  children(id: string): AsyncGenerator<Block, ListEnd> {
    return this.paginate(`/blocks/${encode(id)}/children`)
  }
  database(id: string): Promise<Database> {
    return this.request('GET', `/databases/${encode(id)}`)
  }
  dataSource(id: string): Promise<DataSource> {
    return this.request('GET', `/data_sources/${encode(id)}`)
  }
  /** Rows with the given properties; without them the API returns only titles. */
  query(dataSourceId: string, propertyIds: readonly string[], body: object = {}): AsyncGenerator<Page, ListEnd> {
    return this.paginate(`/data_sources/${encode(dataSourceId)}/query`, { filter_properties: propertyIds }, body)
  }
  search(): AsyncGenerator<Page | DataSource, ListEnd> {
    return this.paginate('/search', {}, { sort: { timestamp: 'last_edited_time', direction: 'ascending' } })
  }
  propertyItems(pageId: string, propertyId: string): AsyncGenerator<Record<string, unknown>, ListEnd> {
    return this.paginate(`/pages/${encode(pageId)}/properties/${encode(propertyId)}`)
  }
  user(id: string): Promise<UserRef> {
    return this.request('GET', `/users/${encode(id)}`)
  }
  async templates(dataSourceId: string): Promise<Templates['templates']> {
    const all: Templates['templates'] = []
    let cursor: string | undefined
    do {
      const page = await this.request<Templates>('GET', `/data_sources/${encode(dataSourceId)}/templates`, {
        page_size: 100,
        start_cursor: cursor,
      })
      all.push(...page.templates)
      cursor = page.has_more && page.next_cursor ? page.next_cursor : undefined
    } while (cursor)
    return all
  }

  /**
   * Downloads a file link. The token is never sent: file links are signed. Server errors and timeouts are repeated;
   * a refusal (400, 401, 403, 404, 410) means the link expired, and the caller fetches a fresh one.
   */
  async download(url: string): Promise<{ body: Uint8Array; mime: string }> {
    for (let attempt = 0; ; attempt++) {
      this.#options.signal?.throwIfAborted()
      let response: Response
      try {
        response = await this.#options.fetch(url, { method: 'GET', redirect: 'follow', signal: this.#timeout() })
      } catch (error) {
        if (this.#options.signal?.aborted || attempt >= 4 || !transient(error)) throw error
        await this.#backoff(attempt)
        continue
      }
      if (response.ok) {
        const length = Number(response.headers.get('content-length'))
        if (length > this.#options.maxFileBytes) {
          await response.body?.cancel()
          throw new FileTooLargeError(this.#options.maxFileBytes)
        }
        const body = await readLimited(response, this.#options.maxFileBytes)
        const mime = (response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!.trim()
        return { body, mime }
      }
      await response.body?.cancel()
      if ([400, 401, 403, 404, 410].includes(response.status)) throw new ExpiredLinkError(response.status)
      if (attempt >= 4) throw new Error(`Download failed: ${response.status}`)
      await this.#backoff(attempt)
    }
  }
}

export interface ListEnd {
  /** The API stopped early, for example at its limit of results per query. */
  incomplete: boolean
}

async function readLimited(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      throw new FileTooLargeError(limit)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}
