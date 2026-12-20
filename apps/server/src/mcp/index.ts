import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { FastifyReply } from 'fastify'
import { VERSION } from '../auth/index.ts'
import { authenticateToken } from '../auth/sessions.ts'
import { clientAddress } from '../core/address.ts'
import type { AppContext } from '../core/context.ts'
import type { Api, Routes } from '../core/routes.ts'
import { createSession, type Session } from './api.ts'
import { register, type Tool } from './define.ts'
import { INSTRUCTIONS } from './instructions.ts'
import { CONTENT_TOOLS } from './tools/content.ts'
import { DATABASE_TOOLS } from './tools/databases.ts'
import { DISCUSSION_TOOLS } from './tools/discussion.ts'
import { FILE_TOOLS } from './tools/files.ts'
import { NOTIFICATION_TOOLS } from './tools/notifications.ts'
import { PAGE_TOOLS } from './tools/pages.ts'

export const TOOLS: readonly Tool[] = [
  ...PAGE_TOOLS,
  ...CONTENT_TOOLS,
  ...DATABASE_TOOLS,
  ...DISCUSSION_TOOLS,
  ...NOTIFICATION_TOOLS,
  ...FILE_TOOLS,
]

/** A server per request: the MCP endpoint is stateless, and the tools a client sees depend on its token. */
export function buildServer(session: Session): McpServer {
  const server = new McpServer(
    { name: session.ctx.config.INSTANCE_NAME, version: VERSION },
    { instructions: INSTRUCTIONS, capabilities: { tools: {} } },
  )
  const readOnly = session.actor.scope === 'read'
  for (const definition of TOOLS) if (!readOnly || definition.readOnly) register(server, session, definition)
  return server
}

/** JSON-RPC errors for requests that never reach the MCP server. */
function refuse(reply: FastifyReply, status: number, message: string) {
  return reply
    .status(status)
    .header('cache-control', 'no-store')
    .send({ jsonrpc: '2.0', error: { code: status === 401 ? -32001 : -32000, message }, id: null })
}

/** `POST /mcp`: Streamable HTTP without sessions, authenticated with an access token. */
export async function root(http: Api, ctx: AppContext): Promise<void> {
  const origin = new URL(ctx.config.PUBLIC_URL).origin

  http.post('/mcp', { schema: { hide: true } }, async (request, reply) => {
    // Browsers send an Origin; a page on another site must not drive the server with a token it found (DNS rebinding).
    const from = request.headers.origin
    if (from !== undefined && from !== origin)
      return refuse(reply, 403, 'Requests from other websites are not allowed.')
    const header = request.headers.authorization ?? ''
    const token = /^Bearer (\S+)$/.exec(header)?.[1]
    const auth = token ? await authenticateToken(ctx, token) : null
    if (!auth) {
      reply.header('www-authenticate', 'Bearer')
      return refuse(
        reply,
        401,
        token
          ? 'The access token is not valid, has expired or was revoked.'
          : 'Send an access token: "Authorization: Bearer <token>". Create one in the settings under access tokens.',
      )
    }

    const server = buildServer(createSession(http, ctx, auth.actor, header, clientAddress(request.ip)))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    reply.hijack()
    reply.raw.on('close', () => {
      void transport.close()
      void server.close()
    })
    try {
      await server.connect(transport)
      await transport.handleRequest(request.raw, reply.raw, request.body)
    } catch (error) {
      ctx.log.error({ err: error }, 'MCP request failed')
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'content-type': 'application/json' })
        reply.raw.end(
          JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Something went wrong.' }, id: null }),
        )
      }
    }
  })

  // Without sessions there is no stream to open and nothing to end.
  for (const method of ['GET', 'DELETE'] as const)
    http.route({
      method,
      url: '/mcp',
      schema: { hide: true },
      handler: (_request, reply) =>
        reply
          .header('allow', 'POST')
          .status(405)
          .send({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'This MCP server is stateless: send requests with POST.' },
            id: null,
          }),
    })
}

/** Everything lives outside `/api/v1`, see `root`. */
export const routes: Routes = () => {}
