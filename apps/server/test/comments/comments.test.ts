import type { Comment, CommentThread, NotificationList } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPage, FakeDocs, paragraph, setGrants } from '../files/support.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'

describe('comments', () => {
  let app: TestApp
  let owner: TestUser
  let commenter: TestUser
  let viewer: TestUser
  let outsider: TestUser
  let watcher: TestUser
  let spaceId: string
  let pageId: string
  const docs = new FakeDocs()
  const block = paragraph('The quick brown fox jumps over the lazy dog')

  beforeAll(async () => {
    app = await createTestApp({ services: { docs: docs.service() } })
    owner = await app.user('Owner')
    commenter = await app.user('Commenter')
    viewer = await app.user('Viewer')
    outsider = await app.user('Outsider')
    watcher = await app.user('Watcher')
    spaceId = await app.space({
      [owner.id]: 'full',
      [commenter.id]: 'comment',
      [viewer.id]: 'view',
      [watcher.id]: 'view',
    })
    pageId = await createPage(app, spaceId, { title: 'Plans' })
    docs.blocks.set(pageId, [block])
    await app.ctx.db.insertInto('watches').values({ user_id: watcher.id, page_id: pageId }).execute()
  })
  afterAll(() => app.close())

  const notifications = async (user: TestUser) => (await user.ok<NotificationList>('GET', '/notifications')).items

  it('starts a thread on a passage and marks it in the document', async () => {
    const thread = await commenter.ok('POST', `/pages/${pageId}/threads`, {
      blockId: block.id,
      passage: { text: 'brown fox' },
      body: 'Is this **right**?',
    })
    expect(thread).toMatchObject({
      pageId,
      blockId: block.id,
      quote: 'brown fox',
      resolvedAt: null,
      comments: [{ body: 'Is this **right**?', author: { user: { id: commenter.id }, agent: false }, editedAt: null }],
    })
    expect(docs.marks.get(thread.id)).toEqual({ pageId, blockId: block.id, text: 'brown fox' })
    const events = await app.ctx.db
      .selectFrom('events')
      .select(['type', 'data'])
      .where('type', '=', 'comment.created')
      .execute()
    expect(events.some((e) => (e.data as { threadId: string }).threadId === thread.id)).toBe(true)

    // Watchers hear about new threads; the author does not hear about their own.
    await app.settle()
    expect((await notifications(watcher)).find((n) => n.threadId === thread.id)).toMatchObject({
      kind: 'comment',
      page: { id: pageId, title: 'Plans' },
      excerpt: 'Is this right?',
      author: { user: { id: commenter.id } },
    })
    expect((await notifications(commenter)).find((n) => n.threadId === thread.id)).toBeUndefined()
  })

  it('keeps the thread on the block when the passage is missing or marking fails', async () => {
    const missing = await commenter.ok('POST', `/pages/${pageId}/threads`, {
      blockId: block.id,
      passage: { text: 'not in the block' },
      body: 'Hm',
    })
    expect(missing.quote).toBeNull()
    docs.markFails = true
    try {
      const failed = await commenter.ok('POST', `/pages/${pageId}/threads`, {
        blockId: block.id,
        passage: { text: 'lazy dog' },
        body: 'Still here',
      })
      expect(failed).toMatchObject({ blockId: block.id, quote: null })
      expect(docs.marks.has(failed.id)).toBe(false)
    } finally {
      docs.markFails = false
    }
    const refused = await commenter.request('POST', `/pages/${pageId}/threads`, {
      blockId: block.id,
      passage: { text: 'not in the block', required: true },
      body: 'Never stored',
    })
    expect(refused.status).toBe(400)
    expect(refused.body.error.details).toEqual({ reason: 'passage', blockId: block.id })
    const texts = (await commenter.ok<CommentThread[]>('GET', `/pages/${pageId}/threads`)).map(
      (thread) => thread.comments[0]!.body,
    )
    expect(texts).not.toContain('Never stored')
    const page = await commenter.ok('POST', `/pages/${pageId}/threads`, { body: 'About the whole page' })
    expect(page).toMatchObject({ blockId: null, quote: null })
  })

  it('needs the role comment to write and view to read, and hides other pages', async () => {
    expect((await viewer.request('POST', `/pages/${pageId}/threads`, { body: 'x' })).status).toBe(403)
    expect((await outsider.request('POST', `/pages/${pageId}/threads`, { body: 'x' })).status).toBe(404)
    expect((await outsider.request('GET', `/pages/${pageId}/threads`)).status).toBe(404)
    const threads = await viewer.ok('GET', `/pages/${pageId}/threads`)
    expect(threads.length).toBeGreaterThan(0)
    const thread = threads[0]
    expect((await viewer.request('POST', `/threads/${thread.id}/comments`, { body: 'x' })).status).toBe(403)
    expect((await outsider.request('POST', `/threads/${thread.id}/comments`, { body: 'x' })).status).toBe(404)
    expect((await outsider.request('POST', `/threads/${thread.id}/resolve`)).status).toBe(404)
    const comment = thread.comments[0]
    expect((await outsider.request('PUT', `/comments/${comment.id}/reactions/👍`)).status).toBe(404)
    expect((await outsider.request('DELETE', `/comments/${comment.id}`)).status).toBe(404)
    expect((await commenter.request('POST', `/pages/${pageId}/threads`, { body: '   ' })).status).toBe(400)
    const readToken = await commenter.token('read')
    const byToken = await app.http.inject({
      method: 'POST',
      url: `/api/v1/pages/${pageId}/threads`,
      headers: { authorization: `Bearer ${readToken}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ body: 'x' }),
    })
    expect(byToken.statusCode).toBe(403)
  })

  it('notifies replies and mentions once per person, and only people who may see the page', async () => {
    const thread = await owner.ok('POST', `/pages/${pageId}/threads`, { body: 'Kick-off' })
    await commenter.ok('POST', `/threads/${thread.id}/comments`, { body: 'Joining' })
    const reply = await viewer.request('POST', `/threads/${thread.id}/comments`, { body: 'x' })
    expect(reply.status).toBe(403)
    const mention = await owner.ok('POST', `/threads/${thread.id}/comments`, {
      body: `Thanks @[Commenter](user:${commenter.id}), see @[Outsider](user:${outsider.id}) and @[Viewer](user:${viewer.id})`,
    })
    await app.settle()
    const forCommenter = (await notifications(commenter)).filter((n) => n.threadId === thread.id)
    // The mention wins over the reply for the same comment.
    expect(forCommenter.map((n) => n.kind)).toEqual(['mention'])
    expect(forCommenter[0]?.excerpt).toBe('Thanks @Commenter, see @Outsider and @Viewer')
    const forOwner = (await notifications(owner)).filter((n) => n.threadId === thread.id)
    expect(forOwner.map((n) => n.kind)).toEqual(['reply'])
    expect((await notifications(outsider)).length).toBe(0)
    expect((await notifications(viewer)).filter((n) => n.threadId === thread.id).map((n) => n.kind)).toEqual([
      'mention',
    ])

    // Editing adds a mention: only the new person hears about it.
    const watcherBefore = (await notifications(watcher)).length
    await owner.ok('PATCH', `/comments/${mention.id}`, {
      body: `Thanks @[Commenter](user:${commenter.id}) and @[Watcher](user:${watcher.id})`,
    })
    await app.settle()
    expect((await notifications(watcher)).length).toBe(watcherBefore + 1)
    expect((await notifications(commenter)).filter((n) => n.threadId === thread.id)).toHaveLength(1)
  })

  it('lets only the author edit, and the author or full access delete', async () => {
    const thread = await commenter.ok('POST', `/pages/${pageId}/threads`, { body: 'First' })
    const first = thread.comments[0]
    const second = await owner.ok('POST', `/threads/${thread.id}/comments`, { body: 'Second' })
    const third = await commenter.ok('POST', `/threads/${thread.id}/comments`, { body: 'Third' })

    expect((await owner.request('PATCH', `/comments/${first.id}`, { body: 'Hijack' })).status).toBe(403)
    const edited = await commenter.ok('PATCH', `/comments/${first.id}`, { body: 'First, edited' })
    expect(edited.body).toBe('First, edited')
    expect(edited.editedAt).not.toBeNull()

    const other = await app.user('Other commenter')
    await setGrants(app, spaceId, {
      [owner.id]: 'full',
      [commenter.id]: 'comment',
      [viewer.id]: 'view',
      [watcher.id]: 'view',
      [other.id]: 'comment',
    })
    expect((await other.request('DELETE', `/comments/${second.id}`)).status).toBe(403)

    // The first comment carries the thread while replies exist.
    await commenter.ok('DELETE', `/comments/${first.id}`)
    let [current] = (await owner.ok('GET', `/pages/${pageId}/threads`)).filter((t: CommentThread) => t.id === thread.id)
    expect(current.comments.map((c: Comment) => c.body)).toEqual([null, 'Second', 'Third'])
    expect((await commenter.request('PATCH', `/comments/${first.id}`, { body: 'back' })).status).toBe(404)
    expect((await commenter.request('DELETE', `/comments/${first.id}`)).status).toBe(404)

    // Somebody with full access may delete others' comments; replies disappear completely.
    await owner.ok('DELETE', `/comments/${third.id}`)
    ;[current] = (await owner.ok('GET', `/pages/${pageId}/threads`)).filter((t: CommentThread) => t.id === thread.id)
    expect(current.comments.map((c: Comment) => c.body)).toEqual([null, 'Second'])

    // With the last readable comment the thread goes, and so does its mark.
    const marked = await commenter.ok('POST', `/pages/${pageId}/threads`, {
      blockId: block.id,
      passage: { text: 'jumps' },
      body: 'Only one',
    })
    expect(docs.marks.has(marked.id)).toBe(true)
    await commenter.ok('DELETE', `/comments/${marked.comments[0].id}`)
    expect(docs.marks.has(marked.id)).toBe(false)
    await owner.ok('DELETE', `/comments/${second.id}`)
    const remaining = (await owner.ok('GET', `/pages/${pageId}/threads`)).map((t: CommentThread) => t.id)
    expect(remaining).not.toContain(thread.id)
    expect(remaining).not.toContain(marked.id)
  })

  it('resolves and reopens threads and keeps the mark for reopening', async () => {
    const thread = await commenter.ok('POST', `/pages/${pageId}/threads`, {
      blockId: block.id,
      passage: { text: 'quick' },
      body: 'Resolve me',
    })
    const resolved = await commenter.ok('POST', `/threads/${thread.id}/resolve`)
    expect(resolved.resolvedAt).not.toBeNull()
    expect(resolved.resolvedBy).toMatchObject({ id: commenter.id, name: 'Commenter' })
    expect(docs.marks.has(thread.id)).toBe(true)
    const open = (await viewer.ok('GET', `/pages/${pageId}/threads?resolved=false`)).map((t: CommentThread) => t.id)
    const done = (await viewer.ok('GET', `/pages/${pageId}/threads?resolved=true`)).map((t: CommentThread) => t.id)
    expect(open).not.toContain(thread.id)
    expect(done).toEqual([thread.id])
    // Resolving twice changes nothing.
    expect((await commenter.ok('POST', `/threads/${thread.id}/resolve`)).resolvedAt).toBe(resolved.resolvedAt)
    const reopened = await owner.ok('POST', `/threads/${thread.id}/reopen`)
    expect(reopened).toMatchObject({ resolvedAt: null, resolvedBy: null })
    expect((await viewer.request('POST', `/threads/${thread.id}/reopen`)).status).toBe(403)
    const kinds = await app.ctx.db.selectFrom('events').select('data').where('type', '=', 'comment.resolved').execute()
    expect(kinds.filter((e) => (e.data as { threadId: string }).threadId === thread.id)).toHaveLength(2)
  })

  it('adds and removes reactions', async () => {
    const thread = await commenter.ok('POST', `/pages/${pageId}/threads`, { body: 'React' })
    const id = thread.comments[0].id
    const thumbs = encodeURIComponent('👍')
    await owner.ok('PUT', `/comments/${id}/reactions/${thumbs}`)
    await owner.ok('PUT', `/comments/${id}/reactions/${thumbs}`)
    const both = await commenter.ok('PUT', `/comments/${id}/reactions/${thumbs}`)
    expect(both.reactions).toEqual([{ emoji: '👍', userIds: [owner.id, commenter.id] }])
    const family = encodeURIComponent('👨‍👩‍👧')
    expect((await owner.ok('PUT', `/comments/${id}/reactions/${family}`)).reactions).toHaveLength(2)
    expect((await owner.request('PUT', `/comments/${id}/reactions/abc`)).status).toBe(400)
    expect((await owner.request('PUT', `/comments/${id}/reactions/${encodeURIComponent('<b>')}`)).status).toBe(400)
    expect((await viewer.request('PUT', `/comments/${id}/reactions/${thumbs}`)).status).toBe(403)
    const removed = await owner.ok('DELETE', `/comments/${id}/reactions/${thumbs}`)
    expect(removed.reactions).toEqual([
      { emoji: '👍', userIds: [commenter.id] },
      { emoji: '👨‍👩‍👧', userIds: [owner.id] },
    ])
  })

  it('handles simultaneous replies, reactions and deletions consistently', async () => {
    const thread = await commenter.ok('POST', `/pages/${pageId}/threads`, { body: 'Busy' })
    const replies = await Promise.all(
      Array.from({ length: 10 }, (_, i) => owner.ok('POST', `/threads/${thread.id}/comments`, { body: `r${i}` })),
    )
    const target = thread.comments[0].id
    await Promise.all(
      ['😀', '🎉', '🚀', '👀'].flatMap((emoji) =>
        [owner, commenter].map((u) => u.ok('PUT', `/comments/${target}/reactions/${encodeURIComponent(emoji)}`)),
      ),
    )
    await Promise.all([
      ...replies.map((r) => owner.ok('DELETE', `/comments/${r.id}`)),
      commenter.ok('DELETE', `/comments/${target}`),
    ])
    // Everything readable is gone, so the thread is gone.
    const remaining = (await owner.ok('GET', `/pages/${pageId}/threads`)).map((t: CommentThread) => t.id)
    expect(remaining).not.toContain(thread.id)
  })
})
