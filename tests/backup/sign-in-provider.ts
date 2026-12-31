// Sign-in provider of the backup test with the usual test people: signs in whoever is picked. Never for anything real.
import { startDevProvider } from '../../apps/server/src/dev/provider.ts'

const publicUrl = process.env.PUBLIC_URL
const issuer = process.env.OIDC_ISSUER
const clientId = process.env.OIDC_CLIENT_ID
if (!publicUrl || !issuer || !clientId) throw new Error('PUBLIC_URL, OIDC_ISSUER and OIDC_CLIENT_ID are needed.')
const provider = await startDevProvider({
  host: '0.0.0.0',
  port: Number(new URL(issuer).port),
  issuer,
  clientId,
  redirectUris: [`${publicUrl}/api/v1/auth/callback`],
  postLogoutRedirectUris: [`${publicUrl}/sign-in`],
})
console.log(`Sign-in provider ready: ${provider.issuer}`)
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => void provider.close().then(() => process.exit(0)))
