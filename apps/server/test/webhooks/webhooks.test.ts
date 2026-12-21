import { createHmac } from 'node:crypto'
import type { CreatedWebhook, Page, Webhook, WebhookDelivery } from '@twigpage/schema/api'
import { sql } from 'kysely'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { consumeEvents } from '../../src/core/outbox.ts'
import { processEvents } from '../../src/notifications/producers.ts'
import { attempt, cleanUp, MAX_ATTEMPTS, RETRY_DELAYS, resumeLost } from '../../src/webhooks/deliver.ts'
import { CONSUMER, dispatch } from '../../src/webhooks/dispatch.ts'
import { testHooks } from '../../src/webhooks/send.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { Receiver } from './receiver.ts'

const sent: { to: string; subject: string; text: string }[] = []
let app: TestApp
let owner: TestUser
let other: TestUser
let admin: TestUser
let spaceId: string
let receiver: Receiver

const verify = (secret: string, header: string, body: string) => {
  const parts = Object.fromEntries(header.split(',').map((part) => part.split('=') as [string, string]))
  const expected = createHmac('sha256', secret).update(`${parts['t']}.${body}`).digest('hex')
  return parts['v1'] === expected && Math.abs(Date.now() / 1000 - Number(parts['t'])) < 300
}

async function createHook(user: TestUser, body: Record<string, unknown>): Promise<CreatedWebhook> {
  const reply = await user.request<CreatedWebhook>('POST', '/webhooks', {
    name: 'Hook',
    url: receiver.url,
    events: ['page.created', 'page.updated', 'page.deleted', 'comment.created', 'page.moved'],
    ...body,
  })
  expect(reply.status, JSON.stringify(reply.body)).toBe(201)
  return reply.body
}

const page = (user: TestUser, title: string, parentId: string | null = null, space = spaceId) =>
  user.ok<Page>('POST', '/pages', { spaceId: space, parentId, title, markdown: 'Secret body text' })

const deliveries = (hookId: string) =>
  app.ctx.db
    .selectFrom('webhook_deliveries')
    .selectAll()
    .where('webhook_id', '=', hookId)
    .orderBy('event_seq')
    .execute()

beforeAll(async () => {
  app = await createTestApp({
    config: { OUTBOUND_ALLOW: '127.0.0.1' },
    services: {
      mail: {
        enabled: true,
        async send(message) {
          sent.push(message)
        },
      },
    },
  })
  owner = await app.user('Owner')
  other = await app.user('Other')
  admin = await app.user('Admin', { admin: true })
  spaceId = await app.space({ [owner.id]: 'full', [other.id]: 'view' })
  receiver = await new Receiver().start()
})

afterAll(async () => {
  await receiver.stop()
  await app.close()
})

afterEach(async () => {
  receiver.received.length = 0
  receiver.behave = (_req, res) => {
    res.statusCode = 204
    res.end()
  }
  testHooks.lookup = undefined
  testHooks.timeoutMs = undefined
  await app.ctx.db.deleteFrom('webhooks').execute()
  await app.settle()
})

