import type { Role } from '@twigpage/schema/api'
import { newId } from '../../src/core/ids.ts'
import type { DocService } from '../../src/core/services.ts'
import { unavailable } from '../../src/core/unavailable.ts'
import type { TestApp, TestUser } from '../harness.ts'

/**
 * Stand-in for the document service, which another module provides. Holds blocks per page in memory and records what
 * comments marked.
 */
export class FakeDocs {
  readonly blocks = new Map<string, unknown[]>()
  readonly marks = new Map<string, { pageId: string; blockId: string; text: string }>()
  /** Pages whose document cannot be read. */
  readonly broken = new Set<string>()
  markFails = false

  service(): DocService {
    return unavailable<DocService>('docs', {
      flush: async () => {},
      disconnect: async () => {},
      blocks: async (pageId: string) => {
        if (this.broken.has(pageId)) throw new Error(`Document of ${pageId} is damaged`)
        return (this.blocks.get(pageId) ?? []) as never
      },
      markComment: async (pageId, threadId, blockId, passage) => {
        if (this.markFails) throw new Error('Marking failed')
        const block = JSON.stringify(this.blocks.get(pageId) ?? [])
        if (!block.includes(passage.text)) return null
        this.marks.set(threadId, { pageId, blockId, text: passage.text })
        return passage.text
      },
      unmarkComment: async (_pageId, threadId) => {
        this.marks.delete(threadId)
      },
    })
  }
}

export const paragraph = (text: string, inline: unknown[] = []) => ({
  id: newId(),
  type: 'paragraph',
  props: {},
  content: [{ type: 'text', text, styles: {} }, ...inline],
  children: [],
})
export const userMention = (userId: string) => ({ type: 'userMention', props: { userId } })
export const imageBlock = (fileId: string) => ({
  id: newId(),
  type: 'image',
  props: { url: `tp-file:${fileId}`, name: 'x.png' },
  children: [],
})

/** Creates a page directly in the database; the page module is not needed for these tests. */
export async function createPage(
  app: TestApp,
  spaceId: string,
  options: {
    title?: string
    parentId?: string
    /** The page is a row of its parent. */
    row?: boolean
    grants?: Record<string, Role>
    sourceSystem?: string
  } = {},
): Promise<string> {
  const id = newId()
  const restricted = options.grants !== undefined
  let accessRoot = spaceId
  if (options.parentId) {
    const parent = await app.ctx.db
      .selectFrom('pages')
      .select('access_root')
      .where('id', '=', options.parentId)
      .executeTakeFirstOrThrow()
    accessRoot = parent.access_root
  }
  await app.ctx.db
    .insertInto('pages')
    .values({
      id,
      space_id: spaceId,
      parent_id: options.parentId ?? null,
      database_id: options.row ? options.parentId! : null,
      position: `a${id}`,
      title: options.title ?? 'Page',
      access_root: restricted ? id : accessRoot,
      restricted,
      source_system: options.sourceSystem ?? null,
      source_id: options.sourceSystem ? id : null,
    })
    .execute()
  if (options.grants) await setGrants(app, id, options.grants)
  return id
}

/** Replaces the grants of a space or a restricted page. */
export async function setGrants(app: TestApp, targetId: string, grants: Record<string, Role>): Promise<void> {
  await app.ctx.db.deleteFrom('grants').where('target_id', '=', targetId).execute()
  const rows = Object.entries(grants).map(([user, role]) => ({
    target_id: targetId,
    subject_kind: 'user' as const,
    subject_id: user,
    role,
  }))
  if (rows.length) await app.ctx.db.insertInto('grants').values(rows).execute()
}

export interface Upload {
  name: string
  type?: string
  body: Buffer
  /** The whole file name parameter, for names a browser would encode. */
  rawFilename?: string
}

/** Sends a multipart upload like a browser does. */
export async function upload(app: TestApp, user: TestUser, pageId: string, file: Upload) {
  const boundary = `----test${newId()}`
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; ${file.rawFilename ?? `filename="${file.name}"`}\r\n` +
      `Content-Type: ${file.type ?? 'application/octet-stream'}\r\n\r\n`,
  )
  const payload = Buffer.concat([head, file.body, Buffer.from(`\r\n--${boundary}--\r\n`)])
  const response = await app.http.inject({
    method: 'POST',
    url: `/api/v1/files?pageId=${pageId}`,
    headers: {
      cookie: user.cookie,
      'x-csrf-token': user.csrfToken,
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
    payload,
  })
  return {
    status: response.statusCode,
    body: response.headers['content-type']?.toString().includes('json') ? response.json() : response.body,
  }
}

export async function download(app: TestApp, user: TestUser, path: string, headers: Record<string, string> = {}) {
  return app.http.inject({ method: 'GET', url: `/api/v1${path}`, headers: { cookie: user.cookie, ...headers } })
}

/** A small but valid PNG header with the given size. */
export function png(width: number, height: number, extra = Buffer.alloc(0)): Buffer {
  const ihdr = Buffer.alloc(25)
  ihdr.writeUInt32BE(13, 0)
  ihdr.write('IHDR', 4, 'latin1')
  ihdr.writeUInt32BE(width, 8)
  ihdr.writeUInt32BE(height, 12)
  ihdr[16] = 8
  ihdr[17] = 6
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, extra])
}
