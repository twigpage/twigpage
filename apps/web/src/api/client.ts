import {
  AccessInfo,
  AdminUser,
  ApiToken,
  AuditEntry,
  Backlink,
  CreatedToken,
  CreatedWebhook,
  type CreatePage,
  type CreateToken,
  DeletedSpace,
  ErrorBody,
  type ErrorCode,
  FileInfo,
  Group,
  GroupMember,
  HostKey,
  ImportRun,
  InstanceInfo,
  LogoutResult,
  Me,
  type MovePage,
  type Notification,
  NotificationList,
  Page,
  PagePublishing,
  PageVersion,
  PickerGroup,
  PickerUser,
  PublishRun,
  PublishSite,
  type PublishTarget,
  PublishTestResult,
  RecentPage,
  type SaveGrants,
  SearchResult,
  type SetVerification,
  Space,
  TitleHit,
  TopLevel,
  TrashItem,
  TreeNode,
  type UpdatePage,
  type UserSettings,
  Webhook,
  WebhookDelivery,
  WebhookTestResult,
} from '@twigpage/schema/api'
import { z } from 'zod'
import { ApiError, isApiError } from './errors.ts'
import { session } from './session.ts'

export const API_BASE = '/api/v1'

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
type QueryValue = string | number | boolean | null | undefined
export interface RequestOptions {
  query?: Record<string, QueryValue>
  body?: unknown
  signal?: AbortSignal
  /** Requests that are expected to fail without a session (for example `/me` at start) do not end the session. */
  allowUnauthenticated?: boolean
  /** The same for every attempt of one change, so that the server makes it only once (`Idempotency-Key`). */
  key?: string | undefined
}

function buildUrl(path: string, query?: Record<string, QueryValue>): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value))
  }
  const search = params.toString()
  return `${API_BASE}${path}${search ? `?${search}` : ''}`
}

/** Changes go through `withCurrentToken`. */
const send = (method: Method, path: string, options: RequestOptions): Promise<Response> =>
  method === 'GET' ? sendOnce(method, path, options) : withCurrentToken(() => sendOnce(method, path, options))

let asking: Promise<void> | null = null

/**
 * Runs a request that changes something. A refusal with status 403 may only mean that the person has signed in again in
 * another tab, which gives the session a new security token: then it is sent once more with that. If somebody else has
 * signed in there, nothing is sent as them: the session counts as ended here, and what waits stays in the tab.
 */
export async function withCurrentToken<T>(attempt: () => Promise<T>): Promise<T> {
  const sent = session.csrfToken
  try {
    return await attempt()
  } catch (error) {
    if (!sent || !isApiError(error) || error.status !== 403) throw error
    if (session.csrfToken === sent) {
      // Several changes may be refused at once: one look is enough.
      asking ??= lookAtSession(sent).finally(() => {
        asking = null
      })
      await asking
    }
    if (session.ended) throw new ApiError('unauthenticated', 'Somebody else has signed in.', 401)
    if (!session.csrfToken || session.csrfToken === sent) throw error
    return attempt()
  }
}

async function lookAtSession(sent: string): Promise<void> {
  try {
    const me = await api.me()
    if (me.csrfToken === sent) return
    if (session.person !== null && me.user.id !== session.person) session.expired(true)
    else session.signedIn(me.user.id, me.csrfToken)
  } catch {
    // Not signed in, or not reached: the refusal stands, and the next request will tell more.
  }
}

