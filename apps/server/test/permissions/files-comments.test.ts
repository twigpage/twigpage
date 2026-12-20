import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { newId } from '../../src/core/ids.ts'
import { png } from '../files/support.ts'
import { CASES, describePermissionCases, PAGES, type PermissionAdapter, type Subject, type World } from './cases.ts'
import { allowed, authOf, sharedWorld } from './shared.ts'

/** File id per page and one comment thread per page that may have one, made before the table runs. */
const filesOf = new Map<string, string>()
const threadsOf = new Map<string, string>()

const setup = sharedWorld({}, async (world) => {
  const { ctx } = world.app
  const body = png(4, 4)
  for (const key of PAGES) {
    // Written directly, because pages in the trash or in a deleted space take no uploads; their files must still stay
    // hidden.
    const id = newId()
    const storageKey = `test/${id}`
    await ctx.storage.put(storageKey, body, { mime: 'image/png' })
    await ctx.db
      .insertInto('files')
      .values({
        id,
        page_id: world.pages[key],
        storage_key: storageKey,
        name: 'photo.png',
        mime: 'image/png',
        size_bytes: body.length,
        sha256: createHash('sha256').update(body).digest('hex'),
        created_by: world.subjects.owner.user.id,
      })
      .execute()
    filesOf.set(world.pages[key], id)
    const thread = await world.subjects.owner.request<{ id: string }>('POST', `/pages/${world.pages[key]}/threads`, {
      body: `Thread on ${key}`,
    })
    if (thread.status === 200 || thread.status === 201) threadsOf.set(world.pages[key], thread.body.id)
  }
})

async function uploadAs(world: World, subject: Subject, pageId: string): Promise<number> {
  const boundary = `----perm${newId()}`
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="x.png"\r\nContent-Type: image/png\r\n\r\n`,
    ),
    png(2, 2),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  const response = await world.app.http.inject({
    method: 'POST',
    url: `/api/v1/files?pageId=${pageId}`,
    headers: { ...authOf(subject), 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload,
  })
  return response.statusCode
}

const files: PermissionAdapter = {
  async canRead(subject, pageId) {
    const id = filesOf.get(pageId)!
    const plain = allowed((await subject.request('GET', `/files/${id}`)).status)
    const named = allowed((await subject.request('GET', `/files/${id}/photo.png`)).status)
    if (plain !== named) throw new Error('The two file addresses disagree')
    return plain
  },
  async canEdit(subject, pageId, world) {
    return allowed(await uploadAs(world, subject, pageId))
  },
}
// Files of pages in the trash stay readable for those with a role on the page, so that a restored page is complete
// (files/service.ts). The table expects no reading in the trash, so those cases are checked on their own below.
describePermissionCases('files', files, setup, { skip: (c) => c.trashed })

describe('permission cases: files of pages in the trash', () => {
  for (const c of CASES.filter((x) => x.trashed))
    it(`${c.who} ${c.page}: ${c.role ?? 'no access'}`, async () => {
      const world = await setup()
      const id = filesOf.get(world.pages[c.page])!
      expect(allowed((await world.subjects[c.who].request('GET', `/files/${id}`)).status)).toBe(c.role !== null)
      expect(allowed(await uploadAs(world, world.subjects[c.who], world.pages[c.page]))).toBe(false)
    })
})

const comments: PermissionAdapter = {
  async canRead(subject, pageId) {
    const reply = await subject.request<{ id: string }[]>('GET', `/pages/${pageId}/threads`)
    if (!allowed(reply.status)) return false
    const thread = threadsOf.get(pageId)
    // A page the owner could comment on has its thread in the list.
    if (thread && !reply.body.some((item) => item.id === thread)) throw new Error('The thread is missing')
    return true
  },
  async canComment(subject, pageId) {
    return allowed((await subject.request('POST', `/pages/${pageId}/threads`, { body: 'A remark' })).status)
  },
}
describePermissionCases('comments', comments, setup)

const replies: PermissionAdapter = {
  canRead: comments.canRead,
  async canComment(subject, pageId) {
    const thread = threadsOf.get(pageId)
    // Without a thread of the owner (trash, deleted space) nobody can reply; the page must be one nobody may comment on.
    if (!thread) return false
    return allowed((await subject.request('POST', `/threads/${thread}/comments`, { body: 'A reply' })).status)
  },
}
describePermissionCases('comment replies', replies, setup)