describe('managing webhooks', () => {
  it('shows the secret once, lists own webhooks, and administrators see all', async () => {
    const mine = await createHook(owner, { name: 'Mine' })
    expect(mine.secret).toMatch(/^whsec_/)
    const theirs = await createHook(other, { name: 'Theirs' })
    const listed = await owner.ok<Webhook[]>('GET', '/webhooks')
    expect(listed.map((w) => w.name)).toEqual(['Mine'])
    expect(listed[0]).not.toHaveProperty('secret')
    const all = await admin.ok<Webhook[]>('GET', '/webhooks')
    expect(all.map((w) => [w.name, w.owner?.name])).toEqual([
      ['Mine', 'Owner'],
      ['Theirs', 'Other'],
    ])
    // Other people's webhooks look as if they did not exist.
    expect((await owner.request('GET', `/webhooks/${theirs.id}`)).status).toBe(404)
    expect((await owner.request('PATCH', `/webhooks/${theirs.id}`, { name: 'X' })).status).toBe(404)
    expect((await owner.request('DELETE', `/webhooks/${theirs.id}`)).status).toBe(404)
    expect((await owner.request('GET', `/webhooks/${theirs.id}/deliveries`)).status).toBe(404)
    // Administrators may switch them off and delete them, but neither read the whole address nor redirect them.
    expect(all[1]!.url).toBe(`${new URL(theirs.url).origin}/…`)
    for (const change of [{ url: 'https://example.com/other' }, { events: ['page.deleted'] }, { scopeId: null }])
      expect((await admin.request('PATCH', `/webhooks/${theirs.id}`, change)).status).toBe(403)
    expect((await admin.request('POST', `/webhooks/${theirs.id}/secret`)).status).toBe(403)
    expect((await other.ok<Webhook>('GET', `/webhooks/${theirs.id}`)).url).toBe(theirs.url)
    expect((await admin.ok<Webhook>('PATCH', `/webhooks/${theirs.id}`, { enabled: false })).enabled).toBe(false)
    expect(await admin.ok('DELETE', `/webhooks/${theirs.id}`)).toEqual({ ok: true })
  })

  it('changes only the given fields and replaces the secret', async () => {
    const hook = await createHook(owner, { name: 'Before' })
    const updated = await owner.ok<Webhook>('PATCH', `/webhooks/${hook.id}`, { name: 'After' })
    expect(updated).toMatchObject({ name: 'After', enabled: true, url: hook.url, events: hook.events })
    const replaced = await owner.ok<CreatedWebhook>('POST', `/webhooks/${hook.id}/secret`)
    expect(replaced.secret).not.toBe(hook.secret)
    await page(owner, 'After the new secret')
    await app.settle()
    const got = receiver.received.at(-1)!
    expect(verify(replaced.secret, String(got.headers['x-twigpage-signature']), got.body)).toBe(true)
    expect(verify(hook.secret, String(got.headers['x-twigpage-signature']), got.body)).toBe(false)
  })

  it('refuses a change that started from an old state, and does not tell others the address that way', async () => {
    const hook = await createHook(owner, { events: ['page.created'] })
    const path = `/webhooks/${hook.id}`
    await owner.ok('PATCH', path, { events: ['page.created', 'page.moved'], before: { events: ['page.created'] } })
    const refused = await owner.request('PATCH', path, {
      name: 'Renamed',
      events: ['page.created', 'page.deleted'],
      before: { name: 'Hook', events: ['page.created'] },
    })
    expect(refused.status).toBe(409)
    expect(refused.body.error.details).toEqual({ changedSince: ['events'] })
    const now = await owner.ok<Webhook>('GET', path)
    expect(now).toMatchObject({ name: 'Hook', events: ['page.created', 'page.moved'] })
    await owner.ok('PATCH', path, { name: 'Renamed', before: { name: 'Hook' } })
    // An administrator sees only a part of the address: the right guess is refused like a wrong one.
    for (const url of [receiver.url, 'https://other.example.com/hook'])
      expect((await admin.request('PATCH', path, { name: 'X', before: { url } })).status).toBe(409)
  })

  it('refuses unsafe addresses, scopes that cannot be seen, and read-only tokens', async () => {
    const bad = async (body: Record<string, unknown>) =>
      await owner.request('POST', '/webhooks', { name: 'X', events: ['page.created'], ...body })
    expect((await bad({ url: 'http://example.com/hook' })).body.error.message).toMatch(/Plain http is not allowed/)
    expect((await bad({ url: 'ftp://example.com/hook' })).status).toBe(400)
    expect((await bad({ url: 'https://user:pw@example.com/hook' })).body.error.message).toMatch(/user name/)
    const hidden = await app.space({ [other.id]: 'full' })
    expect((await bad({ url: 'https://example.com/hook', scopeId: hidden })).status).toBe(404)
    const token = await owner.token('read')
    const reply = await app.http.inject({
      method: 'POST',
      url: '/api/v1/webhooks',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'X', url: 'https://example.com/hook', events: ['page.created'] }),
    })
    expect(reply.statusCode).toBe(403)
  })

  it('sends a signed test and reports the answer', async () => {
    const hook = await createHook(owner, {})
    const ok = await owner.ok('POST', `/webhooks/${hook.id}/test`)
    expect(ok).toMatchObject({ ok: true, responseStatus: 204, error: null })
    const got = receiver.received.at(-1)!
    expect(got.json!.event).toBe('webhook.test')
    expect(verify(hook.secret, String(got.headers['x-twigpage-signature']), got.body)).toBe(true)
    receiver.behave = (_req, res) => {
      res.statusCode = 500
      res.end('database down')
    }
    const failed = await owner.ok('POST', `/webhooks/${hook.id}/test`)
    expect(failed).toMatchObject({ ok: false, responseStatus: 500 })
    expect(failed.error).toContain('database down')
  })
})

