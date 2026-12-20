import type { VersionError, VersionResult, VersionSnapshot, VersionSnapshotPage } from '@blocknote/core/extensions'
import { ErrorBody, PageVersion } from '@twigpage/schema/api'
import { z } from 'zod'
import { API_BASE, request } from '../../api/client.ts'
import { ApiError, isApiError } from '../../api/errors.ts'

/**
 * HTTP routes of the version history. Paths are kept here only, so a changed route is fixed in one place.
 *
 * - `GET /pages/:id/versions?cursor=` → `{ items: PageVersion[], nextCursor }`, newest first
 * - `GET /versions/:id/ydoc` → the full Yjs state of the version (binary)
 * - `POST /pages/:id/versions` `{ name }` → `PageVersion` (names the current state)
 * - `PATCH /versions/:id` `{ name }` → `PageVersion`
 * - `POST /versions/:id/restore` → writes the version into the live document as a new change
 */
const p = encodeURIComponent
const VersionPage = z.object({ items: z.array(PageVersion), nextCursor: z.string().nullable().optional() })

export const versionsApi = {
  list: (pageId: string, cursor: string | undefined, signal?: AbortSignal) =>
    request('GET', `/pages/${p(pageId)}/versions`, VersionPage, { query: { cursor }, signal }),
  create: (pageId: string, name: string) =>
    request('POST', `/pages/${p(pageId)}/versions`, PageVersion, { body: { name } }),
  rename: (versionId: string, name: string | null) =>
    request('PATCH', `/versions/${p(versionId)}`, PageVersion, { body: { name } }),
  restore: (versionId: string) => request('POST', `/versions/${p(versionId)}/restore`, z.unknown()),
  ydoc: (versionId: string, signal?: AbortSignal) => fetchBinary(`/versions/${p(versionId)}/ydoc`, signal),
}

/** The shared client reads JSON; the Yjs state of a version is binary. Errors are turned into the same `ApiError`. */
async function fetchBinary(path: string, signal?: AbortSignal): Promise<Uint8Array> {
  let response: Response
  try {
    response = await fetch(`${API_BASE}${path}`, { credentials: 'same-origin', signal })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new ApiError('network', 'The server could not be reached.', 0)
  }
  if (!response.ok) {
    let parsed: z.infer<typeof ErrorBody>['error'] | null = null
    try {
      const result = ErrorBody.safeParse(await response.json())
      if (result.success) parsed = result.data.error
    } catch {
      // A proxy answered with something else than our error body; the status still tells enough.
    }
    throw new ApiError(
      parsed?.code ?? (response.status === 404 ? 'not_found' : response.status === 403 ? 'forbidden' : 'internal'),
      parsed?.message ?? response.statusText,
      response.status,
    )
  }
  return new Uint8Array(await response.arrayBuffer())
}

/** Expected failures become values for the versioning controller; anything else is a bug and is thrown. */
export function toVersionError(error: unknown): VersionError | null {
  if (!isApiError(error)) return null
  switch (error.code) {
    case 'network':
      return { type: 'network' }
    case 'forbidden':
    case 'unauthenticated':
      return { type: 'forbidden' }
    case 'not_found':
      return { type: 'not-found' }
    case 'conflict':
    case 'stale_block':
      return { type: 'conflict' }
    default:
      return { type: 'server', status: error.status || 500 }
  }
}

export async function attempt<T>(run: () => Promise<T>): Promise<VersionResult<T>> {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    const versionError = toVersionError(error)
    if (versionError) return { ok: false, error: versionError }
    throw error
  }
}

/** A row of the history as the versioning controller sees it. The full `PageVersion` rides along as metadata. */
export function toSnapshot(version: PageVersion): VersionSnapshot {
  const authors = version.authors.flatMap((author) => (author.user ? [author.user.id] : []))
  return {
    id: version.id,
    createdAt: new Date(version.createdAt).getTime(),
    ...(version.name ? { name: version.name } : {}),
    ...(authors.length > 0 ? { by: authors } : {}),
    metadata: version,
  }
}

export const versionOf = (snapshot: VersionSnapshot): PageVersion => snapshot.metadata as PageVersion

export function toSnapshotPage(page: z.infer<typeof VersionPage>): VersionSnapshotPage {
  return {
    snapshots: page.items.map(toSnapshot),
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
  }
}
