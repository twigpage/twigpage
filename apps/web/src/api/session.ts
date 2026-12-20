/**
 * Small shared state between the API client and the app shell: the CSRF token of the current session, and what to do
 * when the server says the session has ended. Kept outside React so the client can be used anywhere.
 */
type Listener = () => void

let csrfToken: string | null = null
let person: string | null = null
let ended = false
let otherPerson = false
const expiredListeners = new Set<Listener>()
const renewedListeners = new Set<Listener>()
const endedListeners = new Set<Listener>()

function setEnded(next: boolean) {
  if (ended === next) return
  ended = next
  for (const listener of endedListeners) listener()
}

export const session = {
  get csrfToken(): string | null {
    return csrfToken
  },
  setCsrfToken(token: string | null): void {
    csrfToken = token
  },
  /** Who is signed in in this tab. Changes made here are sent only as this person. */
  get person(): string | null {
    return person
  },
  signedIn(id: string, token: string): void {
    person = id
    csrfToken = token
  },
  /**
   * Called by the client when a request answers `unauthenticated` although a session was expected, or with `byOther`
   * when somebody else has signed in in another tab.
   */
  expired(byOther = false): void {
    csrfToken = null
    otherPerson = byOther
    setEnded(true)
    for (const listener of expiredListeners) listener()
  },
  onExpired(listener: Listener): () => void {
    expiredListeners.add(listener)
    return () => expiredListeners.delete(listener)
  },
  /** Whether the server has said that nobody is signed in any more while the app stays open with unsent text. */
  get ended(): boolean {
    return ended
  },
  /** Whether the session ended because somebody else has signed in. */
  get byOther(): boolean {
    return otherPerson
  },
  /** The same person has signed in again: what waited can be sent. */
  renewed(token: string): void {
    csrfToken = token
    otherPerson = false
    setEnded(false)
    for (const listener of renewedListeners) listener()
  },
  onRenewed(listener: Listener): () => void {
    renewedListeners.add(listener)
    return () => renewedListeners.delete(listener)
  },
  onEndedChange(listener: Listener): () => void {
    endedListeners.add(listener)
    return () => endedListeners.delete(listener)
  },
}

/** The address to come back to after signing in. Only paths inside the app, never other origins. */
export function safeReturnTo(value: string | null | undefined): string {
  if (!value?.startsWith('/') || value.startsWith('//') || value.startsWith('/sign-in')) return '/'
  return value
}

export function signInUrl(returnTo: string): string {
  return `/api/v1/auth/login?returnTo=${encodeURIComponent(safeReturnTo(returnTo))}`
}
