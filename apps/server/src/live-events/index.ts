import { z } from 'zod'
import { AppError } from '../core/errors.ts'
import type { Routes } from '../core/routes.ts'
import { type Connection, Hub } from './hub.ts'

/**
 * `GET /events`: server-sent events that say what changed. Clients then load the data again through the API, which
 * checks permissions once more. A stream ends when its session or token ends or the account is disabled; the browser
 * reconnects by itself and then gets `unauthenticated`.
 */
export const routes: Routes = (api, ctx) => {
  const hub = new Hub(ctx, ctx.log)
  const stop = ctx.bus.onAny((event) => hub.push(event))
  // Streams never end on their own, so they must be closed before the server waits for open connections.
  api.addHook('preClose', async () => {
    stop()
    hub.close()
  })

  api.get(
    '/events',
    {
      schema: {
        description:
          'Server-sent events (`text/event-stream`). Each `data:` line holds one ClientEvent as JSON. Lines starting with `:` keep the connection open. `since` is the time in milliseconds since the client asked for its first data: the stream begins with what happened in this time, or with `events.missed` if that is no longer known.',
        querystring: z.object({ since: z.coerce.number().min(0).optional() }),
      },
    },
    async (request, reply) => {
      const actor = request.actor
      if (!actor.userId) throw new AppError('forbidden', 'Only people and service accounts can receive events.')
      const raw = reply.raw
      let closed = false
      const connection: Connection = {
        actor,
        write: (text) => {
          if (!closed) raw.write(text)
        },
        backlog: () => raw.writableLength,
        close: () => {
          if (closed) return
          closed = true
          raw.end()
        },
      }
      // The client may have gone while its session was checked. Its stream would never close again and keep its place.
      if (raw.destroyed) return reply.hijack()
      if (!hub.add(connection))
        throw new AppError('rate_limited', 'Too many open event streams. Close some tabs and try again.')
      raw.on('close', () => {
        closed = true
        hub.remove(connection)
      })
      reply.hijack()
      raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
        connection: 'keep-alive',
      })
      // Tells the browser how long to wait before it reconnects, and confirms the stream at once.
      raw.write('retry: 5000\n: connected\n\n')
      if (request.query.since !== undefined) hub.catchUp(connection, request.query.since)
    },
  )
}
