import { generateKeyPairSync } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import Provider, { type Configuration, type JWK } from 'oidc-provider'

/**
 * A sign-in provider for development and tests. It knows a few made-up people and signs in whoever is clicked,
 * without passwords. Never use it for anything reachable from outside.
 */

export interface TestPerson {
  id: string
  name: string
  email: string
  emailVerified?: boolean
  /** Undefined: the claim is left out. */
  groups?: string[]
  /** Added to the claims as they are, for example `_claim_names` for a group list that was too long. */
  extraClaims?: Record<string, unknown>
  description?: string
}

export const TEST_PEOPLE: readonly TestPerson[] = [
  {
    id: 'ada',
    name: 'Ada Admin',
    email: 'ada@example.com',
    groups: ['twigpage-admins', 'engineering'],
    description: 'Administrator',
  },
  { id: 'ben', name: 'Ben Editor', email: 'ben@example.com', groups: ['engineering'], description: 'Edits most pages' },
  { id: 'cleo', name: 'Cleo Reader', email: 'cleo@example.com', groups: ['readers'], description: 'Reads, comments' },
  { id: 'dan', name: 'Dan Outsider', email: 'dan@example.com', groups: [], description: 'In no group' },
]

export interface DevProviderOptions {
  /** Address the browser and the server use. Default: `http://<host>:<port>`. */
  issuer?: string
  host?: string
  /** 0 picks a free port. */
  port?: number
  /**
   * Behind a reverse proxy that ends TLS: take scheme and host from its X-Forwarded headers. Without it, the provider
   * announces its endpoints with the scheme of the plain connection, and an `https` issuer gets `http` endpoints.
   */
  behindProxy?: boolean
  clientId: string
  /** Empty: a public client without secret. */
  clientSecret?: string
  redirectUris: string[]
  postLogoutRedirectUris?: string[]
  people?: readonly TestPerson[]
}

export interface DevProvider {
  issuer: string
  close(): Promise<void>
}

