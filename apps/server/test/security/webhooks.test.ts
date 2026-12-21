import type { CreatedWebhook, Page } from '@twigpage/schema/api'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { dispatch } from '../../src/webhooks/dispatch.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'
import { Receiver } from '../webhooks/receiver.ts'

let app: TestApp
let owner: TestUser
let reader: TestUser
let spaceId: string
let receiver: Receiver

beforeAll(async () => {
  app = await createTestApp({ config: { OUTBOUND_ALLOW: '127.0.0.1' } })
  owner = await app.user('Owner')
  reader = await app.user('Reader')
  spaceId = await app.space({ [owner.id]: 'full', [reader.id]: 'view' })
  receiver = await new Receiver().start()
})
afterAll(async () => {
  await receiver.stop()
  await app.close()
})
afterEach(async () => {
  receiver.received.length = 0
  await app.ctx.db.deleteFrom('webhooks').execute()
  await app.ctx.db.updateTable('users').set({ disabled_at: null }).execute()
})

const hook = async (user: TestUser, url = receiver.url): Promise<CreatedWebhook> =>
  user.ok('POST', '/webhooks', { name: 'Hook', url, events: ['page.created', 'page.deleted'] })
const page = (title: string, parentId: string | null = null) =>
  owner.ok<Page>('POST', '/pages', { spaceId, parentId, title })

describe('webhooks', () => {
  it('keeps secrets in the address of a webhook out of the audit log', async () => {
    const created = await hook(owner, `${receiver.url}/token-abc123?key=secret-value`)
    const entry = await app.ctx.db
      .selectFrom('audit_log')
      .select('data')
      .where('target_id', '=', created.id)
      .executeTakeFirstOrThrow()
    const text = JSON.stringify(entry.data)
    expect(text).not.toContain('token-abc123')
    expect(text).not.toContain('secret-value')
    expect(text).toContain('127.0.0.1')
  })

  it('names a webhook in the audit log, also after it is deleted, but never with its address', async () => {
    const created = await hook(owner, `${receiver.url}/token-abc123?key=secret-value`)
    await owner.ok('DELETE', `/webhooks/${created.id}`)
    const entries = await app.ctx.db
      .selectFrom('audit_log')
      .select(['action', 'data'])
      .where('target_id', '=', created.id)
      .orderBy('id')
      .execute()
    expect(entries.map((entry) => [entry.action, entry.data.name])).toEqual([
      ['webhook.created', 'Hook'],
      ['webhook.deleted', 'Hook'],
    ])
    const text = JSON.stringify(entries)
    expect(text).not.toContain('token-abc123')
    expect(text).not.toContain('secret-value')
  })

  it('does not send a waiting delivery after the owner was disabled', async () => {
    await hook(reader)
    await page('Quarterly numbers')
    await dispatch(app.ctx)
    await app.ctx.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', reader.id).execute()
    await app.settle()
    expect(receiver.received).toEqual([])
    const delivery = await app.ctx.db.selectFrom('webhook_deliveries').selectAll().executeTakeFirstOrThrow()
    expect(delivery.status).toBe('failed')
  })

  it('does not send a waiting delivery about a page the owner may no longer see', async () => {
    await hook(reader)
    const secret = await page('Layoff plan')
    await dispatch(app.ctx)
    await owner.ok('PUT', `/pages/${secret.id}/grants`, {
      grants: [{ subject: { kind: 'user', id: owner.id }, role: 'full' }],
    })
    await app.settle()
    expect(receiver.received.map((r) => r.json?.page?.title)).not.toContain('Layoff plan')
  })

  it('counts only pages the owner may see when a tree goes to the trash', async () => {
    const parent = await page('Parent')
    const hidden = await page('Hidden child', parent.id)
    await page('Visible child', parent.id)
    await owner.ok('PUT', `/pages/${hidden.id}/grants`, {
      grants: [{ subject: { kind: 'user', id: owner.id }, role: 'full' }],
    })
    await dispatch(app.ctx)
    await hook(reader)
    await owner.ok('DELETE', `/pages/${parent.id}`)
    await app.settle()
    const deleted = receiver.received.find((r) => r.json?.event === 'page.deleted')
    expect(deleted?.json?.changes).toEqual({ pageCount: 2 })
  })
})
