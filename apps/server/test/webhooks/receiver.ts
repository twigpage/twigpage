import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { DeliveryBody } from '../../src/webhooks/dispatch.ts'

export interface Received {
  headers: IncomingMessage['headers']
  body: string
  /** Null if the body is no JSON. */
  json: DeliveryBody | null
}

export type Behaviour = (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>

/** A webhook receiver on a loopback address. `behave` decides how it answers; by default with 204. */
export class Receiver {
  readonly received: Received[] = []
  behave: Behaviour = (_req, res) => {
    res.statusCode = 204
    res.end()
  }
  #server: Server | null = null
  #host: string

  constructor(host = '127.0.0.1') {
    this.#host = host
  }

  async start(): Promise<this> {
    this.#server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const body = Buffer.concat(chunks).toString('utf8')
      let json: DeliveryBody | null = null
      try {
        json = JSON.parse(body) as DeliveryBody
      } catch {
        // Not JSON: tests that send something else look at `body`.
      }
      this.received.push({ headers: req.headers, body, json })
      try {
        await this.behave(req, res, body)
      } catch {
        res.destroy()
      }
    })
    await new Promise<void>((resolve) => this.#server!.listen(0, this.#host, resolve))
    return this
  }

  get url(): string {
    const { port } = this.#server!.address() as AddressInfo
    return `http://${this.#host}:${port}/hook`
  }

  async stop(): Promise<void> {
    this.#server?.closeAllConnections()
    await new Promise<void>((resolve) => this.#server?.close(() => resolve()) ?? resolve())
  }
}
