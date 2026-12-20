import { describe, expect, test } from 'vitest'
import { ApiClient, ApiError, ExpiredLinkError, FileTooLargeError } from '../../src/notion/client.ts'
import { type FakeApi, TOKEN } from './fake-api.ts'
import { buildWorkspace, IDS } from './workspace.ts'

const make = (api: FakeApi, sleeps: number[] = [], extra: Partial<ConstructorParameters<typeof ApiClient>[0]> = {}) =>
  new ApiClient({
    token: TOKEN,
    baseUrl: api.baseUrl,
    fetch: api.fetch,
    requestsPerSecond: 10_000,
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    ...extra,
  })

describe('API client', () => {
  test('reads all pages of a list', async () => {
    const api = buildWorkspace({ tasks: 250 })
    const client = make(api)
    const rows = []
    for await (const row of client.query(IDS.tasks, ['title'])) rows.push(row)
    expect(rows).toHaveLength(250)
    expect(new Set(rows.map((r) => r.id)).size).toBe(250)
    expect(api.requestsTo(/\/query/)).toBe(3)
  })

  test('keeps to the rate: about three requests per second', async () => {
    const api = buildWorkspace()
    const sleeps: number[] = []
    const client = make(api, sleeps, { requestsPerSecond: 3 })
    const started = Date.now()
    for (let i = 0; i < 4; i++) await client.page(IDS.handbook)
    // The fake sleep returns at once, so the waits add up to what three more requests had to wait.
    const waited = sleeps.reduce((a, b) => a + b, 0)
    expect(waited + (Date.now() - started)).toBeGreaterThanOrEqual(900)
  })

  test('waits as long as Retry-After says, then repeats', async () => {
    const api = buildWorkspace()
    api.fail(/GET \/v1\/pages/, 429, 2, { retryAfter: 7 })
    const sleeps: number[] = []
    const client = make(api, sleeps)
    const page = await client.page(IDS.handbook)
    expect(page.id).toBe(IDS.handbook)
    expect(Math.max(...sleeps)).toBeGreaterThan(6000)
    expect(api.requestsTo(/GET \/v1\/pages/)).toBe(3)
  })

  test('repeats server errors, timeouts and lost connections with growing pauses', async () => {
    const api = buildWorkspace()
    api.fail(/children/, 502, 1)
    api.fail(/children/, 503, 1)
    api.fail(/children/, 0, 1, { network: true })
    const sleeps: number[] = []
    const client = make(api, sleeps)
    const children = []
    for await (const block of client.children(IDS.handbook)) children.push(block)
    expect(children.length).toBeGreaterThan(10)
    const pauses = sleeps.filter((ms) => ms > 100)
    expect(pauses).toHaveLength(3)
    expect(pauses[2]!).toBeGreaterThan(pauses[0]! * 1.5)
  })

  test('gives up after the last retry and on errors that repetition cannot fix', async () => {
    const api = buildWorkspace()
    api.fail(/GET \/v1\/pages/, 500, 100)
    await expect(make(api, [], { maxRetries: 2 }).page(IDS.handbook)).rejects.toThrow(ApiError)
    expect(api.requestsTo(/GET \/v1\/pages/)).toBe(3)
    await expect(make(api).database('00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({ status: 404 })
    const other = buildWorkspace()
    const wrong = new ApiClient({ token: 'wrong', baseUrl: other.baseUrl, fetch: other.fetch })
    await expect(wrong.page(IDS.handbook)).rejects.toMatchObject({ status: 401, code: 'unauthorized' })
  })

  test('sends the version header and the token only to the API', async () => {
    const api = buildWorkspace()
    const seen: { url: string; auth: string | null; version: string | null }[] = []
    const client = make(api, [], {
      fetch: (url, init) => {
        const headers = new Headers(init.headers)
        seen.push({ url, auth: headers.get('authorization'), version: headers.get('notion-version') })
        return api.fetch(url, init)
      },
    })
    const page = await client.page(IDS.handbook)
    const cover = page.cover?.type === 'file' ? page.cover.file.url : ''
    await client.download(cover)
    expect(seen[0]!.auth).toBe(`Bearer ${TOKEN}`)
    expect(seen[0]!.version).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(seen[1]!.url).toBe(cover)
    expect(seen[1]!.auth).toBeNull()
  })

  test('reports expired file links and files above the limit', async () => {
    const api = buildWorkspace()
    const client = make(api)
    const page = await client.page(IDS.handbook)
    const url = page.cover?.type === 'file' ? page.cover.file.url : ''
    api.epoch++
    await expect(client.download(url)).rejects.toThrow(ExpiredLinkError)
    const fresh = await client.page(IDS.handbook)
    const again = fresh.cover?.type === 'file' ? fresh.cover.file.url : ''
    expect((await client.download(again)).body.byteLength).toBe(64)
    await expect(make(api, [], { maxFileBytes: 10 }).download(again)).rejects.toThrow(FileTooLargeError)
  })

  test('stops when the run is cancelled', async () => {
    const api = buildWorkspace()
    const controller = new AbortController()
    const client = make(api, [], { signal: controller.signal })
    controller.abort(new Error('cancelled'))
    await expect(client.page(IDS.handbook)).rejects.toThrow('cancelled')
  })
})
