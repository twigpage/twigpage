import type { TokenScope } from '@twigpage/schema/api'

/** Who does something. Every service function that reads or writes user data takes an actor. */
export interface Actor {
  kind: 'user' | 'system'
  /** Null only for the system itself. */
  userId: string | null
  name: string
  isAdmin: boolean
  groupIds: readonly string[]
  /** True for requests with a token (API, MCP). Stored with every change. */
  agent: boolean
  scope: TokenScope
  sessionId: string | null
  tokenId: string | null
  /**
   * The address the request came from, for the audit log. Missing for work without a request, such as jobs.
   */
  ip?: string | null
  /**
   * Only for the anonymous reader of a published site (see `publishedReader` in `permissions`): it sees exactly these
   * pages, which all have the access root `accessRoot`, never more than `view`, and nothing else.
   */
  published?: { accessRoot: string; pageIds: ReadonlySet<string> }
}

/** For jobs and imports. Passes every permission check, so never use it on behalf of a request. */
export const systemActor = (name = 'System', userId: string | null = null): Actor => ({
  kind: 'system',
  userId,
  name,
  isAdmin: true,
  groupIds: [],
  agent: false,
  scope: 'write',
  sessionId: null,
  tokenId: null,
})