describe('deliveries', () => {
  it('delivers small signed bodies without page content, with unique delivery ids', async () => {
    const hook = await createHook(owner, {})
    const created = await page(owner, 'Plans')
    await owner.ok('PATCH', `/pages/${created.id}`, { title: 'Plans 2' })
    await app.settle()
    // Deliveries go out in parallel, so their order is not fixed.
    expect(receiver.received.map((r) => r.json!.event).sort()).toEqual(['page.created', 'page.updated'])
    const first = receiver.received.find((r) => r.json!.event === 'page.created')!
    const second = receiver.received.find((r) => r.json!.event === 'page.updated')!
    expect(first.json).toMatchObject({
      event: 'page.created',
      actor: { id: owner.id, name: 'Owner', agent: false },
      page: { id: created.id, title: 'Plans 2', url: `http://localhost:3000/p/plans-2-${created.id}`, spaceId },
    })
    expect(second.json!.changes.fields).toContain('title')
    expect(first.body).not.toContain('Secret body text')
    expect(first.headers['x-twigpage-delivery']).toBe(first.json!.id)
    expect(first.json!.id).not.toBe(second.json!.id)
    expect(first.headers['x-twigpage-event']).toBe('page.created')
    expect(verify(hook.secret, String(first.headers['x-twigpage-signature']), first.body)).toBe(true)
    const list = await owner.ok<{ items: WebhookDelivery[] }>('GET', `/webhooks/${hook.id}/deliveries`)
    expect(list.items.map((d) => [d.event, d.status, d.attempts]).sort()).toEqual([
      ['page.created', 'delivered', 1],
      ['page.updated', 'delivered', 1],
    ])
  })

  it('pages through deliveries', async () => {
    const hook = await createHook(owner, {})
    for (let i = 0; i < 5; i++) await page(owner, `P${i}`)
    await app.settle()
    const seen: string[] = []
    let cursor: string | null = null
    do {
      const reply: { items: WebhookDelivery[]; nextCursor: string | null } = await owner.ok(
        'GET',
        `/webhooks/${hook.id}/deliveries?limit=2${cursor ? `&cursor=${cursor}` : ''}`,
      )
      seen.push(...reply.items.map((d) => d.id))
      cursor = reply.nextCursor
    } while (cursor)
    expect(new Set(seen).size).toBe(5)
  })

  it('sends only events the owner may see now, inside the scope', async () => {
    const parent = await page(owner, 'Parent')
    const outside = await page(owner, 'Outside')
    const hook = await createHook(other, { scopeId: parent.id, events: ['page.created', 'page.updated'] })
    const child = await page(owner, 'Child', parent.id)
    await page(owner, 'Grandchild', child.id)
    await page(owner, 'Not in scope', outside.id)
    // A page with its own grants that `other` cannot see.
    const hidden = await page(owner, 'Hidden', parent.id)
    await owner.ok('PUT', `/pages/${hidden.id}/grants`, {
      grants: [{ subject: { kind: 'user', id: owner.id }, role: 'full' }],
    })
    await owner.ok('PATCH', `/pages/${hidden.id}`, { title: 'Hidden 2' })
    await app.settle()
    expect(receiver.received.map((r) => r.json!.page!.title).sort()).toEqual(['Child', 'Grandchild'])
    expect(JSON.stringify(receiver.received)).not.toContain(hidden.id)

    // Access withdrawn after the change but before dispatch: nothing goes out.
    receiver.received.length = 0
    await owner.ok('PATCH', `/pages/${child.id}`, { title: 'Child 2' })
    await app.ctx.db.deleteFrom('grants').where('target_id', '=', spaceId).where('subject_id', '=', other.id).execute()
    await app.settle()
    expect(receiver.received).toEqual([])
    await app.ctx.db
      .insertInto('grants')
      .values({ target_id: spaceId, subject_kind: 'user', subject_id: other.id, role: 'view' })
      .execute()
    expect((await deliveries(hook.id)).length).toBe(2)
  })

  it('a space scope covers the whole space and nothing else', async () => {
    const elsewhere = await app.space({ [owner.id]: 'full' })
    await createHook(owner, { scopeId: spaceId, events: ['page.created'] })
    await page(owner, 'In space')
    await page(owner, 'Elsewhere', null, elsewhere)
    await app.settle()
    expect(receiver.received.map((r) => r.json!.page!.title)).toEqual(['In space'])
  })

  it('delivers nothing for rolled-back changes', async () => {
    const hook = await createHook(owner, {})
    const created = await page(owner, 'Rollback')
    await app.settle()
    receiver.received.length = 0
    await expect(
      app.ctx.transaction(owner.actor, async (tx) => {
        await tx.emit('page.updated', { pageId: created.id, spaceId, parentId: null, fields: ['title'] })
        throw new Error('changed my mind')
      }),
    ).rejects.toThrow('changed my mind')
    await app.settle()
    expect(receiver.received).toEqual([])
    expect((await deliveries(hook.id)).map((d) => d.event)).toEqual(['page.created'])
  })

  it('loses nothing when the process dies between event and delivery', async () => {
    const hook = await createHook(owner, {})
    const created = await page(owner, 'Crash')
    // The process dies while it turns events into deliveries: the cursor does not move, nothing is half done.
    await app.ctx.bus.idle()
    await expect(
      consumeEvents(app.ctx.db, CONSUMER, async () => {
        throw new Error('killed')
      }),
    ).rejects.toThrow('killed')
    expect(await deliveries(hook.id)).toEqual([])
    // It dies again after the delivery was stored but before it was sent. Pending jobs of the old process stay in the
    // database; a new process picks them up.
    await dispatch(app.ctx)
    expect((await deliveries(hook.id)).map((d) => d.status)).toEqual(['pending'])
    expect(receiver.received).toEqual([])
    const second = await app.restart()
    await second.settle()
    expect(receiver.received.map((r) => r.json!.page!.id)).toEqual([created.id])
    expect((await deliveries(hook.id)).map((d) => d.status)).toEqual(['delivered'])
    await second.stop()
  })
})

