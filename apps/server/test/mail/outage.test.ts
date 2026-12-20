import { randomBytes } from 'node:crypto'
import { createServer, type Server, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { sweep } from '../../src/mail/index.ts'
import { createPage, FakeDocs } from '../files/support.ts'
import { createTestApp, type TestApp, type TestUser } from '../harness.ts'

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** A mail server whose answers the test decides. */
class FakeSmtp {
  server: Server | null = null
  readonly sockets = new Set<Socket>()
  readonly messages: string[] = []
  recipients: string[] = []
  silent = false
  refused = new Set<string>()

  async listen(): Promise<number> {
    this.server = createServer((socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
      socket.on('error', () => {})
      if (this.silent) return
      let data: string[] | null = null
      let rest = ''
      socket.write('220 mail.example.com ESMTP\r\n')
      socket.on('data', (chunk) => {
        rest += chunk.toString('latin1')
        for (let end = rest.indexOf('\r\n'); end >= 0; end = rest.indexOf('\r\n')) {
          const line = rest.slice(0, end)
          rest = rest.slice(end + 2)
          if (data) {
            if (line === '.') {
              this.messages.push(data.join('\n'))
              data = null
              socket.write('250 OK\r\n')
            } else data.push(line)
          } else if (/^RCPT TO:<([^>]+)>/i.test(line)) {
            const address = /^RCPT TO:<([^>]+)>/i.exec(line)![1]!
            this.recipients.push(address)
            socket.write(this.refused.has(address) ? '550 5.1.1 No such user\r\n' : '250 OK\r\n')
          } else if (/^DATA/i.test(line)) {
            data = []
            socket.write('354 Go on\r\n')
          } else if (/^QUIT/i.test(line)) socket.end('221 Bye\r\n')
          else socket.write('250 OK\r\n')
        }
      })
    })
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve))
    return (this.server!.address() as { port: number }).port
  }
  close(): void {
    for (const socket of this.sockets) socket.destroy()
    this.server?.close()
  }
}

describe('email when the mail server misbehaves', () => {
  let app: TestApp
  const smtp: FakeSmtp[] = []
  afterEach(async () => {
    await app.close()
    for (const one of smtp.splice(0)) one.close()
  })

  async function start(prepare: (server: FakeSmtp) => void = () => {}) {
    const server = new FakeSmtp()
    prepare(server)
    smtp.push(server)
    const port = await server.listen()
    app = await createTestApp({
      services: { docs: new FakeDocs().service() },
      config: {
        SMTP_URL: `smtp://127.0.0.1:${port}`,
        MAIL_FROM: 'Twigpage <twigpage@example.com>',
        MAIL_DELAY_SECONDS: '0',
        LOG_LEVEL: 'fatal',
      },
    })
    const ann = await app.user('Ann')
    const ben = await app.user(`Ben ${randomBytes(3).toString('hex')}`)
    const spaceId = await app.space([{ subject: { kind: 'everyone' }, role: 'full' }])
    const pageId = await createPage(app, spaceId, { title: 'Plan' })
    const notify = (to: TestUser) =>
      app.ctx.transaction(ann.actor, (tx) =>
        app.ctx.notifications.notify(tx, { kind: 'mention', userIds: [to.id], pageId, excerpt: 'Hello' }),
      )
    return { server, ann, ben, notify }
  }

  /** The job waits one second from the moment in which the listener has queued it. */
  const sendDue = async () => {
    await app.ctx.bus.idle()
    await pause(1500)
    await app.settle()
  }

  it('gives up on an address that the mail server refuses for good', async () => {
    const { server, ben, notify } = await start()
    const { email } = await app.ctx.db
      .selectFrom('users')
      .select('email')
      .where('id', '=', ben.id)
      .executeTakeFirstOrThrow()
    server.refused.add(email!)
    await notify(ben)
    await sendDue()
    for (let round = 0; round < 4; round++) {
      await sweep(app.ctx)
      await app.settle()
    }
    expect(server.recipients).toEqual([email])
  })

  it('does not lose an email when the server stops while the mail server hangs', async () => {
    const { server, ben, notify } = await start((one) => {
      one.silent = true
    })
    await notify(ben)
    await app.ctx.jobs.start()
    for (let i = 0; i < 100 && server.sockets.size === 0; i++) await pause(50)
    expect(server.sockets.size).toBe(1)
    const started = Date.now()
    const next = await app.restart()
    await app.stop()
    expect(Date.now() - started).toBeLessThan(25_000)
    const row = await next.ctx.db
      .selectFrom('notifications')
      .select('emailed_at')
      .where('user_id', '=', ben.id)
      .executeTakeFirstOrThrow()
    expect(row.emailed_at).toBeNull()
  }, 60_000)

  it('sends nothing about a comment that was deleted before the email went out', async () => {
    const { server, ann, ben } = await start()
    const spaceId = await app.space([{ subject: { kind: 'everyone' }, role: 'full' }])
    const pageId = await createPage(app, spaceId, { title: 'Talk' })
    const thread = await ben.ok('POST', `/pages/${pageId}/threads`, { body: 'Question' })
    const regret = await ann.ok('POST', `/threads/${thread.id}/comments`, { body: 'Not for you' })
    await ann.ok('DELETE', `/comments/${regret.id}`)
    await ann.ok('POST', `/threads/${thread.id}/comments`, { body: 'The real answer' })
    await sendDue()
    expect(server.messages).toHaveLength(1)
    expect(server.messages[0]).toContain('The real answer')
    expect(server.messages[0]).not.toContain('Not for you')
  })
})
