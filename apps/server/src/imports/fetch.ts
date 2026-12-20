import type { FetchLike } from '@twigpage/importers'
import { OutboundAllowList, OutboundError, outboundRequest } from '../core/outbound.ts'

export interface ImportFetchOptions {
  /** Entries of `OUTBOUND_ALLOW`. */
  allow: readonly string[]
  /** Address of the source's API. Only requests to it may carry the token. */
  apiUrl: string
  /** Largest answer that is read; for files the importer refuses anything larger anyway. */
  maxBytes: number
}

const API_TIMEOUT_MS = 60_000
const FILE_TIMEOUT_MS = 10 * 60_000
const MAX_REDIRECTS = 3
const API_MAX_BYTES = 50 * 1024 * 1024

/**
 * `fetch` for importers on top of the outbound guard: every address, including every redirect hop, is resolved and
 * refused if it lies in a private network that `OUTBOUND_ALLOW` does not name. Requests to the API keep their headers;
 * a redirect to another origin loses them, so the token never leaves the API host. Files come from the hosts the API
 * names in its answers, which change with every link, so they are not on a fixed list; the guard still applies.
 */
export function importFetch(options: ImportFetchOptions): FetchLike {
  const allow = new OutboundAllowList(options.allow)
  const api = new URL(options.apiUrl)
  return async (url, init) => {
    init.signal?.throwIfAborted()
    let target = new URL(url)
    const headers = plainHeaders(init.headers)
    const toApi = target.origin === api.origin
    for (let hop = 0; ; hop++) {
      if (target.origin !== api.origin) delete headers.authorization
      const response = await send(target, init, headers, allow, toApi, options.maxBytes)
      const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null
      if (!location) return response
      if (init.redirect === 'error' || hop >= MAX_REDIRECTS) throw new TypeError(`Redirect from ${target.host} refused`)
      target = new URL(location, target)
    }
  }
}

async function send(
  url: URL,
  init: RequestInit,
  headers: Record<string, string>,
  allow: OutboundAllowList,
  toApi: boolean,
  maxBytes: number,
): Promise<Response> {
  const body = typeof init.body === 'string' ? init.body : undefined
  if (init.body != null && body === undefined) throw new TypeError('Only text bodies are sent')
  try {
    const answer = await abortable(
      outboundRequest(
        url,
        { method: init.method ?? 'GET', headers, ...(body === undefined ? {} : { body }) },
        {
          allow,
          timeoutMs: toApi ? API_TIMEOUT_MS : FILE_TIMEOUT_MS,
          // One byte more than allowed, so that the importer sees that a file is too large.
          maxResponseBytes: toApi ? API_MAX_BYTES : maxBytes + 1,
          // Plain http only where an administrator allowed the host, as for webhooks.
          allowHttp: 'allowed-hosts',
        },
      ),
      init.signal ?? undefined,
    )
    const responseHeaders = new Headers()
    for (const [key, value] of Object.entries(answer.headers)) {
      if (value === undefined) continue
      for (const one of Array.isArray(value) ? value : [value]) responseHeaders.append(key, one)
    }
    const empty = answer.status === 204 || answer.status === 304
    return new Response(empty ? null : new Uint8Array(answer.body), { status: answer.status, headers: responseHeaders })
  } catch (error) {
    // The importer retries network failures (TypeError, as fetch throws them) but not refused addresses.
    if (error instanceof OutboundError && error.code !== 'blocked' && error.code !== 'invalid_url')
      throw new TypeError(error.message, { cause: error })
    throw error
  }
}

function plainHeaders(input: HeadersInit | undefined): Record<string, string> {
  const result: Record<string, string> = {}
  new Headers(input).forEach((value, key) => {
    result[key] = value
  })
  return result
}

/** The outbound request has its own deadline; the run's signal must stop waiting for it as well. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
