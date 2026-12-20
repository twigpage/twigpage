import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { importFetch } from '../../src/imports/fetch.ts'

/**
 * The token of an import goes to the source's API only. Two servers on 127.0.0.1 with different ports are two
 * origins: the first plays the API, the second a file host it redirects to.
 */

interface Seen {
  path: string
  authorization: string | undefined
}

function host(name: string, seen: Seen[], route: (path: string) => string | null): Promise<Server> {
  const server = createServer((request, response) => {
    const headers: IncomingHttpHeaders = request.headers
    seen.push({ path: `${name}${request.url}`, authorization: headers.authorization })
    const location = route(request.url ?? '/')
    if (location) response.writeHead(302, { location }).end()
    else response.writeHead(200, { 'content-type': 'text/plain' }).end(`${name} answered`)
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

const origin = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`

describe('redirects of import requests', () => {
  const seen: Seen[] = []
  let api: Server
  let files: Server

  beforeAll(async () => {
    files = await host('files', seen, (path) => (path === '/back' ? `${origin(api)}/landing` : null))
    api = await host('api', seen, (path) => {
      if (path === '/same') return '/landing'
      if (path === '/away') return `${origin(files)}/file`
      if (path === '/away-and-back') return `${origin(files)}/back`
      if (path === '/private') return 'https://10.0.0.1/file'
      return null
    })
  })
  afterAll(async () => {
    await Promise.all([api, files].map((s) => new Promise((resolve) => s.close(resolve))))
  })

  const fetchFor = () => importFetch({ allow: ['127.0.0.1'], apiUrl: origin(api), maxBytes: 1000 })
  const withToken = { method: 'GET', headers: { authorization: 'Bearer example-token' }, redirect: 'follow' as const }
  const run = async (path: string) => {
    seen.length = 0
    const response = await fetchFor()(`${origin(api)}${path}`, withToken)
    return { text: await response.text(), seen: [...seen] }
  }

  it('keeps the token on a redirect within the API origin', async () => {
    const { text, seen: hops } = await run('/same')
    expect(text).toBe('api answered')
    expect(hops).toEqual([
      { path: 'api/same', authorization: 'Bearer example-token' },
      { path: 'api/landing', authorization: 'Bearer example-token' },
    ])
  })

  it('drops the token when a redirect goes to another origin', async () => {
    const { text, seen: hops } = await run('/away')
    expect(text).toBe('files answered')
    expect(hops).toEqual([
      { path: 'api/away', authorization: 'Bearer example-token' },
      { path: 'files/file', authorization: undefined },
    ])
  })

  it('does not take the token up again when a later hop returns to the API', async () => {
    const { seen: hops } = await run('/away-and-back')
    expect(hops.map((h) => h.authorization)).toEqual(['Bearer example-token', undefined, undefined])
  })

  it('refuses a redirect into a private network, and any redirect when the caller asks for errors', async () => {
    await expect(fetchFor()(`${origin(api)}/private`, withToken)).rejects.toThrow(/private or reserved network/)
    await expect(fetchFor()(`${origin(api)}/away`, { ...withToken, redirect: 'error' })).rejects.toThrow(/Redirect/)
  })
})
