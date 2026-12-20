import type { TestApp } from '../harness.ts'

/**
 * A minimal browser for the sign-in flow: it keeps cookies per site, talks to the test provider over HTTP and to the
 * application through `inject`, and follows redirects between both by hand.
 */
export class Browser {
  readonly appCookies = new Map<string, string>()
  readonly providerCookies = new Map<string, string>()
  readonly #app: TestApp
  readonly #issuer: string
  readonly #ip: string

  constructor(app: TestApp, issuer: string, ip = '127.0.0.1') {
    this.#app = app
    this.#issuer = issuer
    this.#ip = ip
  }

  get sessionCookie(): string | undefined {
    return this.appCookies.get('twigpage_session')
  }

  #cookieHeader(jar: Map<string, string>): string {
    return [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
  }

  /** A request to the application, with this browser's cookies. `url` is a path or an address on PUBLIC_URL. */
  async app(method: 'GET' | 'POST', url: string, headers: Record<string, string> = {}) {
    const path = url.startsWith('http') ? url.slice(new URL(url).origin.length) : url
    const response = await this.#app.http.inject({
      method,
      url: path,
      remoteAddress: this.#ip,
      headers: { cookie: this.#cookieHeader(this.appCookies), ...headers },
    })
    this.#keepCookies(response.cookies)
    return { status: response.statusCode, location: response.headers.location as string | undefined, response }
  }

  #keepCookies(cookies: readonly { name: string; value: string; maxAge?: number; expires?: Date }[]) {
    for (const cookie of cookies) {
      const expired = cookie.maxAge === 0 || (cookie.expires && cookie.expires.getTime() < Date.now()) || !cookie.value
      if (expired) this.appCookies.delete(cookie.name)
      else this.appCookies.set(cookie.name, cookie.value)
    }
  }

  async #provider(url: string, init: { method?: string; body?: string } = {}) {
    const response = await fetch(url, {
      method: init.method ?? 'GET',
      redirect: 'manual',
      headers: {
        cookie: this.#cookieHeader(this.providerCookies),
        ...(init.body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      },
      ...(init.body ? { body: init.body } : {}),
    })
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split(';')
      const [name, ...rest] = pair!.split('=')
      const value = rest.join('=')
      const expired = attributes.some((a) => /^\s*expires=Thu, 01 Jan 1970/i.test(a) || /^\s*max-age=0\b/i.test(a))
      if (expired || !value) this.providerCookies.delete(name!.trim())
      else this.providerCookies.set(name!.trim(), value)
    }
    return response
  }

  /**
   * Starts at the provider and goes on until it sends the browser back to the application. On the page that lists
   * the people, `choose` picks one (or cancels). Returns the address on the application.
   */
  async throughProvider(start: string, choose: { account: string } | 'cancel'): Promise<string> {
    let url = start
    for (let step = 0; step < 20; step++) {
      if (!url.startsWith(this.#issuer)) return url
      const response = await this.#provider(url)
      if (response.status >= 300 && response.status < 400) {
        url = new URL(response.headers.get('location')!, url).href
        continue
      }
      const html = await response.text()
      const login = /action="(\/interaction\/[\w-]+\/login)"/.exec(html)
      if (response.status !== 200 || !login) throw new Error(`Unexpected provider page ${response.status}: ${html}`)
      const action = choose === 'cancel' ? login[1]!.replace(/\/login$/, '/abort') : login[1]!
      const body = choose === 'cancel' ? '' : `account=${encodeURIComponent(choose.account)}`
      const posted = await this.#provider(new URL(action, this.#issuer).href, { method: 'POST', body })
      if (posted.status < 300 || posted.status >= 400) throw new Error(`Login form answered ${posted.status}`)
      url = new URL(posted.headers.get('location')!, url).href
    }
    throw new Error('Too many redirects at the provider')
  }

  /** Starts the sign-in and returns the callback address, without calling it. */
  async startSignIn(account: string | 'cancel', returnTo?: string): Promise<string> {
    const query = returnTo === undefined ? '' : `?returnTo=${encodeURIComponent(returnTo)}`
    const login = await this.app('GET', `/api/v1/auth/login${query}`)
    if (login.status !== 302 || !login.location) throw new Error(`Login answered ${login.status}`)
    if (!login.location.startsWith(this.#issuer)) return login.location
    return this.throughProvider(login.location, account === 'cancel' ? 'cancel' : { account })
  }

  /** The whole sign-in. Returns where the application sends the browser at the end. */
  async signIn(account: string | 'cancel', returnTo?: string): Promise<string> {
    const callback = await this.startSignIn(account, returnTo)
    if (!callback.includes('/api/v1/auth/callback')) return callback
    const result = await this.app('GET', callback)
    if (result.status !== 302) throw new Error(`Callback answered ${result.status}: ${result.response.body}`)
    return result.location!
  }

  /** An API request with the session cookie, like the web app. */
  async api(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown, csrfToken?: string) {
    const response = await this.#app.http.inject({
      method,
      url: `/api/v1${path}`,
      remoteAddress: this.#ip,
      headers: {
        cookie: this.#cookieHeader(this.appCookies),
        ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    })
    this.#keepCookies(response.cookies)
    return { status: response.statusCode, body: response.json() }
  }
}
