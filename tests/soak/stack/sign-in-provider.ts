// Sign-in provider with the people of the soak test: signs in whoever is clicked. Never for anything real.
import { startDevProvider } from '../../../apps/server/src/dev/provider.ts'
import { PEOPLE } from '../people.ts'

const publicUrl = process.env.PUBLIC_URL
const issuer = process.env.OIDC_ISSUER
const clientId = process.env.OIDC_CLIENT_ID
if (!publicUrl || !issuer || !clientId) throw new Error('PUBLIC_URL, OIDC_ISSUER and OIDC_CLIENT_ID are needed.')
const provider = await startDevProvider({
  host: '0.0.0.0',
  // The same port inside and outside: the app reaches the provider under the address the browser uses.
  port: Number(new URL(issuer).port),
  issuer,
  clientId,
  redirectUris: [`${publicUrl}/api/v1/auth/callback`],
  postLogoutRedirectUris: [`${publicUrl}/sign-in`],
  people: Object.entries(PEOPLE).map(([id, person]) => ({
    id,
    name: person.name,
    email: `${id}@example.com`,
    groups: [...person.groups],
    description: person.does,
  })),
})
console.log(`Sign-in provider ready: ${provider.issuer}`)
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => void provider.close().then(() => process.exit(0)))