async function sendOnce(method: Method, path: string, options: RequestOptions): Promise<Response> {
  const headers: Record<string, string> = { accept: 'application/json' }
  const isForm = options.body instanceof FormData
  if (options.body !== undefined && !isForm) headers['content-type'] = 'application/json'
  if (method !== 'GET' && session.csrfToken) headers['x-csrf-token'] = session.csrfToken
  if (options.key) headers['idempotency-key'] = options.key
  let response: Response
  try {
    response = await fetch(buildUrl(path, options.query), {
      method,
      headers,
      credentials: 'same-origin',
      body: options.body === undefined ? undefined : isForm ? (options.body as FormData) : JSON.stringify(options.body),
      signal: options.signal,
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new ApiError('network', 'The server could not be reached.', 0)
  }
  if (response.ok) return response
  throw await toError(response, options)
}

async function toError(response: Response, options: RequestOptions): Promise<ApiError> {
  let parsed: { code: ErrorCode; message: string; details?: unknown } | null = null
  try {
    const result = ErrorBody.safeParse(await response.json())
    if (result.success) parsed = result.data.error
  } catch {
    // Proxies answer with HTML; the status code below still says enough.
  }
  const code: ErrorCode = parsed?.code ?? fallbackCode(response.status)
  if (code === 'unauthenticated' && !options.allowUnauthenticated) session.expired()
  return new ApiError(code, parsed?.message ?? response.statusText, response.status, parsed?.details)
}

function fallbackCode(status: number): ErrorCode {
  if (status === 401) return 'unauthenticated'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not_found'
  if (status === 409) return 'conflict'
  if (status === 413) return 'too_large'
  if (status === 429) return 'rate_limited'
  if (status >= 400 && status < 500) return 'bad_request'
  return 'internal'
}

/** Sends a request and checks the answer against the contract. A wrong answer is a bug, not a user error. */
export async function request<T extends z.ZodType>(
  method: Method,
  path: string,
  schema: T,
  options: RequestOptions = {},
): Promise<z.output<T>> {
  const response = await send(method, path, options)
  const data: unknown = response.status === 204 ? undefined : await response.json()
  const result = schema.safeParse(data)
  if (!result.success) {
    console.error(`Unexpected answer from ${method} ${path}`, result.error.issues)
    throw new ApiError(
      'invalid_response',
      'The server sent an unexpected answer.',
      response.status,
      result.error.issues,
    )
  }
  return result.data
}

/** For answers without a body worth checking (`{ ok: true }`, 204). */
export async function requestVoid(method: Method, path: string, options: RequestOptions = {}): Promise<void> {
  await send(method, path, options)
}

const list = <T extends z.ZodType>(item: T) => z.array(item)
const items = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable().optional() })
const p = encodeURIComponent

/**
 * One function per route. Screens never build URLs themselves, so a changed route is fixed in one place.
 */