describe('failing receivers', () => {
  async function failingDelivery(behave: Receiver['behave'], url?: string) {
    receiver.behave = behave
    const hook = await createHook(owner, url ? { url } : {})
    await page(owner, 'Failing')
    await app.settle()
    const [delivery] = await deliveries(hook.id)
    return { hook, delivery: delivery! }
  }

  it('records wrong answers and schedules the next attempt later', async () => {
    const { hook, delivery } = await failingDelivery((_req, res) => {
      res.statusCode = 503
      res.end('x'.repeat(100_000))
    })
    expect(delivery).toMatchObject({ status: 'pending', attempts: 1, response_status: 503 })
    expect(delivery.error!.length).toBeLessThan(400)
    const jobs = await sql<{ start_after: Date; data: { attempt: number } }>`
      select start_after, data from jobs.job where name = 'webhooks.deliver' and data->>'deliveryId' = ${delivery.id}
        and state = 'created'`.execute(app.ctx.db)
    expect(jobs.rows).toHaveLength(1)
    expect(jobs.rows[0]!.data.attempt).toBe(2)
    const wait = (jobs.rows[0]!.start_after.getTime() - Date.now()) / 1000
    expect(wait).toBeGreaterThan(RETRY_DELAYS[0]! - 5)
    const shown = await owner.ok<Webhook>('GET', `/webhooks/${hook.id}`)
    expect(shown.lastError).toContain('503')

    // The receiver works again; the next attempt succeeds.
    receiver.behave = (_req, res) => void res.end('ok')
    await attempt(app.ctx, { deliveryId: delivery.id, attempt: 2 })
    expect((await deliveries(hook.id))[0]).toMatchObject({ status: 'delivered', attempts: 2, response_status: 200 })
    // The scheduled job of that attempt finds nothing left to do.
    await attempt(app.ctx, { deliveryId: delivery.id, attempt: 2 })
    expect(receiver.received.filter((r) => r.json?.event === 'page.created')).toHaveLength(2)
  })

  it('gives up on slow receivers after the timeout', async () => {
    testHooks.timeoutMs = 300
    const { delivery } = await failingDelivery(async (_req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 2000))
      res.end('late')
    })
    expect(delivery.error).toMatch(/No complete answer within 0.3 seconds/)
  })

  it('does not follow redirects, also not to internal addresses', async () => {
    const internal = await new Receiver('127.0.0.2').start()
    try {
      const { delivery } = await failingDelivery((_req, res) => {
        res.statusCode = 302
        res.setHeader('location', internal.url)
        res.end()
      })
      expect(delivery.response_status).toBe(302)
      expect(delivery.error).toMatch(/redirect/)
      expect(internal.received).toEqual([])
    } finally {
      await internal.stop()
    }
  })

  it('refuses private addresses unless allowed, also behind DNS names', async () => {
    const internal = await new Receiver('127.0.0.2').start()
    try {
      // 127.0.0.2 is not in OUTBOUND_ALLOW; plain http to it is refused when saving.
      expect(
        (await owner.request('POST', '/webhooks', { name: 'X', url: internal.url, events: ['page.created'] })).status,
      ).toBe(400)
      // A public-looking name that resolves to a private or metadata address.
      for (const address of ['127.0.0.2', '10.1.2.3', '169.254.169.254', '::ffff:10.0.0.1', 'fd00::1']) {
        testHooks.lookup = async () => [{ address, family: address.includes(':') ? 6 : 4 }]
        const { delivery } = await failingDelivery(() => {}, 'https://hooks.example.com/in')
        expect(delivery.error, address).toMatch(/private or reserved network/)
        await app.ctx.db.deleteFrom('webhooks').execute()
      }
      expect(internal.received).toEqual([])
    } finally {
      await internal.stop()
    }
  })

  it('disables a webhook that fails for a day and tells its owner', async () => {
    const { hook, delivery } = await failingDelivery((_req, res) => {
      res.statusCode = 500
      res.end()
    })
    await app.ctx.db
      .updateTable('webhook_deliveries')
      .set({ attempts: MAX_ATTEMPTS - 1 })
      .where('id', '=', delivery.id)
      .execute()
    sent.length = 0
    await attempt(app.ctx, { deliveryId: delivery.id, attempt: MAX_ATTEMPTS })
    expect((await deliveries(hook.id))[0]).toMatchObject({ status: 'failed', attempts: MAX_ATTEMPTS })
    const shown = await owner.ok<Webhook>('GET', `/webhooks/${hook.id}`)
    expect(shown.enabled).toBe(false)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ to: 'owner@example.com', subject: 'Webhook "Hook" was disabled' })
    const recorded = await app.ctx.db
      .selectFrom('audit_log')
      .select(['actor_id', 'data'])
      .where('action', '=', 'webhook.disabled')
      .where('target_id', '=', hook.id)
      .executeTakeFirstOrThrow()
    expect(recorded).toMatchObject({ actor_id: null, data: { name: 'Hook' } })
    expect(Object.keys(recorded.data).sort()).toEqual(['error', 'name'])

    // Disabled: new events are not delivered, and a retry is refused until it is enabled again.
    receiver.received.length = 0
    await page(owner, 'While disabled')
    await app.settle()
    expect(receiver.received).toEqual([])
    expect((await owner.request('POST', `/webhook-deliveries/${delivery.id}/retry`)).status).toBe(400)

    // Enabled again and fixed: a manual retry delivers it.
    await owner.ok('PATCH', `/webhooks/${hook.id}`, { enabled: true })
    receiver.behave = (_req, res) => void res.end()
    const retried = await owner.ok<WebhookDelivery>('POST', `/webhook-deliveries/${delivery.id}/retry`)
    expect(retried.status).toBe('pending')
    await app.settle()
    expect((await deliveries(hook.id))[0]).toMatchObject({ status: 'delivered', attempts: MAX_ATTEMPTS + 1 })
    expect((await other.request('POST', `/webhook-deliveries/${delivery.id}/retry`)).status).toBe(404)
  })

  it('goes on with a delivery whose job is gone, and only with such', async () => {
    const { hook, delivery } = await failingDelivery((_req, res) => {
      res.statusCode = 503
      res.end()
    })
    const state = async () => (await deliveries(hook.id))[0]!
    // Its next attempt waits.
    expect(await resumeLost(app.ctx)).toBe(0)
    expect(await state()).toMatchObject({ status: 'pending', attempts: 1 })

    receiver.behave = (_req, res) => void res.end('ok')
    receiver.received.length = 0
    const loseJobs = () => sql`delete from jobs.job where name = 'webhooks.deliver'`.execute(app.ctx.db)
    await loseJobs()
    // Two servers look at the same time.
    const resumed = await Promise.all([resumeLost(app.ctx), resumeLost(app.ctx)])
    expect(resumed[0]! + resumed[1]!).toBe(1)
    expect(await state()).toMatchObject({ status: 'pending', attempts: 2, error: expect.stringMatching(/interrupted/) })
    await app.settle()
    expect(await state()).toMatchObject({ status: 'delivered', attempts: 3, error: null })
    expect(receiver.received.map((r) => r.headers['x-twigpage-delivery'])).toEqual([delivery.id])
    expect(await resumeLost(app.ctx)).toBe(0)
  })

  it('ends a delivery whose job fails every time, and lets a person send it again', async () => {
    const { hook, delivery } = await failingDelivery((_req, res) => {
      res.statusCode = 503
      res.end()
    })
    // Somebody exchanged the master key: no attempt gets as far as sending.
    const { secrets } = app.ctx
    const open = secrets.open
    secrets.open = () => {
      throw new Error('Wrong key')
    }
    try {
      for (let hour = 0; hour < MAX_ATTEMPTS; hour++) {
        await sql`delete from jobs.job where name = 'webhooks.deliver'`.execute(app.ctx.db)
        await resumeLost(app.ctx)
        await app.settle()
      }
    } finally {
      secrets.open = open
    }
    expect((await deliveries(hook.id))[0]).toMatchObject({
      status: 'failed',
      attempts: MAX_ATTEMPTS,
      finished_at: expect.any(Date),
    })
    receiver.behave = (_req, res) => void res.end('ok')
    await owner.ok('POST', `/webhook-deliveries/${delivery.id}/retry`)
    await app.settle()
    expect((await deliveries(hook.id))[0]).toMatchObject({ status: 'delivered' })
  })

  it('a webhook with a recent success is not disabled by one old failure', async () => {
    const { hook, delivery } = await failingDelivery((_req, res) => {
      res.statusCode = 500
      res.end()
    })
    await app.ctx.db.updateTable('webhooks').set({ last_success_at: new Date() }).where('id', '=', hook.id).execute()
    await app.ctx.db
      .updateTable('webhook_deliveries')
      .set({ attempts: MAX_ATTEMPTS - 1 })
      .where('id', '=', delivery.id)
      .execute()
    await attempt(app.ctx, { deliveryId: delivery.id, attempt: MAX_ATTEMPTS })
    expect((await owner.ok<Webhook>('GET', `/webhooks/${hook.id}`)).enabled).toBe(true)
  })
})

