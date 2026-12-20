import { createHmac, timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { WebhookEvent } from '@twigpage/schema/api'

/** Receives the webhooks of the run, checks their signature, and refuses some at first to see them again. */

export interface Delivery {
  id: string
  event: WebhookEvent
  occurredAt: number
  page: { id: string; title: string } | null
  actor: { id: string; agent: boolean } | null
  changes: { threadId?: string; commentId?: string }
  /** How often it arrived, and when it was accepted. */
  attempts: number
  acceptedAt: number | null
}

/** Every n-th new delivery gets an error the first time. The server sends it again after 30 seconds. */
const REFUSE_EVERY = 12

export class Receiver {
  readonly deliveries = new Map<string, Delivery>()
  readonly problems: string[] = []
  secret: string | null = null
  refuseSome = true
  readonly #server: Server

  constructor(port: number) {
    this.#server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        response.statusCode = this.#take(request.headers, Buffer.concat(chunks).toString('utf8'))
        response.end()
      })
    }).listen(port)
  }

  #take(headers: NodeJS.Dict<string | string[]>, raw: string): number {
    const id = String(headers['x-twigpage-delivery'])
    if (!this.secret || !this.#signed(String(headers['x-twigpage-signature']), raw)) {
      this.problems.push(`bad signature of ${id}`)
      return 401
    }
    const body = JSON.parse(raw) as Omit<Delivery, 'attempts' | 'acceptedAt' | 'occurredAt'> & { occurredAt: string }
    if (body.id !== id || body.event !== headers['x-twigpage-event'])
      this.problems.push(`headers do not fit the body of ${id}`)
    let delivery = this.deliveries.get(id)
    if (!delivery) {
      delivery = {
        ...body,
        changes: body.changes ?? {},
        occurredAt: Date.parse(body.occurredAt),
        attempts: 0,
        acceptedAt: null,
      }
      this.deliveries.set(id, delivery)
    }
    delivery.attempts++
    if (delivery.attempts === 1 && this.refuseSome && this.deliveries.size % REFUSE_EVERY === 0) return 500
    delivery.acceptedAt ??= Date.now()
    return 204
  }

  #signed(header: string, raw: string): boolean {
    const parts = Object.fromEntries(header.split(',').map((part) => part.split('=', 2) as [string, string]))
    const expected = Buffer.from(createHmac('sha256', this.secret!).update(`${parts['t']}.${raw}`).digest('hex'))
    const given = Buffer.from(parts['v1'] ?? '')
    const fresh = Math.abs(Date.now() / 1000 - Number(parts['t'])) < 300
    return fresh && given.length === expected.length && timingSafeEqual(given, expected)
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.#server.close(() => resolve())
      this.#server.closeAllConnections()
    })
  }
}