export const api = {
  // Instance and session
  instance: (signal?: AbortSignal) => request('GET', '/instance', InstanceInfo, { signal, allowUnauthenticated: true }),
  me: (signal?: AbortSignal) => request('GET', '/me', Me, { signal, allowUnauthenticated: true }),
  updateMe: (settings: Partial<UserSettings>) => request('PATCH', '/me', Me, { body: { settings } }),
  signOut: () => request('POST', '/auth/logout', LogoutResult),
  tokens: () => request('GET', '/me/tokens', list(ApiToken)),
  createToken: (body: z.input<typeof CreateToken>) => request('POST', '/me/tokens', CreatedToken, { body }),
  revokeToken: (id: string) => requestVoid('DELETE', `/me/tokens/${p(id)}`),

  // Spaces and tree
  spaces: (signal?: AbortSignal) => request('GET', '/spaces', list(Space), { signal }),
  createSpace: (body: { name: string; icon?: string | null; description?: string | null; language?: string }) =>
    request('POST', '/spaces', Space, { body }),
  updateSpace: (
    id: string,
    body: { name?: string; icon?: string | null; description?: string | null; language?: string },
  ) => request('PATCH', `/spaces/${p(id)}`, Space, { body }),
  /** The server asks for the space's name again, so a slip of the mouse deletes nothing. */
  deleteSpace: (id: string, confirm: string) => requestVoid('DELETE', `/spaces/${p(id)}`, { query: { confirm } }),
  spaceAccess: (id: string) => request('GET', `/spaces/${p(id)}/grants`, AccessInfo),
  saveSpaceGrants: (id: string, body: SaveGrants) => request('PUT', `/spaces/${p(id)}/grants`, AccessInfo, { body }),
  /** Children of a page. The top level of a space comes from `topLevels`. */
  children: (spaceId: string, parentId: string, signal?: AbortSignal) =>
    request('GET', `/spaces/${p(spaceId)}/tree`, list(TreeNode), { signal, query: { parentId } }),
  /** The top level of up to 100 spaces. Spaces that cannot be seen are missing in the answer. */
  topLevels: (spaceIds: readonly string[]) =>
    request('GET', '/tree', list(TopLevel), { query: { spaceIds: spaceIds.join(',') } }),
  /** The page and its visible ancestors, outermost first. */
  path: (id: string, signal?: AbortSignal) => request('GET', `/pages/${p(id)}/path`, list(TreeNode), { signal }),
  favorites: (signal?: AbortSignal) => request('GET', '/me/favorites', list(TreeNode), { signal }),
  recent: (signal?: AbortSignal) => request('GET', '/me/recent', list(RecentPage), { signal }),
  visit: (id: string) => requestVoid('POST', `/pages/${p(id)}/visit`),

  // Pages
  page: (id: string, signal?: AbortSignal) => request('GET', `/pages/${p(id)}`, Page, { signal }),
  pageBySource: (sourceId: string, signal?: AbortSignal) =>
    request('GET', `/pages/by-source/${p(sourceId)}`, Page, { signal }),
  createPage: (body: CreatePage) => request('POST', '/pages', Page, { body }),
  updatePage: (id: string, body: UpdatePage, key?: string) => request('PATCH', `/pages/${p(id)}`, Page, { body, key }),
  movePage: (id: string, body: MovePage) => request('POST', `/pages/${p(id)}/move`, Page, { body }),
  duplicatePage: (id: string, withChildren: boolean) =>
    request('POST', `/pages/${p(id)}/duplicate`, Page, { body: { withChildren } }),
  deletePage: (id: string) => requestVoid('DELETE', `/pages/${p(id)}`),
  restorePage: (id: string) => request('POST', `/pages/${p(id)}/restore`, Page),
  setFavorite: (id: string, on: boolean) =>
    requestVoid(on ? 'PUT' : 'DELETE', `/me/favorites/${p(id)}`, on ? { body: {} } : {}),
  setWatching: (id: string, on: boolean) => requestVoid(on ? 'PUT' : 'DELETE', `/pages/${p(id)}/watch`),
  access: (id: string) => request('GET', `/pages/${p(id)}/grants`, AccessInfo),
  saveGrants: (id: string, body: SaveGrants) => request('PUT', `/pages/${p(id)}/grants`, AccessInfo, { body }),
  /** Removes the page's own grants, so it inherits again. */
  inheritGrants: (id: string) => request('DELETE', `/pages/${p(id)}/grants`, AccessInfo),
  setVerification: (id: string, body: z.input<typeof SetVerification>) =>
    requestVoid('PUT', `/pages/${p(id)}/verification`, { body }),
  removeVerification: (id: string) => requestVoid('DELETE', `/pages/${p(id)}/verification`),
  backlinks: (id: string, signal?: AbortSignal) =>
    request('GET', `/pages/${p(id)}/backlinks`, list(Backlink), { signal }),
  versions: (id: string) => request('GET', `/pages/${p(id)}/versions`, items(PageVersion)),
  pagePublishing: (id: string) => request('GET', `/pages/${p(id)}/publishing`, PagePublishing),
  uploadFile: (pageId: string, file: File) => {
    const form = new FormData()
    form.set('file', file)
    return request('POST', `/pages/${p(pageId)}/files`, FileInfo, { body: form })
  },

  // Trash and search
  trash: (query: { q?: string; cursor?: string | undefined; limit?: number }, signal?: AbortSignal) =>
    request('GET', '/trash', list(TrashItem), { query, signal }),
  purge: (id: string) => requestVoid('DELETE', `/pages/${p(id)}/permanently`),
  /** Quick title search while typing. Without `q`: the pages visited last. */
  searchTitles: (q: string, limit: number, signal?: AbortSignal) =>
    request('GET', '/search/titles', list(TitleHit), { signal, query: { q, limit } }),
  search: (query: { q: string; spaceId?: string; titlesOnly?: boolean; limit?: number }, signal?: AbortSignal) =>
    request('GET', '/search', SearchResult, {
      signal,
      query: { q: query.q, spaceId: query.spaceId, titlesOnly: query.titlesOnly, limit: query.limit },
    }),

  // People
  users: (query: string, signal?: AbortSignal) =>
    request('GET', '/users', list(PickerUser), { query: { query }, signal }),
  groups: (query: string, signal?: AbortSignal) =>
    request('GET', '/groups', list(PickerGroup), { query: { query }, signal }),

  // Notifications
  notifications: (cursor?: string | null) =>
    request('GET', '/notifications', NotificationList, { query: { cursor: cursor ?? undefined } }),
  markRead: (body: { ids?: string[]; all?: boolean }) => requestVoid('POST', '/notifications/read', { body }),

  // Administration
  admin: {
    /** Full access to a page or space for the administrator who asks. Recorded in the audit log. */
    giveMyselfAccess: (targetId: string) => requestVoid('POST', '/admin/access', { body: { targetId } }),
    deletedSpaces: (signal?: AbortSignal) => request('GET', '/admin/deleted-spaces', list(DeletedSpace), { signal }),
    restoreSpace: (id: string) => request('POST', `/admin/deleted-spaces/${p(id)}/restore`, Space),
    purgeSpace: (id: string, confirm: string) =>
      requestVoid('DELETE', `/admin/deleted-spaces/${p(id)}`, { query: { confirm } }),
    users: (query?: string) => request('GET', '/admin/users', list(AdminUser), { query: { query, kind: 'person' } }),
    updateUser: (id: string, body: { isAdmin?: boolean; disabled?: boolean; name?: string }) =>
      request('PATCH', `/admin/users/${p(id)}`, AdminUser, { body }),
    endSessions: (id: string) => requestVoid('DELETE', `/admin/users/${p(id)}/sessions`),
    groups: () => request('GET', '/admin/groups', list(Group)),
    createGroup: (body: { name: string; externalId?: string | null }) =>
      request('POST', '/admin/groups', Group, { body }),
    updateGroup: (id: string, body: { name?: string; externalId?: string | null }) =>
      request('PATCH', `/admin/groups/${p(id)}`, Group, { body }),
    deleteGroup: (id: string) => requestVoid('DELETE', `/admin/groups/${p(id)}`),
    groupMembers: (id: string) => request('GET', `/admin/groups/${p(id)}/members`, list(GroupMember)),
    addGroupMember: (id: string, userId: string) => requestVoid('PUT', `/admin/groups/${p(id)}/members/${p(userId)}`),
    removeGroupMember: (id: string, userId: string) =>
      requestVoid('DELETE', `/admin/groups/${p(id)}/members/${p(userId)}`),
    serviceAccounts: () => request('GET', '/admin/users', list(AdminUser), { query: { kind: 'service' } }),
    createServiceAccount: (name: string) => request('POST', '/admin/service-accounts', AdminUser, { body: { name } }),
    serviceTokens: (id: string) => request('GET', `/admin/users/${p(id)}/tokens`, list(ApiToken)),
    createServiceToken: (id: string, body: z.input<typeof CreateToken>) =>
      request('POST', `/admin/users/${p(id)}/tokens`, CreatedToken, { body }),
    revokeServiceToken: (id: string, tokenId: string) =>
      requestVoid('DELETE', `/admin/users/${p(id)}/tokens/${p(tokenId)}`),
    audit: (query: { cursor?: string | null; action?: string; actorId?: string }) =>
      request('GET', '/admin/audit', items(AuditEntry), {
        query: { cursor: query.cursor ?? undefined, action: query.action, actorId: query.actorId },
      }),
  },
  webhooks: {
    list: () => request('GET', '/webhooks', list(Webhook)),
    create: (body: unknown) => request('POST', '/webhooks', CreatedWebhook, { body }),
    update: (id: string, body: unknown) => request('PATCH', `/webhooks/${p(id)}`, Webhook, { body }),
    remove: (id: string) => requestVoid('DELETE', `/webhooks/${p(id)}`),
    deliveries: (id: string) => request('GET', `/webhooks/${p(id)}/deliveries`, items(WebhookDelivery)),
    test: (id: string) => request('POST', `/webhooks/${p(id)}/test`, WebhookTestResult),
    newSecret: (id: string) => request('POST', `/webhooks/${p(id)}/secret`, CreatedWebhook),
  },
  publishing: {
    sites: () => request('GET', '/publish/sites', list(PublishSite)),
    create: (body: unknown) => request('POST', '/publish/sites', PublishSite, { body }),
    update: (id: string, body: unknown) => request('PATCH', `/publish/sites/${p(id)}`, PublishSite, { body }),
    remove: (id: string, removeFiles: boolean) =>
      requestVoid('DELETE', `/publish/sites/${p(id)}`, { query: { removeFiles: String(removeFiles) } }),
    /** A new key pair; the old key stops working. */
    newKey: (id: string) => request('POST', `/publish/sites/${p(id)}/key`, PublishSite),
    runs: (id: string) => request('GET', `/publish/sites/${p(id)}/runs`, items(PublishRun)),
    run: (id: string, full = false) => request('POST', `/publish/sites/${p(id)}/run`, PublishRun, { body: { full } }),
    /** Connects with the site's key and writes a test file, with the target given or the saved one. */
    test: (id: string, target?: PublishTarget) =>
      request('POST', `/publish/sites/${p(id)}/test`, PublishTestResult, { body: target ? { target } : {} }),
    hostKey: (host: string, port: number) => request('POST', '/publish/host-key', HostKey, { body: { host, port } }),
    publishPage: (pageId: string) => request('POST', `/pages/${p(pageId)}/publishing/run`, PagePublishing),
  },
  imports: {
    list: () => request('GET', '/admin/imports', list(ImportRun)),
    start: (body: unknown) => request('POST', '/admin/imports', ImportRun, { body }),
    cancel: (id: string) => request('POST', `/admin/imports/${p(id)}/cancel`, ImportRun),
  },
}

export type { Notification }
