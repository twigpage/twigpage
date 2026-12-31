import type { Actor } from './actor.ts'

/** The cookie with the session token. The editor's connection reads it as well, so it is shared. */
export const SESSION_COOKIE = 'twigpage_session'

/** Who sends a request, with the CSRF token of the session. */
export interface Authenticated {
  actor: Actor
  /** Only for sessions. */
  csrfToken: string | null
}