const escapeHtml = (text: string) =>
  text.replaceAll(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const page = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;color:#222}
h1{font-size:1.3rem}p{color:#555}form{margin:0}
button{display:block;width:100%;text-align:left;padding:.75rem 1rem;margin:.5rem 0;border:1px solid #ccc;border-radius:.5rem;background:#fff;font:inherit;cursor:pointer}
button:hover{border-color:#5b6cff;background:#f5f6ff}small{display:block;color:#666}.cancel{border:none;background:none;color:#666;text-align:center}
</style></head><body>${body}</body></html>`

const personButton = (person: TestPerson) =>
  `<button type="submit" name="account" value="${escapeHtml(person.id)}"><strong>${escapeHtml(person.name)}</strong>
  <small>${escapeHtml(person.email)}${person.groups?.length ? ` · ${escapeHtml(person.groups.join(', '))}` : ''}${
    person.description ? ` · ${escapeHtml(person.description)}` : ''
  }</small></button>`

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  let body = ''
  for await (const chunk of req) {
    body += chunk
    if (body.length > 10_000) throw new Error('Form too large')
  }
  return new URLSearchParams(body)
}

function send(res: ServerResponse, status: number, html: string) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(html)
}

export async function startDevProvider(options: DevProviderOptions): Promise<DevProvider> {
  const people = options.people ?? TEST_PEOPLE
  const host = options.host ?? '127.0.0.1'
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, host, () => resolve())
  })
  const port = (server.address() as AddressInfo).port
  const issuer = (options.issuer ?? `http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`).replace(/\/+$/, '')

  // A fresh key at every start: tokens of an earlier run are worthless anyway.
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' }) as JWK
  const configuration: Configuration = {
    clients: [
      {
        client_id: options.clientId,
        ...(options.clientSecret
          ? { client_secret: options.clientSecret, token_endpoint_auth_method: 'client_secret_post' as const }
          : { token_endpoint_auth_method: 'none' as const }),
        redirect_uris: options.redirectUris,
        post_logout_redirect_uris: options.postLogoutRedirectUris ?? [],
        grant_types: ['authorization_code'],
        response_types: ['code'],
      },
    ],
    jwks: { keys: [{ ...key, kid: 'dev', alg: 'RS256', use: 'sig' }] },
    cookies: { keys: [`dev-provider-${port}`] },
    pkce: { required: () => true },
    claims: {
      openid: ['sub'],
      profile: ['name', 'preferred_username', 'groups'],
      email: ['email', 'email_verified'],
    },
    // Put the claims into the ID token, as most providers do, so that no user info request is needed.
    conformIdTokenClaims: false,
    features: { devInteractions: { enabled: false }, rpInitiatedLogout: { enabled: true } },
    interactions: { url: (_ctx, interaction) => `/interaction/${interaction.uid}` },
    async findAccount(_ctx, id) {
      const person = people.find((p) => p.id === id)
      if (!person) return undefined
      return {
        accountId: id,
        async claims() {
          return {
            sub: id,
            name: person.name,
            preferred_username: id,
            email: person.email,
            email_verified: person.emailVerified ?? true,
            ...(person.groups ? { groups: person.groups } : {}),
            ...person.extraClaims,
          }
        },
      }
    },
    // No consent screen: the test provider trusts its only client.
    async loadExistingGrant(ctx) {
      const grantId = ctx.oidc.result?.consent?.grantId ?? ctx.oidc.session!.grantIdFor(ctx.oidc.client!.clientId)
      if (grantId) return ctx.oidc.provider.Grant.find(grantId)
      const grant = new ctx.oidc.provider.Grant({
        clientId: ctx.oidc.client!.clientId,
        accountId: ctx.oidc.session!.accountId!,
      })
      grant.addOIDCScope('openid profile email')
      await grant.save()
      return grant
    },
  }
  const provider = new Provider(issuer, configuration)
  provider.proxy = options.behindProxy ?? false
  provider.on('server_error', (_ctx, error) => console.error('Dev sign-in provider error', error))
  const handleProvider = provider.callback()

  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', issuer)
    const match = /^\/interaction\/([\w-]+)(\/login|\/abort)?$/.exec(url.pathname)
    if (url.pathname === '/' && req.method === 'GET') {
      send(
        res,
        200,
        page(
          'Test sign-in',
          `<h1>Test sign-in provider</h1><p>For development only. Open the app and choose “Sign in”; these people can be picked there:</p>
          <ul>${people.map((p) => `<li>${escapeHtml(p.name)} (${escapeHtml(p.email)})</li>`).join('')}</ul>`,
        ),
      )
      return
    }
    if (!match) {
      handleProvider(req, res)
      return
    }
    void (async () => {
      const details = await provider.interactionDetails(req, res)
      if (match[2] === '/abort' && req.method === 'POST') {
        await provider.interactionFinished(
          req,
          res,
          { error: 'access_denied', error_description: 'The person cancelled the sign-in.' },
          { mergeWithLastSubmission: false },
        )
        return
      }
      if (match[2] === '/login' && req.method === 'POST') {
        const accountId = (await readForm(req)).get('account') ?? ''
        if (!people.some((p) => p.id === accountId)) {
          send(res, 400, page('Unknown person', '<h1>Unknown person</h1>'))
          return
        }
        await provider.interactionFinished(req, res, { login: { accountId } }, { mergeWithLastSubmission: false })
        return
      }
      if (details.prompt.name !== 'login') {
        // Consent is granted by `loadExistingGrant`; any other prompt simply continues.
        await provider.interactionFinished(req, res, {}, { mergeWithLastSubmission: true })
        return
      }
      const uid = escapeHtml(details.uid)
      send(
        res,
        200,
        page(
          'Choose a test person',
          `<h1>Sign in as …</h1><p>Test sign-in for development. Nobody needs a password here.</p>
          <form method="post" action="/interaction/${uid}/login">${people.map(personButton).join('')}</form>
          <form method="post" action="/interaction/${uid}/abort"><button class="cancel" type="submit">Cancel</button></form>`,
        ),
      )
    })().catch((error: unknown) => {
      if (!res.headersSent)
        send(res, 400, page('Sign-in failed', `<h1>Sign-in failed</h1><p>${escapeHtml(String(error))}</p>`))
    })
  })

  return {
    issuer,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}
