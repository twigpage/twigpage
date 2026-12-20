import type { Monitor } from './monitor.ts'
import { errorText, sleep } from './util.ts'

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
export interface Answer<T> {
  status: number
  body: T
  /** Error code of the API, for example `stale_block`. */
  code: string | null
}

/** The request got no answer: whether the server did the work is not known. */
export class NoAnswer extends Error {}

/** HTTP API with an access token, or with the cookie of a signed-in browser. */
export class ApiClient {
  readonly who: string
  readonly #url: string
  readonly #headers: Record<string, string>
  readonly #monitor: Monitor

  constructor(monitor: Monitor, url: string, who: string, headers: Record<string, string>) {
    this.#monitor = monitor
    this.#url = url
    this.#headers = headers
    this.who = who
  }

  /** One request. Answers with any status, and throws `NoAnswer` when the connection failed. */
  async send<T = unknown>(
    method: Method,
    path: string,
    body?: unknown,
    options: { raw?: boolean } = {},
  ): Promise<Answer<T>> {
    const from = Date.now()
    const what = `${method} ${path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id').replace(/\?.*/, '')}`
    let response: Response
    let text: string
    try {
      response = await fetch(`${this.#url}/api/v1${path}`, {
        method,
        headers: {
          ...this.#headers,
          ...(body === undefined || options.raw ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: options.raw ? (body as BodyInit) : JSON.stringify(body) }),
        signal: AbortSignal.timeout(60_000),
      })
      text = await response.text()
    } catch (error) {
      this.#monitor.failure({ from, who: this.who, what, status: 0, detail: errorText(error) })
      throw new NoAnswer(`${what}: ${errorText(error)}`)
    }
    this.#monitor.time(`api ${what}`, Date.now() - from)
    if (response.status >= 500)
      this.#monitor.failure({ from, who: this.who, what, status: response.status, detail: text })
    const json = response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text
    return { status: response.status, body: json as T, code: json?.error?.code ?? null }
  }

  /** A request that must work. Repeats it while the server does not answer, so only for requests that may be repeated. */
  async ok<T = unknown>(method: Method, path: string, body?: unknown): Promise<T> {
    const end = Date.now() + 120_000
    for (;;) {
      const answer = await this.send<T>(method, path, body).catch((error: unknown) => {
        if (error instanceof NoAnswer && Date.now() < end) return null
        throw error
      })
      if (answer && answer.status < 300) return answer.body
      if (answer && answer.status !== 429 && (answer.status < 500 || Date.now() > end))
        throw new Error(`${method} ${path}: ${answer.status} ${JSON.stringify(answer.body).slice(0, 500)}`)
      await sleep(answer?.status === 429 ? 5000 : 1000)
    }
  }

  /** Bytes of a file. */
  async bytes(path: string): Promise<{ status: number; bytes: Buffer }> {
    const from = Date.now()
    try {
      const response = await fetch(`${this.#url}/api/v1${path}`, {
        headers: this.#headers,
        signal: AbortSignal.timeout(60_000),
      })
      const bytes = Buffer.from(await response.arrayBuffer())
      if (response.status >= 500)
        this.#monitor.failure({
          from,
          who: this.who,
          what: 'GET file',
          status: response.status,
          detail: bytes.toString('utf8'),
        })
      return { status: response.status, bytes }
    } catch (error) {
      this.#monitor.failure({ from, who: this.who, what: 'GET file', status: 0, detail: errorText(error) })
      throw new NoAnswer(errorText(error))
    }
  }
}

export const withToken = (monitor: Monitor, url: string, who: string, token: string): ApiClient =>
  new ApiClient(monitor, url, who, { authorization: `Bearer ${token}` })

/** Waits until the installation says that database and storage work. */
export async function ready(url: string, ms = 180_000): Promise<void> {
  const end = Date.now() + ms
  for (;;) {
    const ok = await fetch(`${url}/readyz`, { signal: AbortSignal.timeout(5000) }).then(
      async (response) => {
        await response.text()
        return response.ok
      },
      () => false,
    )
    if (ok) return
    if (Date.now() > end) throw new Error(`${url} was not ready within ${ms / 1000} s`)
    await sleep(250)
  }
}
