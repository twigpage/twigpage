import { randomBytes } from 'node:crypto'
import type { Notification, NotificationList } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { newId } from '../../src/core/ids.ts'
import type { NotifyInput } from '../../src/core/services.ts'
import { MAIL_JOB, sendDigest, sweep } from '../../src/mail/index.ts'
import { createPage, FakeDocs, setGrants } from '../files/support.ts'
import { createTestApp, DEV_HOST, type TestApp, type TestUser } from '../harness.ts'

/** Reads the mail catcher. Every test uses its own recipients and reads only their messages. */
const MAILPIT = `http://${DEV_HOST}:5442/api/v1`

interface Message {
  subject: string
  text: string
  html: string
  to: string[]
}

async function inbox(address: string): Promise<Message[]> {
  const search = await fetch(`${MAILPIT}/search?query=${encodeURIComponent(`to:"${address}"`)}&limit=50`)
  const { messages } = (await search.json()) as { messages: { ID: string }[] }
  const result: Message[] = []
  for (const { ID } of messages) {
    const message = (await (await fetch(`${MAILPIT}/message/${ID}`)).json()) as {
      Subject: string
      Text: string
      HTML: string
      To: { Address: string }[]
    }
    result.push({
      subject: message.Subject,
      text: message.Text,
      html: message.HTML,
      to: message.To.map((t) => t.Address),
    })
  }
  return result
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The mails to an address once there are `count` of them. On a busy machine the job that sends them starts late. */
async function arrived(address: string, count = 1): Promise<Message[]> {
  let messages = await inbox(address)
  for (let waited = 0; messages.length < count && waited < 15_000; waited += 250) {
    await pause(250)
    messages = await inbox(address)
  }
  return messages
}

describe('email', () => {
  let app: TestApp
  let actor: TestUser
  let spaceId: string
  const run = randomBytes(4).toString('hex')

  beforeAll(async () => {
    app = await createTestApp({
      services: { docs: new FakeDocs().service() },
      config: {
        SMTP_URL: `smtp://${DEV_HOST}:5443`,
        MAIL_FROM: 'Twigpage <twigpage@example.com>',
        MAIL_DELAY_SECONDS: '1',
        PUBLIC_URL: 'https://wiki.example.com',
      },
    })
    actor = await app.user(`Ann ${run}`)
    spaceId = await app.space([{ subject: { kind: 'everyone' }, role: 'full' }])
  })
  afterAll(() => app.close())

  /** A person with a unique address, who may see everything in the space. */
  async function person(label: string, settings: object = {}): Promise<TestUser & { email: string }> {
    const user = await app.user(`${label} ${run} ${randomBytes(3).toString('hex')}`)
    await app.ctx.db
      .updateTable('users')
      .set({ settings: JSON.stringify(settings) })
      .where('id', '=', user.id)
      .execute()
    const row = await app.ctx.db.selectFrom('users').select('email').where('id', '=', user.id).executeTakeFirstOrThrow()
    return { ...user, email: row.email! }
  }
  const notify = (input: Omit<NotifyInput, 'kind'> & { kind?: NotifyInput['kind'] }) =>
    app.ctx.transaction(actor.actor, (tx) => app.ctx.notifications.notify(tx, { kind: 'mention', ...input }))
  /**
   * Waits until the mails for the notifications so far are due. The delay of their job counts from the moment it is
   * queued, and that happens after the notification is written: on a busy machine noticeably later.
   */
  const due = async () => {
    await app.ctx.bus.idle()
    await pause(2300)
  }
  /** Waits for the delay, then runs the jobs that are due. */
  const later = async () => {
    await due()
    await app.settle()
  }

  it('names the property of an assignment only to people who see the database', async () => {
    const [bea, cora] = [await person('Bea'), await person('Cora')]
    const database = await createPage(app, spaceId, { grants: { [cora.id]: 'view' } })
    const row = await createPage(app, spaceId, {
      title: 'Shared row',
      parentId: database,
      row: true,
      grants: { [bea.id]: 'edit', [cora.id]: 'view' },
    })
    await notify({ kind: 'assigned', userIds: [bea.id, cora.id], pageId: row, excerpt: 'Salary review' })
    await later()
    const text = async (who: { email: string }) => (await arrived(who.email))[0]!.text
    expect(await text(cora)).toContain('Salary review')
    expect(await text(bea)).toContain('Shared row')
    expect(await text(bea)).not.toContain('Salary review')
  })

  it('sends due notifications of one person in one message, in their language, with links', async () => {
    const bea = await person('Bea')
    const pageA = await createPage(app, spaceId, { title: 'Release <b>plan</b>' })
    const pageB = await createPage(app, spaceId, { title: 'Budget' })
    await notify({ userIds: [bea.id], pageId: pageA, excerpt: 'Look at <script>alert(1)</script> & this' })
    await notify({ kind: 'reply', userIds: [bea.id], pageId: pageB, excerpt: 'Done' })
    await notify({ kind: 'assigned', userIds: [bea.id], pageId: pageB, excerpt: 'Owner' })
    await app.settle()
    expect(await inbox(bea.email)).toHaveLength(0)
    await later()
    const messages = await arrived(bea.email)
    expect(messages).toHaveLength(1)
    const [mail] = messages
    expect(mail!.subject).toBe('3 new notifications')
    expect(mail!.text).toContain(`Ann ${run} mentioned you in “Release <b>plan</b>”`)
    expect(mail!.text).toContain(`https://wiki.example.com/p/release-b-plan-b-${pageA}`)
    expect(mail!.text).toContain('https://wiki.example.com/settings/notifications')
    expect(mail!.html).toContain('Release &lt;b&gt;plan&lt;/b&gt;')
    expect(mail!.html).toContain('Look at &lt;script&gt;alert(1)&lt;/script&gt; &amp; this')
    expect(mail!.html).not.toContain('<script>')
    expect(mail!.html).toContain(`href="https://wiki.example.com/p/budget-${pageB}"`)
    const rows = await app.ctx.db
      .selectFrom('notifications')
      .select('emailed_at')
      .where('user_id', '=', bea.id)
      .execute()
    expect(rows.every((r) => r.emailed_at !== null)).toBe(true)
    // Nothing is sent twice.
    await sendDigest(app.ctx, bea.id)
    expect(await inbox(bea.email)).toHaveLength(1)
  })

  it('writes German to people who chose it', async () => {
    const dora = await person('Dora', { locale: 'de' })
    const pageId = await createPage(app, spaceId, { title: 'Übersicht' })
    await notify({ userIds: [dora.id], pageId, excerpt: 'Schau mal' })
    await later()
    const [mail] = await arrived(dora.email)
    expect(mail!.subject).toBe(`Ann ${run} hat dich in „Übersicht“ erwähnt`)
    expect(mail!.text).toContain('Einstellungen für Benachrichtigungen')
  })

  it('sends nothing for notifications read meanwhile, kinds not chosen, or pages no longer visible', async () => {
    const eve = await person('Eve', { email: ['mention'] })
    const pageId = await createPage(app, spaceId, { title: 'Open' })
    const secret = await createPage(app, spaceId, { title: 'Secret', grants: { [actor.id]: 'full', [eve.id]: 'view' } })
    await notify({ userIds: [eve.id], pageId, excerpt: 'read in the app' })
    await notify({ kind: 'comment', userIds: [eve.id], pageId, excerpt: 'not chosen' })
    await notify({ userIds: [eve.id], pageId: secret, excerpt: 'hidden later' })
    const { items } = await eve.ok<NotificationList>('GET', '/notifications')
    await eve.ok('POST', '/notifications/read', {
      ids: items.filter((n: Notification) => n.excerpt === 'read in the app').map((n: Notification) => n.id),
    })
    await setGrants(app, secret, { [actor.id]: 'full' })
    await later()
    expect(await inbox(eve.email)).toHaveLength(0)

    const nobody = await person('Nora', { email: [] })
    await notify({ userIds: [nobody.id], pageId })
    await later()
    expect(await inbox(nobody.email)).toHaveLength(0)
  })

  it('repeats after a failure without sending twice', async () => {
    const finn = await person('Finn')
    const pageId = await createPage(app, spaceId, { title: 'Retry' })
    await notify({ userIds: [finn.id], pageId, excerpt: 'once' })
    await due()
    const mail = app.ctx.mail
    const send = mail.send
    mail.send = async () => {
      throw new Error('SMTP server unavailable')
    }
    try {
      await expect(sendDigest(app.ctx, finn.id)).rejects.toThrow('SMTP server unavailable')
    } finally {
      mail.send = send
    }
    const row = await app.ctx.db
      .selectFrom('notifications')
      .select('emailed_at')
      .where('user_id', '=', finn.id)
      .executeTakeFirstOrThrow()
    expect(row.emailed_at).toBeNull()
    // Two runs at the same time: one sends, the other finds nothing to do.
    await Promise.all([sendDigest(app.ctx, finn.id), sendDigest(app.ctx, finn.id), app.settle()])
    expect(await inbox(finn.email)).toHaveLength(1)
  })

  it('waits for notifications that are not due yet and sends them later', async () => {
    const gil = await person('Gil')
    const pageId = await createPage(app, spaceId, { title: 'Later' })
    await notify({ userIds: [gil.id], pageId, excerpt: 'first' })
    await due()
    await notify({ userIds: [gil.id], pageId, excerpt: 'second', dedupeKey: newId() })
    await app.settle()
    let messages = await arrived(gil.email)
    expect(messages).toHaveLength(1)
    expect(messages[0]!.text).toContain('first')
    expect(messages[0]!.text).not.toContain('second')
    await later()
    messages = await arrived(gil.email, 2)
    expect(messages).toHaveLength(2)
    expect(messages.map((m) => m.text).join()).toContain('second')
  })

  it('finds due notifications again after a restart', async () => {
    const hal = await person('Hal')
    const pageId = await createPage(app, spaceId, { title: 'Swept' })
    // As if the job had been lost: the notification exists, its job does not.
    await app.ctx.db
      .insertInto('notifications')
      .values({
        id: newId(),
        user_id: hal.id,
        kind: 'mention',
        page_id: pageId,
        excerpt: 'lost job',
        actor_id: actor.id,
      })
      .execute()
    await pause(1200)
    await sweep(app.ctx)
    await pause(1200)
    await app.settle()
    expect(await arrived(hal.email)).toHaveLength(1)
    expect(MAIL_JOB).toBe('mail.notifications')
  })

  it('is disabled without SMTP settings', async () => {
    const other = await createTestApp({ services: { docs: new FakeDocs().service() } })
    try {
      expect(other.ctx.mail.enabled).toBe(false)
      await expect(other.ctx.mail.send({ to: 'x@example.com', subject: 's', text: 't' })).rejects.toThrow(
        'not configured',
      )
    } finally {
      await other.close()
    }
  })
})
