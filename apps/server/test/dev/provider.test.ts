import { createServer } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { type DevProvider, startDevProvider } from '../../src/dev/provider.ts'

describe('test sign-in provider', () => {
  let provider: DevProvider | undefined
  let port = 0
  afterEach(async () => {
    await provider?.close()
    provider = undefined
  })

  async function endpoints(behindProxy: boolean) {
    port = await freePort()
    provider = await startDevProvider({
      issuer: 'https://sign-in.example.com',
      port,
      clientId: 'test',
      redirectUris: ['https://app.example.com/api/v1/auth/callback'],
      behindProxy,
    })
    // A plain connection that carries what a proxy ending TLS sends along.
    const reply = await fetch(`http://127.0.0.1:${port}/.well-known/openid-configuration`, {
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'sign-in.example.com' },
    })
    return (await reply.json()) as { issuer: string; authorization_endpoint: string; token_endpoint: string }
  }

  it('behind a proxy that ends TLS, announces its endpoints with https', async () => {
    const metadata = await endpoints(true)
    expect(metadata.issuer).toBe('https://sign-in.example.com')
    expect(metadata.authorization_endpoint).toBe('https://sign-in.example.com/auth')
    expect(metadata.token_endpoint).toBe('https://sign-in.example.com/token')
  })

  it('without that setting, ignores the forwarded headers', async () => {
    expect((await endpoints(false)).token_endpoint).toBe(`http://127.0.0.1:${port}/token`)
  })
})

function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })
}