describe('cleaning up', () => {
  it('removes old deliveries and events, but never events a consumer has not read', async () => {
    const hook = await createHook(owner, {})
    await page(owner, 'Old')
    await app.settle()
    // A new page alone does not wake up the notifications; they read its event with the run of every minute.
    await processEvents(app.ctx)
    const old = new Date(Date.now() - 31 * 86_400_000)
    await app.ctx.db
      .updateTable('webhook_deliveries')
      .set({ created_at: old })
      .where('webhook_id', '=', hook.id)
      .execute()
    // An unread event of another consumer, and old events everybody has read.
    await sql`insert into event_cursors (consumer, xid, seq)
      select 'slow', xid, seq from events order by xid desc, seq desc offset 1 limit 1`.execute(app.ctx.db)
    await sql`update events set created_at = ${old}`.execute(app.ctx.db)
    const before = await sql<{ n: number }>`select count(*)::int as n from events`.execute(app.ctx.db)
    const result = await cleanUp(app.ctx)
    expect(result.deliveries).toBe(1)
    const left = await sql<{ n: number }>`select count(*)::int as n from events`.execute(app.ctx.db)
    expect(left.rows[0]!.n).toBe(1)
    expect(result.events).toBe(before.rows[0]!.n - 1)
    await sql`delete from event_cursors where consumer = 'slow'`.execute(app.ctx.db)
  })
})
