import * as client from 'openid-client'
import type { Config } from '../config.ts'

/**
 * The connection to the sign-in provider. Discovery happens on first use and is repeated after a failure, so that the
 * server starts and serves signed-in people while the provider is down.
 */
export interface Provider {
  /** Throws `ProviderUnavailable` if the provider cannot be reached. */
  configuration(): Promise<client.Configuration>
}

export class ProviderUnavailable extends Error {
  constructor(cause: unknown) {
    super('The sign-in provider cannot be reached.', { cause })
    this.name = 'ProviderUnavailable'
  }
}

/** After a failed discovery, callers within this time get the same failure instead of waiting for another attempt. */
const RETRY_AFTER_MS = 5_000

export function createProvider(config: Config, now: () => number = Date.now): Provider {
  let ready: client.Configuration | null = null
  let pending: Promise<client.Configuration> | null = null
  let failure: { at: number; error: ProviderUnavailable } | null = null

  const discover = async (): Promise<client.Configuration> => {
    const auth = config.OIDC_CLIENT_SECRET ? client.ClientSecretPost(config.OIDC_CLIENT_SECRET) : client.None()
    try {
      return await client.discovery(new URL(config.OIDC_ISSUER), config.OIDC_CLIENT_ID, undefined, auth, {
        timeout: 10,
        ...(config.OIDC_ALLOW_HTTP ? { execute: [client.allowInsecureRequests] } : {}),
      })
    } catch (error) {
      throw new ProviderUnavailable(error)
    }
  }

  return {
    async configuration() {
      if (ready) return ready
      if (failure && now() - failure.at < RETRY_AFTER_MS) throw failure.error
      pending ??= discover().then(
        (result) => {
          ready = result
          failure = null
          pending = null
          return result
        },
        (error: ProviderUnavailable) => {
          failure = { at: now(), error }
          pending = null
          throw error
        },
      )
      return pending
    },
  }
}

/** Reads a claim by name; dots reach into objects, for providers that nest roles. */
export function readClaim(claims: Record<string, unknown>, name: string): unknown {
  if (name in claims) return claims[name]
  let value: unknown = claims
  for (const part of name.split('.')) {
    if (typeof value !== 'object' || value === null || !(part in value)) return undefined
    value = (value as Record<string, unknown>)[part]
  }
  return value
}

/**
 * The claim was left out because it was too large: providers then name it in `_claim_names` and point to another
 * source. We do not follow that source, so the old values must stay.
 */
export function claimOverflowed(claims: Record<string, unknown>, name: string): boolean {
  const names = claims._claim_names
  return typeof names === 'object' && names !== null && name in names
}
